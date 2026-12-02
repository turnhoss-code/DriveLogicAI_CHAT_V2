export function pcmToBase64(pcmData: Float32Array): string {
  const buffer = new ArrayBuffer(pcmData.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < pcmData.length; i++) {
    const s = Math.max(-1, Math.min(1, pcmData[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
  }
  let binary = '';
  const bytes = new Uint8Array(buffer);
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary);
}

let nextStartTime = 0;
let scheduledSources: AudioBufferSourceNode[] = [];
let playbackGeneration = 0;
const activeTtsControllers = new Set<AbortController>();
const registeredContexts = new Set<AudioContext>();
let unlockListenersInstalled = false;

export function getPlaybackGeneration(): number {
  return playbackGeneration;
}

export function isAudioPlaying(): boolean {
  return scheduledSources.length > 0;
}

function ensureAutoplayUnlockListeners(audioCtx: AudioContext) {
  registeredContexts.add(audioCtx);
  if (unlockListenersInstalled || typeof window === 'undefined') return;
  unlockListenersInstalled = true;

  const unlockAll = () => {
    let allRunning = true;
    registeredContexts.forEach((ctx) => {
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
        allRunning = false;
      }
    });
    if (allRunning && registeredContexts.size > 0) {
      ['click', 'pointerdown', 'pointerup', 'touchstart', 'touchend', 'keydown'].forEach((evt) => {
        window.removeEventListener(evt, unlockAll, true);
      });
      unlockListenersInstalled = false;
    }
  };

  ['click', 'pointerdown', 'pointerup', 'touchstart', 'touchend', 'keydown'].forEach((evt) => {
    window.addEventListener(evt, unlockAll, { capture: true, passive: true });
  });
}

function extractWavDataChunk(rawBytes: Uint8Array): Uint8Array {
  // Check for RIFF....WAVE container and parse subchunks cleanly so trailing metadata is NEVER played as static
  if (
    rawBytes.length > 44 &&
    rawBytes[0] === 0x52 && // 'R'
    rawBytes[1] === 0x49 && // 'I'
    rawBytes[2] === 0x46 && // 'F'
    rawBytes[3] === 0x46 && // 'F'
    rawBytes[8] === 0x57 && // 'W'
    rawBytes[9] === 0x41 && // 'A'
    rawBytes[10] === 0x56 && // 'V'
    rawBytes[11] === 0x45    // 'E'
  ) {
    const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
    let offset = 12;
    while (offset + 8 <= rawBytes.length) {
      const id0 = rawBytes[offset];
      const id1 = rawBytes[offset + 1];
      const id2 = rawBytes[offset + 2];
      const id3 = rawBytes[offset + 3];
      const chunkSize = view.getUint32(offset + 4, true);
      const dataStart = offset + 8;

      // 'data' chunk
      if (id0 === 0x64 && id1 === 0x61 && id2 === 0x74 && id3 === 0x61) {
        const dataEnd = Math.min(rawBytes.length, dataStart + chunkSize);
        return rawBytes.subarray(dataStart, dataEnd);
      }
      // Advance to next chunk (WAV chunks are 2-byte padded)
      offset = dataStart + chunkSize + (chunkSize % 2);
    }
    return rawBytes.subarray(44);
  }
  return rawBytes;
}

function cleanDecodedPcmSamples(samples: Float32Array, sampleRate: number): Float32Array | null {
  const total = samples.length;
  if (total === 0) return null;

  // 1. Remove DC offset so buffer start/end never pops or hums
  let sum = 0;
  for (let i = 0; i < total; i++) {
    sum += samples[i];
  }
  const mean = sum / total;
  for (let i = 0; i < total; i++) {
    samples[i] -= mean;
  }

  // 2. Measure overall RMS and Zero-Crossing Rate (ZCR) to detect pure static/hiss chunks
  let sumSq = 0;
  let crossings = 0;
  for (let i = 0; i < total; i++) {
    const s = samples[i];
    sumSq += s * s;
    if (i > 0 && ((s >= 0 && samples[i - 1] < 0) || (s < 0 && samples[i - 1] >= 0))) {
      crossings++;
    }
  }
  const overallRms = Math.sqrt(sumSq / total);
  const overallZcr = crossings / total;

  const isStreamingChunk = total <= sampleRate * 0.35;

  // Reject chunks that are pure silence or pure codec hiss/static
  if (overallRms < (isStreamingChunk ? 0.0025 : 0.007) || (overallRms < 0.032 && overallZcr > 0.38)) {
    return null;
  }

  // 3. Frame-level trailing static/hiss trimmer (10ms frames)
  const frameSize = Math.max(64, Math.floor(sampleRate * 0.01)); // 240 samples @ 24kHz
  let endSample = total;

  if (!isStreamingChunk) {
    // Scan backwards from the end of standalone utterances to strip trailing silence or broadband static hiss
    let cursor = total;
    while (cursor > frameSize) {
      const frameStart = Math.max(0, cursor - frameSize);
      const frameLen = cursor - frameStart;
      let fSq = 0;
      let fCross = 0;
      for (let i = frameStart; i < cursor; i++) {
        const s = samples[i];
        fSq += s * s;
        if (i > frameStart && ((s >= 0 && samples[i - 1] < 0) || (s < 0 && samples[i - 1] >= 0))) {
          fCross++;
        }
      }
      const fRms = Math.sqrt(fSq / frameLen);
      const fZcr = fCross / frameLen;

      // Quiet floor or low-level broadband static hiss at end of speech
      const isTrailingNoise = fRms < 0.014 || (fRms < 0.042 && fZcr > 0.32);
      if (isTrailingNoise) {
        cursor = frameStart;
        endSample = cursor;
      } else {
        break;
      }
    }

    // Keep a small 20ms natural release tail after last speech frame (clamped to buffer length)
    const releasePad = Math.floor(sampleRate * 0.02);
    endSample = Math.min(total, endSample + releasePad);
    if (endSample < Math.floor(sampleRate * 0.01)) {
      return null;
    }
  }

  // 4. Trim leading near-silence/clicks on standalone utterances (> 0.35s)
  let startSample = 0;
  if (!isStreamingChunk) {
    let lead = 0;
    while (lead + frameSize < endSample) {
      let fSq = 0;
      for (let i = lead; i < lead + frameSize; i++) {
        fSq += samples[i] * samples[i];
      }
      if (Math.sqrt(fSq / frameSize) < 0.008) {
        lead += frameSize;
      } else {
        break;
      }
    }
    startSample = Math.max(0, lead - Math.floor(sampleRate * 0.005));
  }

  const outLen = endSample - startSample;
  if (outLen <= 0) return null;

  const cleaned = startSample === 0 && endSample === total
    ? samples
    : samples.subarray(startSample, endSample);

  // 5. Soft noise gate on ultra-quiet residual frames to keep background dead silent
  for (let i = 0; i < outLen; i += frameSize) {
    const fEnd = Math.min(outLen, i + frameSize);
    const fLen = fEnd - i;
    let fSq = 0;
    let fCross = 0;
    for (let j = i; j < fEnd; j++) {
      const s = cleaned[j];
      fSq += s * s;
      if (j > i && ((s >= 0 && cleaned[j - 1] < 0) || (s < 0 && cleaned[j - 1] >= 0))) {
        fCross++;
      }
    }
    const fRms = Math.sqrt(fSq / fLen);
    const fZcr = fCross / fLen;
    if (fRms < 0.004 || (fRms < 0.022 && fZcr > 0.38)) {
      for (let j = i; j < fEnd; j++) {
        cleaned[j] = 0;
      }
    }
  }

  // 6. Bake smooth raised-cosine (Hann) fade-in and fade-out to eliminate clicks and trailing hiss
  const fadeInSamples = Math.min(Math.floor(sampleRate * (isStreamingChunk ? 0.002 : 0.004)), Math.floor(outLen / 4));
  for (let i = 0; i < fadeInSamples; i++) {
    const gain = 0.5 * (1 - Math.cos((Math.PI * i) / fadeInSamples));
    cleaned[i] *= gain;
  }

  const fadeOutDuration = isStreamingChunk ? 0.006 : 0.035;
  const fadeOutSamples = Math.min(Math.floor(sampleRate * fadeOutDuration), Math.floor(outLen / 3));
  for (let i = 0; i < fadeOutSamples; i++) {
    const idx = outLen - 1 - i;
    const gain = 0.5 * (1 - Math.cos((Math.PI * i) / fadeOutSamples));
    cleaned[idx] *= gain;
  }
  cleaned[outLen - 1] = 0;

  return cleaned;
}

export function playAudioChunk(
  audioCtx: AudioContext,
  base64: string,
  destination: AudioNode = audioCtx.destination,
  onComplete?: () => void,
  expectedGeneration?: number
): number {
  if (expectedGeneration !== undefined && expectedGeneration !== playbackGeneration) {
    return 0;
  }

  const myGen = playbackGeneration;
  ensureAutoplayUnlockListeners(audioCtx);
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }

  let binary: string;
  try {
    binary = window.atob(base64);
  } catch {
    if (scheduledSources.length === 0) onComplete?.();
    return 0;
  }

  const len = binary.length;
  const rawBytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    rawBytes[i] = binary.charCodeAt(i);
  }

  const pcmBytes = extractWavDataChunk(rawBytes);
  const sampleCount = Math.floor(pcmBytes.byteLength / 2);
  if (sampleCount <= 0) {
    if (scheduledSources.length === 0) onComplete?.();
    return 0;
  }

  const sampleRate = 24000;
  const rawSamples = new Float32Array(sampleCount);
  const dataView = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    rawSamples[i] = dataView.getInt16(i * 2, true) / 0x8000;
  }

  const cleanedSamples = cleanDecodedPcmSamples(rawSamples, sampleRate);
  if (!cleanedSamples || cleanedSamples.length === 0) {
    if (scheduledSources.length === 0 && myGen === playbackGeneration) {
      onComplete?.();
    }
    return 0;
  }

  const buffer = audioCtx.createBuffer(1, cleanedSamples.length, sampleRate);
  buffer.getChannelData(0).set(cleanedSamples);

  if (myGen !== playbackGeneration) {
    return 0;
  }

  const source = audioCtx.createBufferSource();
  source.buffer = buffer;

  // Schedule startTime FIRST so the gain envelope aligns precisely with playback start and end
  const now = audioCtx.currentTime;
  const startTime = Math.max(nextStartTime, now + 0.004);
  const dur = buffer.duration;

  const chunkGain = audioCtx.createGain();
  chunkGain.gain.setValueAtTime(0.0001, startTime);
  chunkGain.gain.linearRampToValueAtTime(1.0, startTime + Math.min(0.004, dur * 0.2));
  if (dur > 0.025) {
    chunkGain.gain.setValueAtTime(1.0, startTime + dur - 0.012);
    chunkGain.gain.linearRampToValueAtTime(0.0001, startTime + dur);
  } else {
    chunkGain.gain.linearRampToValueAtTime(0.0001, startTime + dur);
  }

  source.connect(chunkGain);
  chunkGain.connect(destination);

  source.start(startTime);

  scheduledSources.push(source);
  source.onended = () => {
    try {
      source.disconnect();
      chunkGain.disconnect();
    } catch {
      // ignore
    }
    scheduledSources = scheduledSources.filter(s => s !== source);
    if (scheduledSources.length === 0 && myGen === playbackGeneration) {
      onComplete?.();
    }
  };

  nextStartTime = startTime + dur;
  return dur;
}

