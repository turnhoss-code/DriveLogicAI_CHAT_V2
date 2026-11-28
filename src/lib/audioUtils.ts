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
    onComplete?.();
    return 0;
  }

  const len = binary.length;
  const rawBytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    rawBytes[i] = binary.charCodeAt(i);
  }

  // Strip 44-byte RIFF WAV header if present (from unary Gemini 3.8 TTS output)
  const isWavHeader =
    rawBytes.length > 44 &&
    rawBytes[0] === 0x52 && // 'R'
    rawBytes[1] === 0x49 && // 'I'
    rawBytes[2] === 0x46 && // 'F'
    rawBytes[3] === 0x46;   // 'F'
  const pcmBytes = isWavHeader ? rawBytes.subarray(44) : rawBytes;
  const sampleCount = Math.floor(pcmBytes.byteLength / 2);
  if (sampleCount <= 0) {
    onComplete?.();
    return 0;
  }

  const buffer = audioCtx.createBuffer(1, sampleCount, 24000);
  const data = buffer.getChannelData(0);
  const dataView = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength);
  for (let i = 0; i < sampleCount; i++) {
    data[i] = dataView.getInt16(i * 2, true) / 0x8000;
  }

  if (myGen !== playbackGeneration) {
    return 0;
  }

  const source = audioCtx.createBufferSource();
  source.buffer = buffer;

  // Insert a GainNode for smooth tail fade-out and click/static suppression
  const chunkGain = audioCtx.createGain();
  const now = audioCtx.currentTime;
  const dur = buffer.duration;
  
  // Fade in slightly at start and fade out during last 15ms to eliminate end-of-buffer clicks/static
  chunkGain.gain.setValueAtTime(0.001, now);
  chunkGain.gain.linearRampToValueAtTime(1.0, now + 0.008);
  if (dur > 0.03) {
    chunkGain.gain.setValueAtTime(1.0, now + dur - 0.015);
    chunkGain.gain.linearRampToValueAtTime(0.0, now + dur);
  }

  source.connect(chunkGain);
  chunkGain.connect(destination);

  if (nextStartTime < audioCtx.currentTime) {
    nextStartTime = audioCtx.currentTime;
  }
  source.start(nextStartTime);

  scheduledSources.push(source);
  source.onended = () => {
    scheduledSources = scheduledSources.filter(s => s !== source);
    if (scheduledSources.length === 0 && myGen === playbackGeneration) {
      onComplete?.();
    }
  };

  nextStartTime += dur;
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
        text: cleanText.slice(0, 600),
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
