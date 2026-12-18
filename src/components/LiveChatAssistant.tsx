import React, { useState, useRef, useEffect, useCallback, forwardRef, useImperativeHandle } from 'react';
import { 
  Mic, 
  MicOff, 
  Send, 
  X, 
  Loader2, 
  Sparkles, 
  AlertTriangle, 
  Headphones, 
  User, 
  Bot, 
  Square, 
  Volume1, 
  Volume2, 
  VolumeX, 
  BrainCircuit, 
  RotateCcw,
  Minimize2,
  Maximize2,
  Navigation,
  Wrench,
  Radio,
  Gauge,
  CheckCircle2,
  Compass,
  Zap,
  Activity,
  Search,
  ExternalLink,
  Siren,
  Shield
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { cn } from '../lib/utils';
import { pcmToBase64, playAudioChunk, resetAudioPlayback, speakWithEclipseTTS, getPlaybackGeneration, isAudioPlaying } from '../lib/audioUtils';
import { 
  subscribeToChatHistory, 
  savePersistentMessage, 
  clearPersistentHistory
} from '../lib/chatMemory';

export interface LiveChatAssistantProps {
  speed?: number;
  rpm?: number;
  isRecording?: boolean;
  onTabChange?: (tab: string) => void;
  onSetNavigation?: (from: string, to: string) => void;
  onDiagnose?: () => void;
  onConnectOBD?: () => Promise<void> | void;
  onConnectSerial?: () => Promise<void> | void;
  onToggleRecording?: (start: boolean) => void;
  onLogDamagePoint?: (severity: 'Minor' | 'Moderate' | 'Severe', label?: string) => void;
  onExecuteVoiceCommand?: (name: string, args: any) => string | void;
  postCommandActions?: any;
  isSimulation?: boolean;
  onSetSimulation?: (sim: boolean) => void;
  trips?: any[];
  vehicleModel?: string;
  user?: any;
  obdData?: any;
  navigation?: any;
}

interface TranscriptItem {
  id: string;
  sender: 'user' | 'ai' | 'system';
  text: string;
  action?: string;
  timestamp?: number;
  sources?: { title: string; uri: string }[];
}

export interface LiveChatAssistantHandle {
  open: () => void;
  close: () => void;
  toggleMic: () => void;
  sendCommand: (cmd: string) => void;
}

const DRIVE_LOGIC_GREETING = "DriveLogic ready.";

function formatDisplayText(text: string): string {
  const cleaned = String(text || '')
    .replace(/---[\s\S]*$/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*#_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || 'DriveLogic ready.';
}

function isStopCommand(raw: string): boolean {
  const cleaned = String(raw || '')
    .replace(/[.,!?;:'"()-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return /^(?:stop|stop talking|shut up|be quiet|quiet|silence|cancel|interrupt|hush|shh|enough|pause|never mind|nevermind)$/.test(cleaned);
}

async function safeParseJson(res: Response): Promise<any | null> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    return null;
  }
  try {
    return await res.json();
  } catch {
    return null;
  }
}

const LiveChatAssistant = forwardRef<LiveChatAssistantHandle, LiveChatAssistantProps>(({ 
  speed = 0, 
  rpm = 800, 
  isRecording = false,
  onTabChange,
  onSetNavigation,
  onDiagnose,
  onConnectOBD,
  onConnectSerial,
  onToggleRecording,
  onLogDamagePoint,
  onExecuteVoiceCommand,
  postCommandActions,
  isSimulation = false,
  onSetSimulation,
  trips = [],
  vehicleModel = '2023 Toyota Camry',
  user,
  obdData,
  navigation
}: LiveChatAssistantProps, ref) => {
  const [isOpen, setIsOpen] = useState(false);
  const [isMini, setIsMini] = useState(false);
  const [isLive, setIsLive] = useState(false);
  const [isMicActive, setIsMicActive] = useState(false);
  const [wakeWordActive, setWakeWordActive] = useState(true);
  const [proactiveAlertsEnabled, setProactiveAlertsEnabled] = useState<boolean>(() => {
    return localStorage.getItem('ztcd_proactive_911_alerts') !== 'false';
  });
  const [isScanningRadar, setIsScanningRadar] = useState(false);
  const [proactiveBanner, setProactiveBanner] = useState<{
    text: string;
    location: string;
    sources?: { title: string; uri: string }[];
    feeds?: string[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [textInput, setTextInput] = useState('');
  const [voiceVolume, setVoiceVolume] = useState<'low' | 'medium' | 'high' | 'mute'>(() => {
    return (localStorage.getItem('ztcd_gemini_voice_volume') as any) || 'high';
  });
  const liveVoice = 'Kore'; // Exclusively Eclipse natural voice (Gemini Live)
  const [useSearch, setUseSearch] = useState<boolean>(() => {
    return localStorage.getItem('ztcd_live_use_search') !== 'false';
  });
  const [actionNotification, setActionNotification] = useState<string | null>(null);

  // Real-time transcript logs seeded with the signature DriveLogic greeting
  const [liveTranscript, setLiveTranscript] = useState<TranscriptItem[]>([
    {
      id: 'initial-drive-logic-greeting',
      sender: 'ai',
      text: DRIVE_LOGIC_GREETING,
      timestamp: Date.now()
    }
  ]);
  const [activeSpeechState, setActiveSpeechState] = useState<'idle' | 'connecting' | 'listening' | 'speaking' | 'thinking'>('idle');

  const wsRef = useRef<WebSocket | null>(null);
  const isLiveRef = useRef<boolean>(false);
  const liveSessionReadyRef = useRef<boolean>(false);
  const inputAudioCtxRef = useRef<AudioContext | null>(null);
  const outputAudioCtxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const outputGainRef = useRef<GainNode | null>(null);
  
  const inputAnalyserRef = useRef<AnalyserNode | null>(null);
  const outputAnalyserRef = useRef<AnalyserNode | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const animationFrameRef = useRef<number | null>(null);

  // Sync refs to avoid stale closures in callbacks
  const postCommandActionsRef = useRef(postCommandActions);
  const isSimulationRef = useRef(isSimulation);
  const onTabChangeRef = useRef(onTabChange);
  const onSetNavigationRef = useRef(onSetNavigation);
  const onDiagnoseRef = useRef(onDiagnose);
  const onConnectOBDRef = useRef(onConnectOBD);
  const onConnectSerialRef = useRef(onConnectSerial);
  const onToggleRecordingRef = useRef(onToggleRecording);
  const onLogDamagePointRef = useRef(onLogDamagePoint);
  const onExecuteVoiceCommandRef = useRef(onExecuteVoiceCommand);
  const onSetSimulationRef = useRef(onSetSimulation);
  const tripsRef = useRef(trips);
  const vehicleModelRef = useRef(vehicleModel);
  const userRef = useRef(user);
  const obdDataRef = useRef(obdData);
  const navigationRef = useRef(navigation);
  const speedRef = useRef(speed);
  const rpmRef = useRef(rpm);
  const isRecordingRef = useRef(isRecording);
  const isMicActiveRef = useRef(isMicActive);
  const wakeWordActiveRef = useRef(wakeWordActive);
  const proactiveAlertsEnabledRef = useRef(proactiveAlertsEnabled);
  const speechRecRef = useRef<any>(null);
  const wakeWordRecRef = useRef<any>(null);
  const hasSpokenInitialGreetingRef = useRef<boolean>(false);
  const hasRunInitialProactiveScanRef = useRef<boolean>(false);
  const lastScannedDestinationRef = useRef<string>('');
  const receivedAudioThisTurnRef = useRef<boolean>(false);
  const currentAiSpeechTextRef = useRef<string>('');
  const isAiSpeakingRef = useRef<boolean>(false);
  const speechEndCooldownUntilRef = useRef<number>(0);
  const lastVoiceActivityTimeRef = useRef<number>(Date.now());
  const serverVadEngineRef = useRef<'cobra' | 'rms-fallback'>('rms-fallback');
  const ignoreIncomingTurnRef = useRef<boolean>(false);
  const activeFetchAbortRef = useRef<AbortController | null>(null);
  const turnGenRef = useRef<number>(0);
  const msgSeqRef = useRef<number>(0);
  const makeMsgId = useCallback((prefix: string) => {
    msgSeqRef.current += 1;
    return `${prefix}-${Date.now()}-${msgSeqRef.current}`;
  }, []);
  const handleInterruptRef = useRef<() => void>(() => {});
  const runProactiveHazardBriefingRef = useRef<(targetLoc?: string, preloadedText?: string, preloadedSources?: { title: string; uri: string }[]) => Promise<void>>(async () => {});

  useEffect(() => {
    isLiveRef.current = isLive;
  }, [isLive]);



  useEffect(() => {
    isMicActiveRef.current = isMicActive;
  }, [isMicActive]);

  useEffect(() => {
    wakeWordActiveRef.current = wakeWordActive;
  }, [wakeWordActive]);

  useEffect(() => {
    proactiveAlertsEnabledRef.current = proactiveAlertsEnabled;
  }, [proactiveAlertsEnabled]);

  useEffect(() => {
    postCommandActionsRef.current = postCommandActions;
    isSimulationRef.current = isSimulation;
    onTabChangeRef.current = onTabChange;
    onSetNavigationRef.current = onSetNavigation;
    onDiagnoseRef.current = onDiagnose;
    onConnectOBDRef.current = onConnectOBD;
    onConnectSerialRef.current = onConnectSerial;
    onToggleRecordingRef.current = onToggleRecording;
    onLogDamagePointRef.current = onLogDamagePoint;
    onExecuteVoiceCommandRef.current = onExecuteVoiceCommand;
    onSetSimulationRef.current = onSetSimulation;
    tripsRef.current = trips;
    vehicleModelRef.current = vehicleModel;
    userRef.current = user;
    obdDataRef.current = obdData;
    navigationRef.current = navigation;
    speedRef.current = speed;
    rpmRef.current = rpm;
    isRecordingRef.current = isRecording;
  }, [postCommandActions, isSimulation, onTabChange, onSetNavigation, onDiagnose, onConnectOBD, onConnectSerial, onToggleRecording, onLogDamagePoint, onExecuteVoiceCommand, onSetSimulation, trips, vehicleModel, user, obdData, navigation, speed, rpm, isRecording]);

  // Unified voice command executor for all 13 DriveLogic tool categories
  const executeToolCall = useCallback((call: any) => {
    const name = call.name || call.type;
    const args = call.args || call || {};
    let actionDesc = "";

    // Broadcast event so any open component (3D Studio, OBDTab, GPSTab, FloatingMap, App) can react
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('drivelogic:command', { detail: { name, args } }));
    }

    if (onExecuteVoiceCommandRef.current) {
      const customDesc = onExecuteVoiceCommandRef.current(name, args);
      if (customDesc) actionDesc = customDesc;
    }

    if (name === 'changeTab' && onTabChangeRef.current) {
      onTabChangeRef.current(args.tab);
      actionDesc = actionDesc || `Switched to ${String(args.tab).toUpperCase()} tab`;
      if (postCommandActionsRef.current?.changeTab === 'triggerSim') {
        onSetSimulationRef.current && onSetSimulationRef.current(!isSimulationRef.current);
      }
    } else if (name === 'diagnoseVehicle') {
      if (postCommandActionsRef.current?.diagnoseVehicle === 'switchOBD') {
        onTabChangeRef.current && onTabChangeRef.current('obd');
      }
      if (args.dtcCode) {
        onTabChangeRef.current && onTabChangeRef.current('obd');
        actionDesc = actionDesc || `Looking up DTC ${args.dtcCode} with Google Search`;
      } else if (args.downloadReport) {
        actionDesc = actionDesc || `Downloaded Vehicle Diagnostic Report`;
      } else if (onDiagnoseRef.current) {
        onDiagnoseRef.current();
        actionDesc = actionDesc || "Initiated AI vehicle health & web diagnosis";
      }
    } else if (name === 'connectOBD') {
      onTabChangeRef.current && onTabChangeRef.current('obd');
      if (args.method === 'usb' && onConnectSerialRef.current) {
        Promise.resolve(onConnectSerialRef.current()).catch((err) => {
          const msg = err instanceof Error ? err.message : 'Unable to connect USB OBD-II adapter.';
          setActionNotification(msg);
          setLiveTranscript(prev => [...prev, { id: `sys-${Date.now()}`, sender: 'system', text: msg, timestamp: Date.now() }]);
        });
        actionDesc = actionDesc || "Connecting to OBD-II via USB Serial...";
      } else if (onConnectOBDRef.current) {
        Promise.resolve(onConnectOBDRef.current()).catch((err) => {
          const msg = err instanceof Error ? err.message : 'Unable to connect ELM327 BLE adapter.';
          setActionNotification(msg);
          setLiveTranscript(prev => [...prev, { id: `sys-${Date.now()}`, sender: 'system', text: msg, timestamp: Date.now() }]);
        });
        actionDesc = actionDesc || "Auto-detecting ELM327 BLE module & sensing vehicle protocol";
      }
    } else if (name === 'setNavigation') {
      if (args.clear) {
        actionDesc = actionDesc || "Cleared active GPS route";
      } else if (args.from || args.to) {
        onSetNavigationRef.current && onSetNavigationRef.current(args.from || 'Current Location', args.to || 'Destination');
        actionDesc = actionDesc || `Set navigation route: ${args.from || 'Current Location'} ➔ ${args.to}`;
        if (postCommandActionsRef.current?.setNavigation === 'autoRecord') {
          onToggleRecordingRef.current && onToggleRecordingRef.current(true);
        } else if (postCommandActionsRef.current?.setNavigation === 'switchTab') {
          onTabChangeRef.current && onTabChangeRef.current('gps');
        }
      }
    } else if (name === 'toggleRecording' && onToggleRecordingRef.current) {
      const start = args.action === 'start';
      onToggleRecordingRef.current(start);
      actionDesc = actionDesc || `${start ? 'Started' : 'Stopped'} trip & accelerometer damage recording`;
      if (postCommandActionsRef.current?.toggleRecording === 'switchGPS') {
        onTabChangeRef.current && onTabChangeRef.current('gps');
      }
    } else if (name === 'toggleSimulation' && onSetSimulationRef.current) {
      onSetSimulationRef.current(Boolean(args.enabled));
      actionDesc = actionDesc || `Vehicle simulation mode ${args.enabled ? 'activated' : 'deactivated'}`;
    } else if (name === 'logDamagePoint' && onLogDamagePointRef.current) {
      const sev = (args.severity === 'Severe' || args.severity === 'Moderate') ? args.severity : 'Minor';
      onLogDamagePointRef.current(sev, args.label);
      actionDesc = actionDesc || `Logged ${sev} road damage point${args.label ? `: ${args.label}` : ''}`;
    } else if (name === 'optimizeRoute' && onSetNavigationRef.current) {
      const from = args.origin || 'Current Location';
      const to = args.destination || 'Destination';
      onSetNavigationRef.current(from, to);
      onTabChangeRef.current && onTabChangeRef.current('gps');
      actionDesc = actionDesc || `Optimizing low-damage route to ${to}`;
    } else if (name === 'showHazards') {
      onTabChangeRef.current && onTabChangeRef.current('gps');
      actionDesc = actionDesc || `Updated 911, Crime Radar, Waze & weather overlays`;
    } else if (name === 'scanUpcomingProblems') {
      onTabChangeRef.current && onTabChangeRef.current('gps');
      runProactiveHazardBriefingRef.current(args.location);
      actionDesc = actionDesc || `Scanning 911 CAD, Crime Radar, Waze, Weather, Prior Trips & Prior Chats...`;
    } else if (name === 'manageMaintenance') {
      onTabChangeRef.current && onTabChangeRef.current('maintenance');
      actionDesc = actionDesc || `Updated Vehicle Maintenance (${args.action || 'view'})`;
    } else if (name === 'controlSettings') {
      actionDesc = actionDesc || `Executed Settings command: ${args.action}`;
    } else if (name === 'controlAssistant') {
      if (args.action === 'open' || args.action === 'expand') {
        setIsOpen(true);
        setIsMini(false);
      } else if (args.action === 'minimize') {
        setIsMini(true);
      } else if (args.action === 'close') {
        setIsOpen(false);
      } else if (args.action === 'clearMemory') {
        clearPersistentHistory(userRef.current?.uid);
        setLiveTranscript([{ id: 'initial-drive-logic-greeting', sender: 'ai', text: DRIVE_LOGIC_GREETING, timestamp: Date.now() }]);
      } else if (args.action === 'mute') {
        setVoiceVolume('mute');
      } else if (args.action === 'unmute') {
        setVoiceVolume('high');
      } else if (args.action === 'volumeUp') {
        setVoiceVolume('high');
      } else if (args.action === 'volumeDown') {
        setVoiceVolume('low');
      }
      actionDesc = actionDesc || `DriveLogic Assistant: ${args.action}`;
    }

    if (actionDesc) {
      setActionNotification(actionDesc);
      setTimeout(() => setActionNotification(null), 4500);
      setLiveTranscript(prev => [
        ...prev,
        { id: Math.random().toString(), sender: 'system', text: actionDesc, timestamp: Date.now() }
      ]);
    }
  }, []);

  useImperativeHandle(ref, () => ({
    open: () => {
      setIsOpen(true);
      setIsMini(false);
    },
    close: () => {
      setIsOpen(false);
    },
    toggleMic: () => {
      setIsOpen(true);
      setIsMini(false);
      toggleMic();
    },
    sendCommand: (cmd: string) => {
      setIsOpen(true);
      setIsMini(false);
      handleSendText(cmd);
    }
  }));

  const getGainValue = (vol: 'low' | 'medium' | 'high' | 'mute') => {
    switch (vol) {
      case 'mute': return 0;
      case 'low': return 0.35;
      case 'medium': return 0.75;
      case 'high': return 1.25;
      default: return 0.85;
    }
  };

  const cycleVolume = () => {
    const sequence: ('low' | 'medium' | 'high' | 'mute')[] = ['low', 'medium', 'high', 'mute'];
    const currentIndex = sequence.indexOf(voiceVolume);
    const next = sequence[(currentIndex + 1) % sequence.length];
    setVoiceVolume(next);
    localStorage.setItem('ztcd_gemini_voice_volume', next);
    if (outputGainRef.current) {
      outputGainRef.current.gain.value = getGainValue(next);
    }
  };

  // Real-time asynchronous Firestore pull & cache-first hydration for live chat history
  useEffect(() => {
    const unsubscribe = subscribeToChatHistory(user?.uid, 'live', (history) => {
      if (history && history.length > 0) {
        const mapped = history.map(h => ({ 
          id: h.id, 
          sender: h.sender as any, 
          text: h.text,
          timestamp: h.timestamp 
        }));
        const hasGreeting = mapped.some(m => m.text.includes("DriveLogic ready") || m.text.includes("Hi, I'm DriveLogic") || m.text.includes("Hi, I'm Drive Logic"));
        setLiveTranscript(hasGreeting ? mapped : [
          { id: 'initial-drive-logic-greeting', sender: 'ai', text: DRIVE_LOGIC_GREETING, timestamp: Date.now() },
          ...mapped
        ]);
      }
    });
    return () => { unsubscribe(); };
  }, [user?.uid]);

  const handleClearMemory = () => {
    setLiveTranscript([
      { id: 'initial-drive-logic-greeting', sender: 'ai', text: DRIVE_LOGIC_GREETING, timestamp: Date.now() }
    ]);
    void clearPersistentHistory(user?.uid, 'live');
  };

  // Auto-scroll transcript to bottom
  useEffect(() => {
    if (transcriptEndRef.current) {
      transcriptEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [liveTranscript, actionNotification]);

  // Waveform visualization loop
  useEffect(() => {
    if (!isOpen || !canvasRef.current) {
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }
      return;
    }

    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let phrase = 0;

    const renderWave = () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const width = canvas.width;
      const height = canvas.height;

      // Read volume level from active speech source analyser
      let volume = 0;
      if (activeSpeechState === 'speaking' && outputAnalyserRef.current) {
        const dataArray = new Uint8Array(outputAnalyserRef.current.frequencyBinCount);
        outputAnalyserRef.current.getByteFrequencyData(dataArray);
        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) {
          sum += dataArray[i];
        }
        volume = sum / dataArray.length;
      } else if (activeSpeechState === 'listening' && inputAnalyserRef.current) {
        const dataArray = new Uint8Array(inputAnalyserRef.current.frequencyBinCount);
        inputAnalyserRef.current.getByteFrequencyData(dataArray);
        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) {
          sum += dataArray[i];
        }
        volume = sum / dataArray.length;
      }

      // Compute visual parameters
      const normVolume = Math.min(1, volume / 96);
      const amplitude = 4 + normVolume * (height / 2.3 - 4);
      const frequency = 0.045 + normVolume * 0.04;
      const speedAnim = 0.08 + normVolume * 0.12;

      phrase += speedAnim;

      // Solid styling with glowing shadow
      ctx.lineWidth = 2.2;

      let color = 'rgba(52, 211, 153, '; // vibrant emerald for Eclipse Voice
      if (activeSpeechState === 'listening') {
        color = 'rgba(56, 189, 248, '; // bright cyan/blue for user mic
      } else if (activeSpeechState === 'thinking' || activeSpeechState === 'connecting') {
        color = 'rgba(251, 191, 36, '; // amber for processing
      } else if (activeSpeechState === 'idle') {
        color = 'rgba(148, 163, 184, '; // muted slate for idle
      }

      // Draw 3 layers of smooth fluid sine waves
      for (let layer = 0; layer < 3; layer++) {
        ctx.beginPath();
        ctx.strokeStyle = color + (0.8 - layer * 0.25) + ')';
        ctx.shadowBlur = layer === 0 ? 8 : 0;
        ctx.shadowColor = color + '0.45)';

        for (let x = 0; x < width; x++) {
          const envelope = Math.sin(x * Math.PI / width);
          const y = height / 2 + Math.sin(x * frequency + phrase + layer * (Math.PI / 2.5)) * amplitude * envelope;
          
          if (x === 0) {
            ctx.moveTo(x, y);
          } else {
            ctx.lineTo(x, y);
          }
        }
        ctx.stroke();
      }

      ctx.shadowBlur = 0;
      animationFrameRef.current = requestAnimationFrame(renderWave);
    };

    renderWave();

    return () => {
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }
    };
  }, [isOpen, isLive, activeSpeechState]);

  // Ensure AudioContext is initialized for Eclipse voice playback
  const ensureOutputAudio = () => {
    if (!outputAudioCtxRef.current) {
      const outputAudioCtx = new AudioContext({ sampleRate: 24000 });
      outputAudioCtxRef.current = outputAudioCtx;

      const outputAnalyser = outputAudioCtx.createAnalyser();
      outputAnalyser.fftSize = 64;
      outputAnalyserRef.current = outputAnalyser;

      const outputGain = outputAudioCtx.createGain();
      outputGain.gain.value = getGainValue(voiceVolume);
      outputGain.connect(outputAudioCtx.destination);
      outputGainRef.current = outputGain;

      outputAnalyser.connect(outputGain);
    }
    if (outputAudioCtxRef.current.state === 'suspended') {
      outputAudioCtxRef.current.resume().catch(() => {});
    }
  };

  // Connect WebSocket to Gemini Live with Eclipse voice
  const connectLiveSession = useCallback(async () => {
    if (wsRef.current && (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)) {
      return;
    }

    try {
      setError(null);
      setActiveSpeechState('connecting');
      ensureOutputAudio();

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/live`;
      
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        setIsLive(true);
        setActiveSpeechState('idle');

        let customApiKey: string | undefined = undefined;
        try {
          const storedKey = localStorage.getItem('ztcd_gemini_api_key');
          if (storedKey && storedKey.trim()) customApiKey = storedKey.trim();
        } catch {}

        const effectiveVoice = localStorage.getItem('ztcd_live_voice') || 'Kore';

        // Minimal, zero-bloat init frame for lowest possible live chat latency (no log summaries or user IDs sent to backend)
        ws.send(JSON.stringify({
          type: 'init',
          voice: effectiveVoice,
          apiKey: customApiKey,
          vehicleModel: vehicleModelRef.current || '2023 Toyota Camry',
          telemetry: {
            speed: speedRef.current,
            rpm: rpmRef.current,
            isRecording: isRecordingRef.current,
            coolantTemp: obdDataRef.current?.coolantTemp || 90,
            dtcs: obdDataRef.current?.dtcs || [],
            voltage: obdDataRef.current?.voltage || 14.2
          }
        }));
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          
          if (msg.ready) {
            setIsLive(true);
            liveSessionReadyRef.current = msg.status === 'live-connected';
            if (msg.vadEngine === 'cobra' || msg.vadEngine === 'rms-fallback') {
              serverVadEngineRef.current = msg.vadEngine;
            }
            setError(null);
            setActiveSpeechState('idle');
            return;
          }

          if (msg.vad) {
            if (isMicActiveRef.current && !isAiSpeakingRef.current && !isAudioPlaying()) {
              setActiveSpeechState(prev => {
                if (prev === 'speaking' || prev === 'thinking') return prev;
                return msg.vad.isSpeech ? 'listening' : 'idle';
              });
            }
            return;
          }

          if (msg.liveNotice) {
            setActionNotification(msg.liveNotice);
            setTimeout(() => setActionNotification(null), 4000);
            return;
          }

          if (msg.error) {
            console.warn("Live message error notice:", msg.error);
            setError(msg.error);
            return;
          }

          // Interruption signal from server
          if (msg.interrupted) {
            ignoreIncomingTurnRef.current = false;
            isAiSpeakingRef.current = false;
            speechEndCooldownUntilRef.current = Date.now() + 200;
            resetAudioPlayback();
            currentAiSpeechTextRef.current = '';
            receivedAudioThisTurnRef.current = false;
            setActiveSpeechState(isMicActiveRef.current ? 'listening' : 'idle');
            return;
          }

          // Drop any late audio/text packets arriving after the user clicked Interrupt
          if (ignoreIncomingTurnRef.current) {
            if (msg.turnComplete) {
              ignoreIncomingTurnRef.current = false;
            }
            return;
          }

          // Live Audio Output chunks (24kHz PCM from Gemini Live / Eclipse TTS)
          if (msg.audio) {
            receivedAudioThisTurnRef.current = true;
            isAiSpeakingRef.current = true;
            setActiveSpeechState('speaking');
            ensureOutputAudio();
            if (outputAudioCtxRef.current) {
              if (outputAudioCtxRef.current.state === 'suspended') {
                outputAudioCtxRef.current.resume().catch(() => {});
              }
              const currentGen = getPlaybackGeneration();
              playAudioChunk(
                outputAudioCtxRef.current,
                msg.audio,
                outputAnalyserRef.current || outputAudioCtxRef.current.destination,
                () => {
                  isAiSpeakingRef.current = false;
                  speechEndCooldownUntilRef.current = Date.now() + 250;
                  setActiveSpeechState(isMicActiveRef.current ? 'listening' : 'idle');
                },
                currentGen
              );
            }
          }

          // AI text subtitles transcription streaming (standard full response verbosity)
          if (msg.text) {
            currentAiSpeechTextRef.current += msg.text;
            const formattedText = formatDisplayText(currentAiSpeechTextRef.current);
            setActiveSpeechState('speaking');
            setLiveTranscript(prev => {
              const cleanedPrev = prev.filter(m => m.id !== 'interim-voice');
              const last = cleanedPrev[cleanedPrev.length - 1];
              if (last && last.sender === 'user') {
                void savePersistentMessage({ sender: 'user', text: last.text }, userRef.current?.uid, 'live');
              }

              if (last && last.sender === 'ai') {
                return [...cleanedPrev.slice(0, -1), { ...last, text: formattedText, sources: msg.sources || last.sources }].slice(-20);
              } else {
                return [...cleanedPrev, { id: makeMsgId('ai'), sender: 'ai' as const, text: formattedText, timestamp: Date.now(), sources: msg.sources }].slice(-20);
              }
            });
          }

          // Search Grounding web sources
          if (msg.sources && Array.isArray(msg.sources)) {
            setLiveTranscript(prev => {
              const last = prev[prev.length - 1];
              if (last && last.sender === 'ai') {
                return [...prev.slice(0, -1), { ...last, sources: msg.sources }].slice(-20);
              }
              return prev;
            });
          }

          // User speech transcription streaming (native Gemini Live inputAudioTranscription)
          if (msg.userText) {
            setActiveSpeechState('listening');
            setLiveTranscript(prev => {
              const cleanedPrev = prev.filter(m => m.id !== 'interim-voice');
              const last = cleanedPrev[cleanedPrev.length - 1];
              if (last && last.sender === 'user') {
                if (last.text === msg.userText) return prev;
                return [...cleanedPrev.slice(0, -1), { ...last, text: msg.userText }].slice(-20);
              } else {
                return [...cleanedPrev, { id: makeMsgId('user'), sender: 'user' as const, text: msg.userText, timestamp: Date.now() }].slice(-20);
              }
            });
          }

          // Async server TTS fallback trigger (only if server-side Eclipse audio was unavailable)
          if (msg.audioFallback && msg.text && voiceVolume !== 'mute') {
            isAiSpeakingRef.current = true;
            setActiveSpeechState('speaking');
            ensureOutputAudio();
            const currentGen = getPlaybackGeneration();
            void speakWithEclipseTTS(
              formatDisplayText(String(msg.text)),
              outputAudioCtxRef.current,
              outputAnalyserRef.current || undefined,
              () => {
                isAiSpeakingRef.current = false;
                speechEndCooldownUntilRef.current = Date.now() + 250;
                setActiveSpeechState(isMicActiveRef.current ? 'listening' : 'idle');
              },
              currentGen
            );
            return;
          }

          // Turn completed
          if (msg.turnComplete) {
            const spokenSoFar = formatDisplayText(currentAiSpeechTextRef.current.trim());
            const hadAudio = receivedAudioThisTurnRef.current;
            const hasText = Boolean(currentAiSpeechTextRef.current.trim());
            const serverAudioAsync = Boolean(msg.serverAudioAsync);
            currentAiSpeechTextRef.current = '';
            receivedAudioThisTurnRef.current = false;

            // If no native audio chunks arrived and server isn't already streaming async TTS, synthesize asynchronously via Eclipse TTS
            if (!hadAudio && !serverAudioAsync && hasText && voiceVolume !== 'mute') {
              isAiSpeakingRef.current = true;
              setActiveSpeechState('speaking');
              ensureOutputAudio();
              const currentGen = getPlaybackGeneration();
              void speakWithEclipseTTS(
                spokenSoFar,
                outputAudioCtxRef.current,
                outputAnalyserRef.current || undefined,
                () => {
                  isAiSpeakingRef.current = false;
                  speechEndCooldownUntilRef.current = Date.now() + 250;
                  setActiveSpeechState(isMicActiveRef.current ? 'listening' : 'idle');
                },
                currentGen
              );
            } else if (!hadAudio && !serverAudioAsync) {
              isAiSpeakingRef.current = false;
              setActiveSpeechState(isMicActiveRef.current ? 'listening' : 'idle');
            }

            setLiveTranscript(prev => {
              const last = prev[prev.length - 1];
              if (last && last.text.trim() && (last.sender === 'user' || last.sender === 'ai')) {
                void savePersistentMessage({ sender: last.sender, text: last.text }, userRef.current?.uid, 'live');
              }
              return prev;
            });
          }

          // Live API tool calls execution across all 13 DriveLogic features
          if (msg.toolCall) {
            setActiveSpeechState('thinking');
            msg.toolCall.functionCalls.forEach((call: any) => {
              executeToolCall(call);
            });

            // Send tool responses back
            const response = {
              toolResponse: {
                functionResponses: msg.toolCall.functionCalls.map((call: any) => ({
                  id: call.id,
                  name: call.name,
                  response: { result: "Success: Action executed on DriveLogic dashboard" }
                }))
              }
            };
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify(response));
            }
          }
        } catch (e: any) {
          console.warn("Live message parsing notice:", e);
        }
      };

      ws.onerror = () => {
        if (wsRef.current !== ws) return;
        liveSessionReadyRef.current = false;
        setIsLive(false);
        setActiveSpeechState('idle');
      };

      ws.onclose = () => {
        if (wsRef.current !== ws) return;
        liveSessionReadyRef.current = false;
        setIsLive(false);
        setActiveSpeechState('idle');
      };

    } catch (err: any) {
      console.warn("Error establishing live session:", err);
      setIsLive(false);
      setActiveSpeechState('idle');
    }
  }, [voiceVolume, executeToolCall]);

  // Helper to match "Hey, Drive Logic" with any punctuation, spacing, or phonetic transcription variants
  const parseWakeWordInput = useCallback((rawInput: string, requirePrefix = false): { matched: boolean; afterWake: string } => {
    const raw = String(rawInput || '').trim();
    if (!raw) return { matched: false, afterWake: '' };

    // When listening in background, require an explicit prefix ("hey/hi/ok") so speaker playback of "DriveLogic ready." never self-triggers
    const wakeRegex = requirePrefix
      ? /\b(?:hey|hi|hello|ok|okay|yo|ay|a)[,.\s\-]+(?:drive|driver|dry)[\s\-_.,]*(?:logic|logik|lodgic)\b/i
      : /\b(?:(?:hey|hi|hello|ok|okay|yo|ay)[,.\s\-]+)?(?:drive|driver|dry)[\s\-_.,]*(?:logic|logik|lodgic)\b/i;
    const match = raw.match(wakeRegex);
    if (!match) {
      return { matched: false, afterWake: '' };
    }

    const endIdx = (match.index || 0) + match[0].length;
    const remainder = raw
      .slice(endIdx)
      .replace(/^[.,!?;:'"\-\s]+/, '')
      .replace(/[.,!?;:'"\-\s]+$/, '')
      .trim();

    return { matched: true, afterWake: remainder };
  }, []);

  // Start microphone streaming
  const startMic = async () => {
    try {
      setError(null);
      ensureOutputAudio();

      // Immediately mark mic active and stop background wake-word recognizer so it never collides with active mic SpeechRecognition
      isMicActiveRef.current = true;
      setIsMicActive(true);
      setActiveSpeechState('listening');

      if (wakeWordRecRef.current) {
        const oldWakeRec = wakeWordRecRef.current;
        wakeWordRecRef.current = null;
        try {
          oldWakeRec.onend = null;
          oldWakeRec.abort?.();
          oldWakeRec.stop?.();
        } catch {}
        await new Promise((r) => setTimeout(r, 150));
      }

      // Connect live WebSocket and acquire microphone stream concurrently for lowest activation latency
      const needsWsConnect = !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN;
      const [stream] = await Promise.all([
        navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            sampleRate: 16000,
            channelCount: 1,
          }
        }),
        needsWsConnect ? connectLiveSession() : Promise.resolve(),
      ]);
      streamRef.current = stream;

      const inputAudioCtx = new AudioContext({ sampleRate: 16000 });
      inputAudioCtxRef.current = inputAudioCtx;

      const inputAnalyser = inputAudioCtx.createAnalyser();
      inputAnalyser.fftSize = 64;
      inputAnalyserRef.current = inputAnalyser;

      const source = inputAudioCtx.createMediaStreamSource(stream);
      source.connect(inputAnalyser);

      // 512-sample buffer @ 16kHz = 32ms low-latency capture frames (640-1024 bytes per frame)
      const processor = inputAudioCtx.createScriptProcessor(512, 1, 1);
      processorRef.current = processor;
      source.connect(processor);
      // Route ScriptProcessor through a 0-gain mute node so mic loopback static can NEVER bleed to speakers
      const muteOutputGain = inputAudioCtx.createGain();
      muteOutputGain.gain.value = 0;
      processor.connect(muteOutputGain);
      muteOutputGain.connect(inputAudioCtx.destination);

      processor.onaudioprocess = (e) => {
        // Strict acoustic echo prevention: gate input while AI is speaking or cooling down
        if (isAiSpeakingRef.current || isAudioPlaying() || Date.now() < speechEndCooldownUntilRef.current) {
          return;
        }

        const channelData = e.inputBuffer.getChannelData(0);

        // When Picovoice Cobra VAD is active on the server, stream continuous 512-sample 16kHz frames for neural VAD gating.
        // Otherwise use local RMS silence gating to minimize bandwidth on fallback connections.
        if (serverVadEngineRef.current !== 'cobra') {
          let sumSquares = 0;
          for (let i = 0; i < channelData.length; i++) {
            sumSquares += channelData[i] * channelData[i];
          }
          const rms = Math.sqrt(sumSquares / channelData.length);

          if (rms > 0.012) {
            lastVoiceActivityTimeRef.current = Date.now();
          } else if (Date.now() - lastVoiceActivityTimeRef.current > 300) {
            return;
          }
        }

        // Stream raw 512-sample 16kHz PCM directly to server (/live -> Cobra VAD -> gemini-3.8-live)
        if (
          wsRef.current &&
          wsRef.current.readyState === WebSocket.OPEN
        ) {
          const base64 = pcmToBase64(channelData);
          wsRef.current.send(JSON.stringify({ audio: base64 }));
        }
      };

      // Start client-side speech recognition for instant stop barge-in, interim preview, and fallback when native Live is offline
      // @ts-ignore
      const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (SpeechRecognition) {
        try {
          const rec = new SpeechRecognition();
          rec.continuous = true;
          rec.interimResults = true;
          rec.lang = 'en-US';

          rec.onresult = (evt: any) => {
            let interimTranscript = '';
            let finalTranscript = '';

            for (let i = evt.resultIndex; i < evt.results.length; ++i) {
              if (evt.results[i].isFinal) {
                finalTranscript += evt.results[i][0].transcript;
              } else {
                interimTranscript += evt.results[i][0].transcript;
              }
            }

            const currentSpoken = (finalTranscript || interimTranscript).trim();
            if (!currentSpoken) return;

            // Voice barge-in: allow instant spoken "stop" / "quiet" / "interrupt" even while AI is speaking
            if (isStopCommand(currentSpoken)) {
              setLiveTranscript(prev => prev.filter(m => m.id !== 'interim-voice'));
              handleInterruptRef.current();
              return;
            }

            // Acoustic echo guard: ignore microphone pickup while Eclipse voice is speaking or cooling down
            if (isAiSpeakingRef.current || isAudioPlaying() || Date.now() < speechEndCooldownUntilRef.current) {
              setLiveTranscript(prev => prev.filter(m => m.id !== 'interim-voice'));
              return;
            }

            // When streaming raw audio PCM to Gemini Live over WebSocket, let Gemini Live handle speech-to-text directly.
            // Only use SpeechRecognition for visual interim subtitles & voice barge-in interrupt ("stop") to prevent duplicate text turns.
            if (isMicActiveRef.current && wsRef.current?.readyState === WebSocket.OPEN) {
              if (!finalTranscript.trim()) {
                setActiveSpeechState('listening');
                setLiveTranscript(prev => [
                  ...prev.filter(m => m.id !== 'interim-voice'),
                  { id: 'interim-voice', sender: 'user' as const, text: currentSpoken, timestamp: Date.now() }
                ].slice(-20));
              } else {
                setLiveTranscript(prev => prev.filter(m => m.id !== 'interim-voice'));
              }
              return;
            }

            if (!finalTranscript.trim()) {
              setActiveSpeechState('listening');
              setLiveTranscript(prev => [
                ...prev.filter(m => m.id !== 'interim-voice'),
                { id: 'interim-voice', sender: 'user' as const, text: currentSpoken, timestamp: Date.now() }
              ].slice(-20));
            }

            if (finalTranscript.trim()) {
              const textToSend = finalTranscript.trim();
              setLiveTranscript(prev => prev.filter(m => m.id !== 'interim-voice'));
              handleSendTextRef.current(textToSend);
            }
          };

          rec.onerror = (e: any) => {
            if (e.error !== 'no-speech' && e.error !== 'aborted') {
              console.warn("Speech recognition warning:", e.error);
            }
          };

          rec.onend = () => {
            if (isMicActiveRef.current && speechRecRef.current === rec) {
              setTimeout(() => {
                if (isMicActiveRef.current && speechRecRef.current === rec) {
                  try { rec.start(); } catch {}
                }
              }, 150);
            }
          };

          rec.start();
          speechRecRef.current = rec;
        } catch (recErr) {
          console.warn("Speech recognition init exception:", recErr);
        }
      }

      setIsMicActive(true);
      setActiveSpeechState('listening');

    } catch (err: any) {
      console.warn("Microphone access denied:", err.message);
      setError("Microphone permission denied. You can continue real-time chat via text.");
      isMicActiveRef.current = false;
      setIsMicActive(false);
      setActiveSpeechState('idle');
    }
  };

  // Stop microphone streaming
  const stopMic = () => {
    isMicActiveRef.current = false;
    setIsMicActive(false);
    setActiveSpeechState(activeSpeechState === 'speaking' ? 'speaking' : 'idle');

    if (speechRecRef.current) {
      const oldRec = speechRecRef.current;
      speechRecRef.current = null;
      try {
        oldRec.onend = null;
        oldRec.stop();
      } catch {}
    }

    if (streamRef.current) {
      streamRef.current.getTracks().forEach(t => t.stop());
      streamRef.current = null;
    }
    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current = null;
    }
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ vadReset: true }));
    }

    if (inputAudioCtxRef.current) {
      inputAudioCtxRef.current.close().catch(() => {});
      inputAudioCtxRef.current = null;
    }
    inputAnalyserRef.current = null;
  };

  // Toggle microphone
  const toggleMic = () => {
    if (isMicActive) {
      stopMic();
    } else {
      startMic();
    }
  };

  // Interrupt current AI speech & cancel all in-flight responses immediately
  const handleInterrupt = useCallback(() => {
    turnGenRef.current += 1;
    ignoreIncomingTurnRef.current = true;
    isAiSpeakingRef.current = false;
    speechEndCooldownUntilRef.current = Date.now() + 250;

    if (activeFetchAbortRef.current) {
      try {
        activeFetchAbortRef.current.abort();
      } catch {}
      activeFetchAbortRef.current = null;
    }

    resetAudioPlayback();
    currentAiSpeechTextRef.current = '';
    receivedAudioThisTurnRef.current = false;
    setIsScanningRadar(false);
    setActiveSpeechState(isMicActiveRef.current ? 'listening' : 'idle');

    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ interrupt: true }));
    }
  }, []);

  useEffect(() => {
    handleInterruptRef.current = handleInterrupt;
  }, [handleInterrupt]);

  // Speak DriveLogic greeting helper using Gemini 3.8 Flash + Eclipse Neural Female Voice (Kore)
  const speakGreeting = useCallback(async (appendTranscript = false) => {
    turnGenRef.current += 1;
    const myTurnGen = turnGenRef.current;
    ignoreIncomingTurnRef.current = false;

    if (activeFetchAbortRef.current) {
      try { activeFetchAbortRef.current.abort(); } catch {}
    }
    const controller = new AbortController();
    activeFetchAbortRef.current = controller;
    const myPlaybackGen = resetAudioPlayback();

    const greetingText = DRIVE_LOGIC_GREETING;

    // Render startup greeting immediately (0ms optimistic UI) while audio fetches asynchronously
    if (appendTranscript) {
      setLiveTranscript(prev => {
        const cleanedPrev = prev.filter(m => m.id !== 'interim-voice');
        const last = cleanedPrev[cleanedPrev.length - 1];
        if (last && last.text === greetingText && last.sender === 'ai') return cleanedPrev;
        return [...cleanedPrev, { id: makeMsgId('ai'), sender: 'ai' as const, text: greetingText, timestamp: Date.now() }].slice(-20);
      });
    } else {
      setLiveTranscript(prev => {
        if (prev.length === 0) {
          return [{ id: 'init-greeting', sender: 'ai' as const, text: greetingText, timestamp: Date.now() }];
        }
        return prev;
      });
    }

    if (voiceVolume === 'mute' || typeof window === 'undefined') return;

    let preRenderedAudio: string | null = null;
    try {
      let customApiKey: string | undefined;
      try {
        const storedKey = localStorage.getItem('ztcd_gemini_api_key');
        if (storedKey && storedKey.trim()) customApiKey = storedKey.trim();
      } catch {}

      const res = await fetch('/api/v1/startup-greeting', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(customApiKey ? { 'x-gemini-api-key': customApiKey } : {}),
        },
        body: JSON.stringify({ vehicleModel: vehicleModelRef.current }),
        signal: controller.signal,
      });

      if (myTurnGen !== turnGenRef.current || controller.signal.aborted) return;

      if (res.ok) {
        const data = await safeParseJson(res);
        if (data?.audio) {
          preRenderedAudio = data.audio;
        }
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') return;
    }

    if (myTurnGen !== turnGenRef.current || controller.signal.aborted) return;

    try {
      isAiSpeakingRef.current = true;
      setActiveSpeechState('speaking');
      ensureOutputAudio();
      const onSpeechDone = () => {
        isAiSpeakingRef.current = false;
        speechEndCooldownUntilRef.current = Date.now() + 700;
        setActiveSpeechState(isMicActiveRef.current ? 'listening' : 'idle');
      };
      if (preRenderedAudio && outputAudioCtxRef.current && outputAnalyserRef.current) {
        playAudioChunk(
          outputAudioCtxRef.current,
          preRenderedAudio,
          outputAnalyserRef.current,
          onSpeechDone,
          myPlaybackGen
        );
      } else if (outputAudioCtxRef.current && outputAnalyserRef.current) {
        void speakWithEclipseTTS(
          greetingText,
          outputAudioCtxRef.current,
          outputAnalyserRef.current,
          onSpeechDone,
          myPlaybackGen
        );
      } else {
        onSpeechDone();
      }
    } catch {
      isAiSpeakingRef.current = false;
      setActiveSpeechState(isMicActiveRef.current ? 'listening' : 'idle');
    }
  }, [voiceVolume, makeMsgId]);

  // Send text message (with Eclipse natural female voice reply, Google Search grounding & tool calls)
  const handleSendText = async (textToSend: string) => {
    const rawTrimmed = textToSend.trim();
    if (!rawTrimmed) return;

    setTextInput('');
    setError(null);

    // Handle explicit stop/interrupt text or voice command immediately
    if (isStopCommand(rawTrimmed)) {
      handleInterrupt();
      return;
    }

    ensureOutputAudio();

    // Cancel any ongoing speech or fetch before starting this turn
    if (activeFetchAbortRef.current) {
      try { activeFetchAbortRef.current.abort(); } catch {}
      activeFetchAbortRef.current = null;
    }
    const myPlaybackGen = resetAudioPlayback();
    isAiSpeakingRef.current = false;
    ignoreIncomingTurnRef.current = false;
    turnGenRef.current += 1;
    const myTurnGen = turnGenRef.current;

    // Check if the user said or typed the wake word "Hey, DriveLogic."
    const wakeCheck = parseWakeWordInput(rawTrimmed);
    if (wakeCheck.matched && wakeCheck.afterWake.length <= 2) {
      const userMsgId = makeMsgId('user');
      setLiveTranscript(prev => [
        ...prev.filter(m => m.id !== 'interim-voice'),
        { id: userMsgId, sender: 'user' as const, text: rawTrimmed, timestamp: Date.now() }
      ].slice(-20));
      savePersistentMessage({ sender: 'user', text: rawTrimmed }, userRef.current?.uid);
      setActionNotification('Wake Word Active: "Hey, DriveLogic"');
      setTimeout(() => setActionNotification(null), 3500);
      setIsOpen(true);
      setIsMini(false);
      await speakGreeting(true);
      return;
    }

    // If the user prefixed a command with "Hey, DriveLogic, <command>", strip the wake word prefix so Gemini executes the command cleanly
    const trimmed = wakeCheck.matched && wakeCheck.afterWake.length > 2 ? wakeCheck.afterWake : rawTrimmed;

    // Add user message to transcript (stripping any lingering interim placeholder)
    const userMsgId = makeMsgId('user');
    setLiveTranscript(prev => [
      ...prev.filter(m => m.id !== 'interim-voice'),
      { id: userMsgId, sender: 'user' as const, text: rawTrimmed, timestamp: Date.now() }
    ].slice(-20));
    savePersistentMessage({ sender: 'user', text: rawTrimmed }, userRef.current?.uid);

    // If live WebSocket is connected, send text to Gemini Live
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      setActiveSpeechState('thinking');
      wsRef.current.send(JSON.stringify({ text: trimmed, useSearch }));
    } else {
      // REST fallback: Use /api/v1/cmd (which returns Google Search Grounding + Eclipse 24kHz PCM audio)
      setActiveSpeechState('thinking');
      const controller = new AbortController();
      activeFetchAbortRef.current = controller;

      const payload = JSON.stringify({
        text: trimmed,
        useSearch,
        includeAudio: false,
        contextData: {
          speed: speedRef.current,
          rpm: rpmRef.current,
          isRecording: isRecordingRef.current,
          vehicleModel: vehicleModelRef.current,
          coolantTemp: obdDataRef.current?.coolantTemp || 90,
          dtcs: obdDataRef.current?.dtcs || [],
          voltage: obdDataRef.current?.voltage || 14.2
        },
        history: liveTranscript
          .filter(m => m.sender === 'user' || m.sender === 'ai')
          .slice(-4)
          .map(m => ({
            sender: m.sender,
            text: m.text
          }))
      });

      const fetchCmdJson = async (): Promise<any | null> => {
        for (let attempt = 0; attempt < 2; attempt++) {
          const response = await fetch('/api/v1/cmd', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
            signal: controller.signal
          });
          const parsed = await safeParseJson(response);
          if (response.ok && parsed) {
            return parsed;
          }
          // If server returned HTML (e.g. warmup/restart page), wait briefly and retry once
          if (attempt === 0 && !controller.signal.aborted) {
            await new Promise(r => setTimeout(r, 700));
            continue;
          }
          return null;
        }
        return null;
      };

      try {
        const data = await fetchCmdJson();
        if (myTurnGen !== turnGenRef.current || controller.signal.aborted) {
          return;
        }
        if (!data) {
          setError("Reconnecting server...");
          setActiveSpeechState(isMicActiveRef.current ? 'listening' : 'idle');
          return;
        }

        const replyText = formatDisplayText(data.text || data.reply || "Done.");

        // Add AI message to transcript with web search sources
        const aiMsgId = makeMsgId('ai');
        setLiveTranscript(prev => [
          ...prev.filter(m => m.id !== 'interim-voice'),
          {
            id: aiMsgId,
            sender: 'ai' as const,
            text: replyText,
            timestamp: Date.now(),
            sources: data.sources
          }
        ].slice(-20));
        savePersistentMessage({ sender: 'ai', text: replyText }, userRef.current?.uid);

        // Execute all returned voice tool actions
        const fCalls = data.functionCalls || data.actions;
        if (fCalls && fCalls.length > 0) {
          fCalls.forEach((call: any) => executeToolCall(call));
        }

        // Play Eclipse natural female voice (either pre-rendered data.audio or via speakWithEclipseTTS)
        if (voiceVolume !== 'mute') {
          isAiSpeakingRef.current = true;
          setActiveSpeechState('speaking');
          ensureOutputAudio();
          const onSpeechDone = () => {
            isAiSpeakingRef.current = false;
            speechEndCooldownUntilRef.current = Date.now() + 700;
            setActiveSpeechState(isMicActiveRef.current ? 'listening' : 'idle');
          };
          if (data.audio && outputAudioCtxRef.current && outputAnalyserRef.current) {
            playAudioChunk(
              outputAudioCtxRef.current,
              data.audio,
              outputAnalyserRef.current,
              onSpeechDone,
              myPlaybackGen
            );
          } else if (outputAudioCtxRef.current && outputAnalyserRef.current) {
            speakWithEclipseTTS(
              replyText,
              outputAudioCtxRef.current,
              outputAnalyserRef.current,
              onSpeechDone,
              myPlaybackGen
            );
          } else {
            onSpeechDone();
          }
        } else {
          setActiveSpeechState(isMicActiveRef.current ? 'listening' : 'idle');
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || myTurnGen !== turnGenRef.current) {
          return;
        }
        console.warn("Text chat fallback notice:", err?.message || err);
        setError("Server busy. Retry.");
        setActiveSpeechState(isMicActiveRef.current ? 'listening' : 'idle');
      } finally {
        if (activeFetchAbortRef.current === controller) {
          activeFetchAbortRef.current = null;
        }
      }
    }
  };

  const handleSendTextRef = useRef(handleSendText);
  useEffect(() => {
    handleSendTextRef.current = handleSendText;
  });

  // Unified Live Chat startup handler triggered by wake words "Hey, Drive Logic"
  const activateLiveChatFromWakeWord = useCallback((commandText?: string) => {
    setActionNotification('Wake Word Detected: "Hey, Drive Logic" — Live Chat Active');
    setTimeout(() => setActionNotification(null), 3500);
    ensureOutputAudio();
    setIsOpen(true);
    setIsMini(false);
    connectLiveSession();

    const trimmedCmd = String(commandText || '').trim();
    if (trimmedCmd.length > 2) {
      handleSendTextRef.current(trimmedCmd);
      startMic();
    } else {
      speakGreeting(true);
      startMic();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectLiveSession, speakGreeting]);

  // Listen for "drivelogic:wake" events dispatched from GPSTab or anywhere in the dashboard
  useEffect(() => {
    const onGlobalWake = (e: Event) => {
      const detail = (e as CustomEvent)?.detail || {};
      activateLiveChatFromWakeWord(detail.command);
    };
    window.addEventListener('drivelogic:wake', onGlobalWake);
    return () => window.removeEventListener('drivelogic:wake', onGlobalWake);
  }, [activateLiveChatFromWakeWord]);

  // Unlock AudioContext silently on first user interaction without unsolicited speech prior to "Hey, Drive Logic"
  useEffect(() => {
    const unlockAudioSilently = () => {
      ensureOutputAudio();
      window.removeEventListener('pointerdown', unlockAudioSilently);
      window.removeEventListener('keydown', unlockAudioSilently);
    };
    window.addEventListener('pointerdown', unlockAudioSilently, { once: true });
    window.addEventListener('keydown', unlockAudioSilently, { once: true });

    return () => {
      window.removeEventListener('pointerdown', unlockAudioSilently);
      window.removeEventListener('keydown', unlockAudioSilently);
    };
  }, []);

  // Continuous background wake-word detection for "Hey, Drive Logic" to start up Live Chat hands-free
  useEffect(() => {
    if (!wakeWordActive || isMicActive) {
      if (wakeWordRecRef.current) {
        const oldRec = wakeWordRecRef.current;
        wakeWordRecRef.current = null;
        try {
          oldRec.onend = null;
          oldRec.stop();
        } catch {}
      }
      return;
    }

    // @ts-ignore
    const SpeechRecognition = typeof window !== 'undefined' && (window.SpeechRecognition || window.webkitSpeechRecognition);
    if (!SpeechRecognition) return;

    let isMounted = true;
    let restartTimer: any = null;
    let wakeDebounceTimer: any = null;
    let isListeningNow = false;

    const triggerWakeAction = (afterWakeText: string) => {
      if (!isMounted) return;
      if (wakeDebounceTimer) {
        clearTimeout(wakeDebounceTimer);
        wakeDebounceTimer = null;
      }

      if (wakeWordRecRef.current) {
        const oldRec = wakeWordRecRef.current;
        wakeWordRecRef.current = null;
        try {
          oldRec.onend = null;
          oldRec.stop();
        } catch {}
      }
      isListeningNow = false;

      activateLiveChatFromWakeWord(afterWakeText);
    };

    const startWakeWordListener = () => {
      if (!isMounted || !wakeWordActiveRef.current || isMicActiveRef.current || isListeningNow) return;
      try {
        const rec = new SpeechRecognition();
        rec.continuous = true;
        rec.interimResults = true;
        rec.lang = 'en-US';

        rec.onstart = () => {
          isListeningNow = true;
        };

        rec.onresult = (evt: any) => {
          for (let i = evt.resultIndex; i < evt.results.length; ++i) {
            const transcript = String(evt.results[i][0]?.transcript || '').trim();
            if (!transcript) continue;

            // Voice barge-in stop command even from background wake listener
            if (isStopCommand(transcript)) {
              handleInterruptRef.current();
              return;
            }

            // Echo guard: never trigger wake word while Eclipse voice is speaking or cooling down
            if (isAiSpeakingRef.current || isAudioPlaying() || Date.now() < speechEndCooldownUntilRef.current) {
              continue;
            }

            // Require explicit "Hey/Hi/OK" prefix in background so AI output never self-triggers
            const { matched, afterWake } = parseWakeWordInput(transcript, true);
            if (matched) {
              if (evt.results[i].isFinal) {
                triggerWakeAction(afterWake);
                return;
              } else {
                // Fast 320ms debounce so "Hey, Drive Logic" pops open Live Chat almost instantaneously
                if (wakeDebounceTimer) clearTimeout(wakeDebounceTimer);
                wakeDebounceTimer = setTimeout(() => {
                  triggerWakeAction(afterWake);
                }, 320);
              }
            }
          }
        };

        rec.onerror = (e: any) => {
          isListeningNow = false;
          if (e?.error !== 'not-allowed' && e?.error !== 'service-not-allowed') {
            if (isMounted && wakeWordActiveRef.current && !isMicActiveRef.current && wakeWordRecRef.current === rec) {
              if (restartTimer) clearTimeout(restartTimer);
              restartTimer = setTimeout(startWakeWordListener, 700);
            }
          }
        };

        rec.onend = () => {
          isListeningNow = false;
          if (isMounted && wakeWordActiveRef.current && !isMicActiveRef.current && wakeWordRecRef.current === rec) {
            if (restartTimer) clearTimeout(restartTimer);
            restartTimer = setTimeout(() => {
              startWakeWordListener();
            }, 400);
          }
        };

        wakeWordRecRef.current = rec;
        rec.start();
      } catch {
        isListeningNow = false;
        restartTimer = setTimeout(startWakeWordListener, 1500);
      }
    };

    startWakeWordListener();

    // Ensure wake-word listener starts immediately on any user interaction if initially deferred by browser permissions
    const onUserGesture = () => {
      if (isMounted && wakeWordActiveRef.current && !isMicActiveRef.current && !isListeningNow) {
        startWakeWordListener();
      }
    };
    window.addEventListener('pointerdown', onUserGesture, { passive: true });
    window.addEventListener('keydown', onUserGesture, { passive: true });

    return () => {
      isMounted = false;
      if (restartTimer) clearTimeout(restartTimer);
      if (wakeDebounceTimer) clearTimeout(wakeDebounceTimer);
      window.removeEventListener('pointerdown', onUserGesture);
      window.removeEventListener('keydown', onUserGesture);
      if (wakeWordRecRef.current) {
        const oldRec = wakeWordRecRef.current;
        wakeWordRecRef.current = null;
        try {
          oldRec.onend = null;
          oldRec.stop();
        } catch {}
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wakeWordActive, isMicActive, parseWakeWordInput, activateLiveChatFromWakeWord]);

  // Hands-Free Proactive Multi-Source 911 / Crime Radar / Waze / Weather / Prior-Trips / Prior-Chats Verbal Briefing
  const runProactiveHazardBriefing = useCallback(
    async (
      targetLocation?: string,
      preloadedVerbalAlert?: string,
      preloadedSources?: { title: string; uri: string }[]
    ) => {
      if (isScanningRadar) return;
      setIsScanningRadar(true);

      turnGenRef.current += 1;
      const myTurnGen = turnGenRef.current;
      ignoreIncomingTurnRef.current = false;

      if (activeFetchAbortRef.current) {
        try { activeFetchAbortRef.current.abort(); } catch {}
      }
      const controller = new AbortController();
      activeFetchAbortRef.current = controller;
      const myPlaybackGen = resetAudioPlayback();

      const effectiveLocation =
        targetLocation ||
        navigationRef.current?.to ||
        navigationRef.current?.from ||
        'Binghamton, NY';

      const onSpeechDone = () => {
        isAiSpeakingRef.current = false;
        speechEndCooldownUntilRef.current = Date.now() + 250;
        setActiveSpeechState(isMicActiveRef.current ? 'listening' : 'idle');
      };

      try {
        ensureOutputAudio();

        if (preloadedVerbalAlert) {
          const shortAlert = formatDisplayText(preloadedVerbalAlert);
          setProactiveBanner({
            text: shortAlert,
            location: effectiveLocation,
            sources: preloadedSources,
            feeds: ['911 CAD Dispatch', 'Crime Radar App', 'Waze Live', 'Prior Trips', 'Prior Chats', 'Weather Radar']
          });

          setLiveTranscript(prev => [
            ...prev.filter(m => m.id !== 'interim-voice'),
            {
              id: makeMsgId('ai'),
              sender: 'ai' as const,
              text: shortAlert,
              timestamp: Date.now(),
              sources: preloadedSources
            }
          ].slice(-20));
          savePersistentMessage({ sender: 'ai', text: shortAlert }, userRef.current?.uid);

          if (voiceVolume !== 'mute' && outputAudioCtxRef.current && outputAnalyserRef.current) {
            isAiSpeakingRef.current = true;
            setActiveSpeechState('speaking');
            await speakWithEclipseTTS(
              shortAlert,
              outputAudioCtxRef.current,
              outputAnalyserRef.current,
              onSpeechDone,
              myPlaybackGen
            );
          }
          setIsScanningRadar(false);
          return;
        }

        let lat = 42.0987;
        let lng = -75.9180;
        if (typeof navigator !== 'undefined' && navigator.geolocation) {
          try {
            const pos = await new Promise<GeolocationPosition>((resolve, reject) => {
              navigator.geolocation.getCurrentPosition(resolve, reject, {
                enableHighAccuracy: false,
                timeout: 800,
                maximumAge: 60000
              });
            });
            lat = pos.coords.latitude;
            lng = pos.coords.longitude;
          } catch {
            // Use default Binghamton, NY coordinates immediately if geolocation times out
          }
        }

        if (myTurnGen !== turnGenRef.current || controller.signal.aborted) return;

        const customKey = localStorage.getItem('ztcd_gemini_api_key');
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (customKey && customKey.trim()) {
          headers['x-gemini-api-key'] = customKey.trim();
        }

        const res = await fetch('/api/v1/proactive-radar', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            location: effectiveLocation,
            lat,
            lng,
            telemetry: {
              speed: speedRef.current,
              rpm: rpmRef.current,
              isRecording: isRecordingRef.current,
              coolantTemp: obdDataRef.current?.coolantTemp || 90,
              dtcs: obdDataRef.current?.dtcs || [],
              voltage: obdDataRef.current?.voltage || 14.2
            },
            includeAudio: false
          }),
          signal: controller.signal
        });

        if (myTurnGen !== turnGenRef.current || controller.signal.aborted) return;

        const data = res.ok ? await safeParseJson(res) : null;
        if (!data) {
          throw new Error(`Proactive radar returned ${res.status}`);
        }

        const verbalText = formatDisplayText(
          data.verbalAlert ||
          data.summary ||
          "Hazards ahead nearby."
        );

        const feedLabels = Array.isArray(data.scrapedFeeds)
          ? data.scrapedFeeds.map((f: any) => f.source)
          : ['911 CAD Dispatch', 'Crime Radar App', 'Waze Live', 'Prior Trips', 'Prior Chats', 'Weather Radar'];

        setProactiveBanner({
          text: verbalText,
          location: data.location || effectiveLocation,
          sources: data.sources,
          feeds: feedLabels
        });

        setLiveTranscript(prev => [
          ...prev.filter(m => m.id !== 'interim-voice'),
          {
            id: makeMsgId('ai'),
            sender: 'ai' as const,
            text: verbalText,
            timestamp: Date.now(),
            sources: data.sources
          }
        ].slice(-20));
        savePersistentMessage({ sender: 'ai', text: verbalText }, userRef.current?.uid);

        if (voiceVolume !== 'mute') {
          isAiSpeakingRef.current = true;
          setActiveSpeechState('speaking');
          ensureOutputAudio();
          if (data.audio && outputAudioCtxRef.current && outputAnalyserRef.current) {
            playAudioChunk(
              outputAudioCtxRef.current,
              data.audio,
              outputAnalyserRef.current,
              onSpeechDone,
              myPlaybackGen
            );
          } else if (outputAudioCtxRef.current && outputAnalyserRef.current) {
            void speakWithEclipseTTS(
              verbalText,
              outputAudioCtxRef.current,
              outputAnalyserRef.current,
              onSpeechDone,
              myPlaybackGen
            );
          } else {
            onSpeechDone();
          }
        }
      } catch (err: any) {
        if (err?.name !== 'AbortError') {
          console.warn('[DriveLogic Proactive 911 & Hazard Scan Notice]:', err);
        }
      } finally {
        if (activeFetchAbortRef.current === controller) {
          activeFetchAbortRef.current = null;
        }
        setIsScanningRadar(false);
      }
    },
    [isScanningRadar, voiceVolume, makeMsgId]
  );

  useEffect(() => {
    runProactiveHazardBriefingRef.current = runProactiveHazardBriefing;
  }, [runProactiveHazardBriefing]);

  // Listen for manual or automated "drivelogic:proactive-scan" events from anywhere in the app
  useEffect(() => {
    const onProactiveScan = (e: Event) => {
      const detail = (e as CustomEvent)?.detail || {};
      runProactiveHazardBriefingRef.current(detail.location, detail.verbalAlert, detail.sources);
    };
    window.addEventListener('drivelogic:proactive-scan', onProactiveScan);
    return () => window.removeEventListener('drivelogic:proactive-scan', onProactiveScan);
  }, []);

  // Hazard, 911 CAD, and Crime Radar briefings are spoken ONLY UPON REQUEST from the driver
  // (via voice command e.g. "What's ahead on my route?", "Check crime radar", or tapping "Radar On Request").

  // Pre-warm Live WebSocket on mount so gemini-3.8-live is already connected at 0ms when user opens chat or says "Hey, Drive Logic"
  useEffect(() => {
    const warmTimer = setTimeout(() => {
      void connectLiveSession();
    }, 350);
    return () => {
      clearTimeout(warmTimer);
      stopMic();
      if (wsRef.current) {
        const currentWs = wsRef.current;
        wsRef.current = null;
        currentWs.close();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Ensure Live WebSocket is connected whenever Live Chat opens
  useEffect(() => {
    if (isOpen) {
      void connectLiveSession();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  const getStatusLabel = () => {
    if (isScanningRadar) return 'Scraping 911 CAD, Crime Radar, Waze, Weather & Trip Logs...';
    switch (activeSpeechState) {
      case 'connecting': return 'Connecting to DriveLogic (Eclipse Voice)...';
      case 'listening': return 'DriveLogic listening hands-free...';
      case 'speaking': return 'DriveLogic (Eclipse) speaking...';
      case 'thinking': return 'DriveLogic searching web & 911 feeds...';
      default: return isLive ? (isMicActive ? 'Hands-Free Mic Active • Speak anytime' : 'Hands-Free Wake: "Hey, DriveLogic" • 911 Radar Active') : 'Hands-Free Wake: "Hey, DriveLogic"';
    }
  };

  return (
    <>
      {/* Non-Intrusive Hands-Free Proactive 911 / Crime Radar / Waze / Prior-Trip Verbal Alert Banner */}
      <AnimatePresence>
        {proactiveBanner && !isOpen && (
          <motion.div
            initial={{ opacity: 0, y: 16, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 16, scale: 0.96 }}
            className="fixed bottom-32 left-3 right-3 max-w-md mx-auto z-40 glass-card rounded-2xl p-3 border border-rose-500/40 bg-zinc-950/95 backdrop-blur-xl shadow-[0_8px_30px_rgba(244,63,94,0.28)]"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="px-2 py-0.5 rounded-full bg-rose-500/20 border border-rose-500/40 text-rose-300 text-[8.5px] font-mono font-bold uppercase flex items-center gap-1">
                  <Siren size={10} className="animate-pulse text-rose-400" />
                  <span>911 • Crime Radar • Waze • Trip Log Alert</span>
                </span>
                <span className="px-1.5 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-500/30 text-emerald-300 text-[8px] font-mono">
                  Eclipse Voice Live
                </span>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => runProactiveHazardBriefing(proactiveBanner.location, proactiveBanner.text, proactiveBanner.sources)}
                  className="px-2 py-0.5 rounded bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/30 text-[8.5px] font-mono cursor-pointer"
                  title="Replay verbal warning"
                >
                  Replay
                </button>
                <button
                  type="button"
                  onClick={() => setProactiveBanner(null)}
                  className="p-1 text-white/40 hover:text-white rounded cursor-pointer"
                  title="Dismiss banner"
                >
                  <X size={12} />
                </button>
              </div>
            </div>

            <p className="text-[11px] text-white/90 leading-snug mt-1.5 font-sans">
              {proactiveBanner.text}
            </p>

            {proactiveBanner.sources && proactiveBanner.sources.length > 0 && (
              <div className="mt-2 pt-1.5 border-t border-white/10 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
                <span className="text-[8.5px] font-mono text-blue-300 shrink-0 flex items-center gap-0.5">
                  <Search size={8} /> Grounded:
                </span>
                {proactiveBanner.sources.slice(0, 3).map((src, idx) => (
                  <a
                    key={idx}
                    href={src.uri}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-[8.5px] font-mono text-white/60 hover:text-emerald-300 bg-white/5 px-1.5 py-0.5 rounded border border-white/10 truncate max-w-[130px] shrink-0"
                  >
                    {src.title}
                  </a>
                ))}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Floating Launcher Button + Instant Hands-Free 911 Radar Trigger (Positioned above bottom nav on the left side) */}
      {!isOpen && (
        <div className="fixed bottom-20 left-4 z-40 flex items-center gap-1.5">
          <button
            onClick={() => {
              setIsOpen(true);
              setIsMini(false);
            }}
            className="px-3.5 py-2 rounded-full bg-gradient-to-r from-emerald-600 via-teal-600 to-emerald-500 text-white shadow-[0_4px_20px_rgba(16,185,129,0.35)] flex items-center gap-2 hover:scale-105 active:scale-95 transition-all duration-200 group border border-emerald-400/40 cursor-pointer"
            title='Open DriveLogic Live Voice Chat (Eclipse Female Voice • Google Search & 911 Radar Grounded)'
          >
            <div className="relative flex items-center justify-center">
              <Sparkles size={16} className="animate-pulse text-emerald-100" />
              <span className="absolute -top-1 -right-1 flex h-2 w-2">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-300"></span>
              </span>
            </div>
            <div className="flex flex-col text-left">
              <span className="text-[11px] font-bold tracking-wide leading-none">DriveLogic</span>
              <span className="text-[8.5px] font-mono text-emerald-100/90 leading-tight mt-0.5">
                {wakeWordActive ? 'Say "Hey, Drive Logic"' : 'Eclipse Live Voice'}
              </span>
            </div>
          </button>

          <button
            type="button"
            onClick={() => runProactiveHazardBriefing()}
            disabled={isScanningRadar}
            className={cn(
              "p-2.5 rounded-full border shadow-lg transition-all cursor-pointer flex items-center justify-center",
              isScanningRadar
                ? "bg-rose-600/80 text-white border-rose-400 animate-pulse"
                : "bg-zinc-950/90 hover:bg-rose-950/80 text-rose-400 border-rose-500/40"
            )}
            title="Check Waze, 911 Dispatch & Crime Radar on Request"
          >
            <Siren size={15} className={cn(isScanningRadar && "animate-spin")} />
          </button>

          {(activeSpeechState === 'speaking' || activeSpeechState === 'thinking' || isScanningRadar) && (
            <button
              type="button"
              onClick={handleInterrupt}
              className="px-3 py-2 rounded-full bg-red-600 hover:bg-red-500 text-white border border-red-400 shadow-[0_0_16px_rgba(239,68,68,0.5)] text-[10px] font-mono font-bold uppercase flex items-center gap-1.5 transition-all cursor-pointer animate-pulse"
              title="Stop DriveLogic voice immediately"
            >
              <Square size={10} fill="currentColor" />
              <span>Stop</span>
            </button>
          )}
        </div>
      )}

      {/* Real-Time Chat Assistant Window (Positioned cleanly above bottom nav) */}
      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ opacity: 0, scale: 0.92, y: 20 }}
            animate={{ 
              opacity: 1, 
              scale: 1, 
              y: 0, 
              height: isMini ? 150 : 490
            }}
            exit={{ opacity: 0, scale: 0.92, y: 20 }}
            className="fixed bottom-20 left-3 right-3 max-w-md mx-auto z-[65] glass-card rounded-3xl overflow-hidden border border-emerald-500/30 shadow-[0_12px_40px_rgba(0,0,0,0.65)] flex flex-col bg-zinc-950/95 backdrop-blur-xl"
          >
            {/* Header */}
            <div className="p-3 bg-gradient-to-r from-emerald-950/70 via-zinc-900/90 to-zinc-900/95 border-b border-emerald-500/20 shrink-0 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <div className="p-1.5 bg-emerald-500/20 rounded-xl border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0">
                    <Radio size={14} className={cn(isLive && "animate-pulse")} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-xs font-bold uppercase tracking-wider text-white whitespace-nowrap">DriveLogic</span>
                      <span className="px-1.5 py-0.2 rounded-full text-[8px] font-bold font-mono bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 shrink-0">
                        Eclipse Voice
                      </span>
                    </div>
                    <span className="text-[8.5px] font-mono text-emerald-400/80 leading-none truncate block mt-0.5">
                      {isLive ? 'Gemini Live • Eclipse Natural Voice • Search Grounded' : 'Connecting to Gemini Live (Eclipse Voice)...'}
                    </span>
                  </div>
                </div>

                {/* Window Action Controls */}
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={cycleVolume}
                    className="p-1.5 rounded-lg bg-white/10 hover:bg-white/15 border border-white/10 text-white/80 hover:text-white transition-all cursor-pointer"
                    title={`Voice Volume: ${voiceVolume.toUpperCase()} (Tap to change)`}
                  >
                    {voiceVolume === 'mute' ? (
                      <VolumeX size={13} className="text-red-400" />
                    ) : voiceVolume === 'low' ? (
                      <Volume1 size={13} className="text-emerald-300" />
                    ) : (
                      <Volume2 size={13} className="text-emerald-400" />
                    )}
                  </button>

                  <button 
                    type="button"
                    onClick={() => setIsMini(!isMini)}
                    className="p-1.5 hover:bg-white/10 rounded-lg text-white/60 hover:text-white transition-colors cursor-pointer"
                    title={isMini ? "Expand Chat" : "Minimize"}
                  >
                    {isMini ? <Maximize2 size={13} /> : <Minimize2 size={13} />}
                  </button>

                  <button 
                    type="button"
                    onClick={() => setIsOpen(false)} 
                    className="p-1.5 hover:bg-white/10 rounded-lg text-white/60 hover:text-white transition-colors cursor-pointer"
                    title="Close DriveLogic Assistant"
                  >
                    <X size={15} />
                  </button>
                </div>
              </div>

              {/* Sub-row for Radar On Request, Search Grounding, and Eclipse Voice indicator */}
              <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pt-0.5">
                <button
                  type="button"
                  onClick={() => runProactiveHazardBriefing()}
                  disabled={isScanningRadar}
                  className="px-2 py-0.5 rounded-full border flex items-center gap-1 text-[8.5px] font-mono tracking-wide transition-all cursor-pointer shrink-0 bg-rose-500/20 text-rose-300 border-rose-400/50 hover:bg-rose-500/30"
                  title="Speak Waze, 911 Dispatch & Crime Radar on Request"
                >
                  <Siren size={10} className={isScanningRadar ? "animate-spin text-rose-400" : "text-rose-400"} />
                  <span>{isScanningRadar ? 'Scanning Radar...' : 'Radar On Request'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    const next = !useSearch;
                    setUseSearch(next);
                    localStorage.setItem('ztcd_live_use_search', String(next));
                  }}
                  className={cn(
                    "px-2 py-0.5 rounded-full border flex items-center gap-1 text-[8.5px] font-mono tracking-wide transition-all cursor-pointer shrink-0",
                    useSearch 
                      ? "bg-blue-500/20 text-blue-300 border-blue-400/50 hover:bg-blue-500/30" 
                      : "bg-white/5 text-white/40 border-white/10 hover:text-white/70"
                  )}
                  title={useSearch ? "Google Search Data Grounding Enabled" : "Google Search Grounding Disabled"}
                >
                  <Search size={10} className={useSearch ? "text-blue-400" : "text-white/40"} />
                  <span>Search Grounded</span>
                </button>

                <div
                  className="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 flex items-center gap-1 text-[8.5px] font-mono tracking-wide shrink-0"
                  title="Gemini Live Natural Voice: Eclipse (Kore) exclusively"
                >
                  <Sparkles size={10} className="text-emerald-400" />
                  <span>Eclipse Voice</span>
                </div>
              </div>
            </div>

            {/* Persistent Memory & Wake Word Bar */}
            {!isMini && (
              <div className="px-3 py-1.5 bg-black/50 border-b border-white/5 flex items-center justify-between text-[9px] font-mono shrink-0">
                <span className="flex items-center gap-1.5 text-emerald-400 truncate">
                  <BrainCircuit size={11} className="shrink-0 text-emerald-400" />
                  <span className="truncate">Hands-Free: "Hey, DriveLogic" • Radar Spoken on Request</span>
                </span>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setWakeWordActive(!wakeWordActive)}
                    className={cn(
                      "px-1.5 py-0.5 rounded text-[8px] uppercase font-bold border transition-colors cursor-pointer",
                      wakeWordActive
                        ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                        : "bg-white/5 text-white/40 border-white/10"
                    )}
                    title="Toggle continuous 'Hey, DriveLogic' wake word listening"
                  >
                    {wakeWordActive ? 'Wake ON' : 'Wake OFF'}
                  </button>
                  <span className="text-white/40">{speed} mph • {rpm} rpm</span>
                  {liveTranscript.length > 0 && (
                    <button
                      onClick={handleClearMemory}
                      className="text-white/30 hover:text-white/80 p-0.5 rounded transition-colors cursor-pointer"
                      title="Reset chat history memory"
                    >
                      <RotateCcw size={10} />
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Action Toast Banner */}
            {actionNotification && (
              <motion.div 
                initial={{ opacity: 0, y: -6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                className="px-3 py-1.5 bg-emerald-500/20 border-b border-emerald-500/30 flex items-center gap-1.5 text-[9.5px] font-mono text-emerald-300 shrink-0"
              >
                <CheckCircle2 size={12} className="shrink-0 text-emerald-400" />
                <span className="truncate">{actionNotification}</span>
              </motion.div>
            )}

            {/* Subtitles & Scrollable Message History */}
            {!isMini ? (
              <div className="flex-1 overflow-y-auto p-3.5 space-y-3 bg-black/25 custom-scrollbar flex flex-col">
                {liveTranscript.length === 0 ? (
                  <div className="flex-1 flex flex-col items-center justify-center text-center p-4">
                    <div className="w-12 h-12 rounded-full bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-emerald-400 mb-3 shadow-[0_0_15px_rgba(16,185,129,0.15)]">
                      <Headphones size={22} />
                    </div>
                    <p className="text-xs font-semibold text-white/85">{DRIVE_LOGIC_GREETING}</p>
                    <p className="text-[10.5px] text-white/40 max-w-[240px] leading-relaxed mt-1">
                      Say <strong className="text-emerald-300">"Hey, DriveLogic"</strong> anytime for hands-free control, 911 & Crime Radar alerts, diagnostics, and general web queries.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {liveTranscript.map((msg) => (
                      <div key={msg.id} className={cn("flex flex-col gap-1", msg.sender === 'user' ? "items-end" : msg.sender === 'system' ? "items-center" : "items-start")}>
                        {msg.sender !== 'system' && (
                          <span className="text-[8px] font-mono uppercase tracking-wider text-white/30 flex items-center gap-1 px-1">
                            {msg.sender === 'user' ? (
                              <>You <User size={8} /></>
                            ) : (
                              <><Bot size={8} /> DriveLogic • Eclipse Voice</>
                            )}
                          </span>
                        )}

                        {msg.sender === 'system' ? (
                          <div className="px-2.5 py-1 rounded-full bg-white/5 border border-white/10 text-[9px] font-mono text-emerald-300/80 flex items-center gap-1.5 my-1">
                            <Activity size={10} className="text-emerald-400" />
                            <span>{msg.text}</span>
                          </div>
                        ) : (
                          <div className={cn(
                            "max-w-[85%] px-3 py-2 rounded-2xl text-[11px] leading-relaxed font-sans shadow-md",
                            msg.sender === 'user' 
                              ? "bg-gradient-to-r from-emerald-600 to-teal-600 text-white rounded-tr-none border border-emerald-400/30" 
                              : "bg-zinc-900/90 text-white/90 border border-emerald-500/15 rounded-tl-none"
                          )}>
                            <div>{msg.text}</div>
                            {msg.sources && msg.sources.length > 0 && (
                              <div className="mt-2 pt-1.5 border-t border-white/10 flex flex-wrap gap-1.5 items-center">
                                <span className="text-[9px] text-blue-400 flex items-center gap-1 font-medium">
                                  <Search size={9} /> Sources:
                                </span>
                                {msg.sources.map((src, srcIdx) => (
                                  <a
                                    key={srcIdx}
                                    href={src.uri}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex items-center gap-1 text-[9px] bg-blue-500/15 hover:bg-blue-500/25 text-blue-300 border border-blue-500/30 rounded px-1.5 py-0.5 transition-colors cursor-pointer"
                                  >
                                    <span className="truncate max-w-[120px]">{src.title}</span>
                                    <ExternalLink size={8} className="shrink-0 opacity-70" />
                                  </a>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                    <div ref={transcriptEndRef} />
                  </div>
                )}
              </div>
            ) : (
              <div className="flex-1 flex flex-col justify-center px-4 py-2">
                <span className="text-[8px] uppercase tracking-wider font-mono text-white/40">DriveLogic (Eclipse) • Wake: "Hey, DriveLogic"</span>
                <p className="text-[11px] text-white/90 truncate font-sans mt-0.5">
                  {liveTranscript[liveTranscript.length - 1]?.text || DRIVE_LOGIC_GREETING}
                </p>
              </div>
            )}

            {/* Waveform & Speech Status */}
            <div className="px-3 pt-2 bg-zinc-950/90 border-t border-white/5 shrink-0 flex flex-col items-center">
              {error && (
                <div className="w-full mb-2 text-[9.5px] text-amber-300 bg-amber-500/10 px-2.5 py-1 rounded-lg flex items-center gap-1.5 border border-amber-500/25">
                  <AlertTriangle size={11} className="shrink-0" />
                  <span className="truncate flex-1">{error}</span>
                  {!isLive && (
                    <button 
                      onClick={connectLiveSession}
                      className="underline text-emerald-300 hover:text-white shrink-0 ml-1 cursor-pointer"
                    >
                      Reconnect
                    </button>
                  )}
                </div>
              )}

              {/* Canvas Waveform */}
              <div className="w-full relative flex flex-col items-center">
                <canvas 
                  ref={canvasRef} 
                  width={340} 
                  height={32} 
                  className="w-full h-8 bg-black/40 rounded-xl border border-white/5 shadow-inner" 
                />
                <div className="flex items-center justify-between w-full px-1 mt-1">
                  <span className={cn(
                    "text-[9.5px] font-medium font-sans truncate",
                    activeSpeechState === 'speaking' && "text-emerald-400 font-semibold",
                    activeSpeechState === 'listening' && "text-sky-400 font-semibold",
                    (activeSpeechState === 'thinking' || isScanningRadar) && "text-amber-400 animate-pulse",
                    activeSpeechState === 'connecting' && "text-white/60",
                    activeSpeechState === 'idle' && !isScanningRadar && "text-white/40"
                  )}>
                    {getStatusLabel()}
                  </span>

                  {/* Interrupt Button (Visible whenever AI is speaking, thinking, or scanning) */}
                  {(activeSpeechState === 'speaking' || activeSpeechState === 'thinking' || isScanningRadar) && (
                    <button
                      type="button"
                      onClick={handleInterrupt}
                      className="px-2.5 py-0.5 rounded-full bg-red-500/25 hover:bg-red-500/40 text-red-200 border border-red-500/60 text-[8.5px] font-mono font-bold flex items-center gap-1 transition-all cursor-pointer shrink-0"
                      title="Stop DriveLogic voice immediately"
                    >
                      <Square size={8} fill="currentColor" />
                      <span>Interrupt</span>
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Quick Action Prompt Chips (Expanded mode only) */}
            {!isMini && (
              <div className="px-3 py-1.5 bg-zinc-950/90 flex items-center gap-1.5 overflow-x-auto custom-scrollbar shrink-0 border-t border-white/5">
                <button
                  type="button"
                  onClick={() => runProactiveHazardBriefing()}
                  disabled={isScanningRadar}
                  className="whitespace-nowrap px-2.5 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/50 text-[9px] font-medium text-rose-200 hover:text-white transition-all flex items-center gap-1 cursor-pointer shrink-0"
                >
                  <Siren size={10} className={cn("text-rose-400", isScanningRadar && "animate-spin")} />
                  <span>Scan 911 & Crime Radar</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleSendText("Diagnose vehicle health and search web for OBD fault codes & TSBs")}
                  className="whitespace-nowrap px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/40 text-[9px] font-medium text-emerald-300 hover:text-white transition-all flex items-center gap-1 cursor-pointer shrink-0"
                >
                  <Wrench size={10} className="text-emerald-400" />
                  <span>Diagnose & Web Search</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleSendText("Auto-detect ELM327 BLE module and sense vehicle OBD protocol")}
                  className="whitespace-nowrap px-2.5 py-1 rounded-lg bg-blue-500/15 hover:bg-blue-500/25 border border-blue-400/40 text-[9px] font-medium text-blue-300 hover:text-white transition-all flex items-center gap-1 cursor-pointer shrink-0"
                >
                  <Zap size={10} className="text-blue-400" />
                  <span>Connect ELM327 BLE</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleSendText("Optimize low-damage route in Binghamton, NY")}
                  className="whitespace-nowrap px-2.5 py-1 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-400/40 text-[9px] font-medium text-cyan-300 hover:text-white transition-all flex items-center gap-1 cursor-pointer shrink-0"
                >
                  <Compass size={10} className="text-cyan-400" />
                  <span>Binghamton Route</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleSendText("Start trip recording with accelerometer vibration damage plotting")}
                  className="whitespace-nowrap px-2.5 py-1 rounded-lg bg-white/5 hover:bg-emerald-500/20 hover:border-emerald-500/40 border border-white/10 text-[9px] font-medium text-white/70 hover:text-white transition-all flex items-center gap-1 cursor-pointer shrink-0"
                >
                  <Activity size={10} className="text-purple-400" />
                  <span>Log Vibration Damage</span>
                </button>
              </div>
            )}

            {/* Input Bar & Mic Toggle */}
            <div className="p-3 bg-zinc-950 border-t border-emerald-500/20 shrink-0">
              <div className="flex items-center gap-2">
                {/* Voice Toggle Button */}
                <button
                  type="button"
                  onClick={toggleMic}
                  className={cn(
                    "w-9 h-9 rounded-xl flex items-center justify-center transition-all cursor-pointer shrink-0",
                    isMicActive 
                      ? "bg-red-500 text-white shadow-[0_0_12px_rgba(239,68,68,0.5)] animate-pulse" 
                      : "bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-400"
                  )}
                  title={isMicActive ? "Stop microphone" : "Start continuous hands-free microphone streaming"}
                >
                  {isMicActive ? <MicOff size={16} /> : <Mic size={16} />}
                </button>

                {/* Text Input */}
                <div className="flex-1 relative">
                  <input
                    type="text"
                    value={textInput}
                    onChange={(e) => setTextInput(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && handleSendText(textInput)}
                    placeholder='Ask DriveLogic or say "Scan 911 and Crime Radar"...'
                    className="w-full bg-zinc-900/90 border border-white/10 rounded-xl py-2 px-3 text-xs text-white placeholder:text-white/30 focus:outline-none focus:border-emerald-400/60 transition-all font-sans"
                  />
                </div>

                {/* Send Button */}
                <button
                  type="button"
                  onClick={() => handleSendText(textInput)}
                  disabled={!textInput.trim()}
                  className={cn(
                    "w-9 h-9 rounded-xl flex items-center justify-center transition-all cursor-pointer shrink-0",
                    textInput.trim() 
                      ? "bg-gradient-to-r from-emerald-600 to-teal-600 text-white shadow-md hover:brightness-110" 
                      : "bg-white/5 text-white/30 border border-white/5 cursor-not-allowed"
                  )}
                  title="Send message to DriveLogic"
                >
                  {activeSpeechState === 'thinking' ? (
                    <Loader2 size={15} className="animate-spin text-emerald-400" />
                  ) : (
                    <Send size={14} />
                  )}
                </button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
});

export default LiveChatAssistant;