let masterVolumeNode: GainNode | null = null;

export function setMasterAudioVolume(audioCtx: AudioContext, destination: AudioNode, volumeLevel: number) {
  if (!masterVolumeNode) {
    masterVolumeNode = audioCtx.createGain();
    masterVolumeNode.connect(destination);
  }
  masterVolumeNode.gain.setValueAtTime(Math.max(0, Math.min(2, volumeLevel)), audioCtx.currentTime);
}

export function resetAudioPlayback(): number {
  playbackGeneration += 1;

  // Abort any in-flight TTS requests immediately so delayed audio cannot start playing after interrupt
  activeTtsControllers.forEach((controller) => {
    try {
      controller.abort();
    } catch {
      // ignore
    }
  });
  activeTtsControllers.clear();

  // Immediately detach onended, disconnect, and stop every scheduled AudioBufferSourceNode
  const toStop = scheduledSources;
  scheduledSources = [];
  toStop.forEach((source) => {
    try {
      source.onended = null;
      source.disconnect();
      source.stop(0);
    } catch {
      // ignore already stopped sources
    }
  });

  nextStartTime = 0;

  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // ignore
    }
  }

  return playbackGeneration;
}

/**
 * Speaks exclusively using the Gemini Live / Gemini TTS Eclipse Natural Voice (Kore).
 * Generic chatbot browser voices are completely removed.
 */
export async function speakWithEclipseTTS(
  text: string,
  audioCtx?: AudioContext | null,
  destination?: AudioNode,
  onEnd?: () => void,
  expectedGeneration?: number
): Promise<boolean> {
  const myGen = expectedGeneration ?? playbackGeneration;
  if (myGen !== playbackGeneration) {
    return false;
  }

  const cleanText = text
    .replace(/---[\s\S]*$/g, '')
    .replace(/[*#_`~]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .trim();

  if (!cleanText) {
    if (myGen === playbackGeneration) onEnd?.();
    return false;
  }

  const controller = new AbortController();
  activeTtsControllers.add(controller);

  try {
    let customApiKey: string | undefined;
    try {
      const storedKey = localStorage.getItem('ztcd_gemini_api_key');
      if (storedKey && storedKey.trim()) customApiKey = storedKey.trim();
    } catch {
      // ignore
    }

    const res = await fetch('/api/gemini/tts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(customApiKey ? { 'x-gemini-api-key': customApiKey } : {}),
      },
      body: JSON.stringify({
        text: cleanText.slice(0, 2000),
        voice: 'Kore', // Eclipse Natural Voice only
      }),
      signal: controller.signal,
    });

    if (myGen !== playbackGeneration) {
      return false;
    }

    const contentType = res.headers.get('content-type') || '';
    if (res.ok && contentType.includes('application/json')) {
      const data = await res.json();
      if (myGen !== playbackGeneration) {
        return false;
      }
      if (data?.audio && audioCtx) {
        ensureAutoplayUnlockListeners(audioCtx);
        if (audioCtx.state === 'suspended') {
          audioCtx.resume().catch(() => {});
        }
        playAudioChunk(audioCtx, data.audio, destination || audioCtx.destination, onEnd, myGen);
        return true;
      }
    }
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      return false;
    }
    console.warn("Eclipse TTS streaming notice:", err?.message || err);
  } finally {
    activeTtsControllers.delete(controller);
  }

  // Never fall back to generic robot voices
  if (myGen === playbackGeneration) {
    onEnd?.();
  }
  return false;
}
