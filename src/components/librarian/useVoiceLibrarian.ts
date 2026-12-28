import { useCallback, useEffect, useRef, useState } from 'react';
import { buildVoiceAgentSettings, readAloud, type VoiceModels } from './voiceConfig';
import type { LibrarianContext, LibrarianRecordSummary, VoiceCallState } from './types';

type VoiceTurn = {
  id: number;
  question?: string;
  answer?: string;
  cards?: LibrarianRecordSummary[];
};

const DEFAULT_MAX_CALL_SECONDS = 300; // 5-minute max call
const DEFAULT_IDLE_SECONDS = 60;
const TAB_HIDE_GRACE_MS = 15_000;
const MOBILE_ECHO_TAIL_SECONDS = 0.18;
const VOICE_VISIT_KEY = 'acuity.librarian.voice.connected.v1';

function needsPlaybackGuard() {
  // iPadOS can identify as a Mac, including when installed as a PWA.
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
    (navigator.maxTouchPoints > 1 && (navigator.platform === 'MacIntel' ||
      window.matchMedia?.('(pointer: coarse)').matches));
}

function hasConnectedBefore() {
  try {
    return window.localStorage.getItem(VOICE_VISIT_KEY) === '1';
  } catch {
    return false;
  }
}

function floatToPcm16(input: Float32Array): ArrayBuffer {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out.buffer;
}

function downsampleTo16k(buffer: Float32Array, inputRate: number): Float32Array {
  if (inputRate === 16000) return buffer;
  const ratio = inputRate / 16000;
  const newLen = Math.round(buffer.length / ratio);
  const result = new Float32Array(newLen);
  for (let i = 0; i < newLen; i++) {
    result[i] = buffer[Math.min(buffer.length - 1, Math.floor(i * ratio))];
  }
  return result;
}

function voiceRecord(record: LibrarianRecordSummary) {
  return {
    readAloud: readAloud(record),
    title: record.title,
    author: record.author,
    translator: record.translator,
    id: record.id,
    period: record.period,
    collection: record.collection,
    formats: record.formats,
    hasAudio: record.hasAudio,
  };
}

async function runVoiceTool(
  name: string,
  args: Record<string, unknown>,
  onCards: (records: LibrarianRecordSummary[]) => void,
  signal: AbortSignal,
): Promise<string> {
  try {
    if (name === 'search_library' || name === 'browse_era') {
      const era = name === 'browse_era';
      const qs = new URLSearchParams();
      if (typeof args.collection === 'string') qs.set('collection', args.collection);
      if (typeof args.period === 'string') qs.set('period', args.period);
      if (era) {
        if (typeof args.mode === 'string') qs.set('mode', args.mode);
      } else {
        if (typeof args.query === 'string') qs.set('q', args.query);
        if (typeof args.format === 'string') qs.set('format', args.format);
        if (args.has_audio === true) qs.set('has_audio', 'true');
      }
      qs.set('limit', String(Math.min(6, Math.max(1, Number(args.limit) || 4))));
      const res = await fetch(`/api/librarian/${era ? 'era' : 'search'}?${qs}`, { signal });
      if (!res.ok) throw new Error('Search unavailable');
      const data = await res.json();
      const records: LibrarianRecordSummary[] = Array.isArray(data.records) ? data.records : [];
      const titled = records.filter(r => r.title?.trim());
      if (titled.length) onCards(titled);
      return JSON.stringify({
        period: data.period,
        returned: titled.length,
        // Preserve the era endpoint's dating and attribution fields.
        records: titled.map(r => era
          ? { ...r, readAloud: readAloud(r) }
          : { ...voiceRecord(r), summary: r.shortDescription }),
      });
    }

    if (name === 'get_record_details') {
      const id = String(args.record_id || '').trim();
      const res = await fetch(`/api/librarian/record/${encodeURIComponent(id)}`, { signal });
      if (!res.ok) throw new Error('Record not found');
      const record = await res.json();
      if (!record.title?.trim()) throw new Error('Missing record title');
      onCards([record]);
      return JSON.stringify({
        ...voiceRecord(record),
        description: record.description,
        audioDuration: record.audioDuration,
      });
    }

    if (name === 'search_passages') {
      const qs = new URLSearchParams();
      if (typeof args.query === 'string') qs.set('q', args.query);
      if (typeof args.record_id === 'string') qs.set('record_id', args.record_id);
      qs.set('limit', '2');
      const res = await fetch(`/api/librarian/passages?${qs.toString()}`, { signal });
      if (!res.ok) throw new Error('Passage search unavailable');
      const data = await res.json();
      const passages: { title: string; author?: string }[] = data.passages ?? [];
      return JSON.stringify({
        ...data,
        passages: passages.filter(p => p.title?.trim()).map(p => ({ ...p, readAloud: readAloud(p) })),
      });
    }

    if (name === 'get_library_stats') {
      const res = await fetch('/api/librarian/stats', { signal });
      if (!res.ok) throw new Error('Stats unavailable');
      return JSON.stringify(await res.json());
    }

    return JSON.stringify({ ok: false, message: 'Unknown tool.' });
  } catch {
    return JSON.stringify({
      ok: false,
      message:
        'I am having trouble reaching the Library catalogue right now. Please let the visitor know gently and suggest switching to Chat or browsing directly.',
    });
  }
}

export function useVoiceLibrarian() {
  const [state, setState] = useState<VoiceCallState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [micPausedForPlayback, setMicPausedForPlayback] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [maxCallSeconds, setMaxCallSeconds] = useState(DEFAULT_MAX_CALL_SECONDS);
  const [transcript, setTranscript] = useState<VoiceTurn[]>([]);

  const connectedHere = useRef(false);
  const wsRef = useRef<WebSocket | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const callRef = useRef<AbortController | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const nextPlayTimeRef = useRef(0);
  const activeSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const mutedRef = useRef(false);
  const lastActivityRef = useRef(Date.now());
  const idleSecondsRef = useRef(DEFAULT_IDLE_SECONDS);
  const maxSecondsRef = useRef(DEFAULT_MAX_CALL_SECONDS);
  const timerRef = useRef<number | null>(null);
  const hideTimerRef = useRef<number | null>(null);

  const clearPlayback = useCallback(() => {
    for (const src of activeSourcesRef.current) {
      try { src.stop(); } catch { /* already stopped */ }
    }
    activeSourcesRef.current = [];
    if (audioCtxRef.current) {
      nextPlayTimeRef.current = audioCtxRef.current.currentTime;
    }
  }, []);

  const teardown = useCallback((nextState: VoiceCallState = 'ended') => {
    callRef.current?.abort();
    callRef.current = null;
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    clearPlayback();
    try { wsRef.current?.close(); } catch { /* ignore */ }
    wsRef.current = null;
    if (processorRef.current) processorRef.current.onaudioprocess = null;
    try { processorRef.current?.disconnect(); } catch { /* ignore */ }
    processorRef.current = null;
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) track.stop();
      mediaStreamRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    setMicPausedForPlayback(false);
    setState(nextState);
  }, [clearPlayback]);

  const stopCall = useCallback(() => {
    teardown('ended');
  }, [teardown]);

  const toggleMute = useCallback(() => {
    setMuted(prev => {
      const next = !prev;
      mutedRef.current = next;
      return next;
    });
  }, []);

  // Auto-disconnect when the browser tab stays hidden to prevent idle billing.
  useEffect(() => {
    const onVis = () => {
      if (!callRef.current) return;
      if (document.hidden) {
        hideTimerRef.current = window.setTimeout(() => teardown('ended'), TAB_HIDE_GRACE_MS);
      } else if (hideTimerRef.current !== null) {
        window.clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      teardown('idle');
    };
  }, [teardown]);

  const playPcm24k = useCallback((buffer: ArrayBuffer) => {
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    const pcm = new Int16Array(buffer);
    if (!pcm.length) return;
    const audioBuf = ctx.createBuffer(1, pcm.length, 24000);
    const channel = audioBuf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 0x8000;
    const src = ctx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(ctx.destination);
    const startAt = Math.max(ctx.currentTime + 0.02, nextPlayTimeRef.current);
    src.start(startAt);
    nextPlayTimeRef.current = startAt + audioBuf.duration;
    activeSourcesRef.current.push(src);
    src.onended = () => {
      activeSourcesRef.current = activeSourcesRef.current.filter(item => item !== src);
    };
  }, []);

  const startCall = useCallback(
    async (context: LibrarianContext, turnstileToken: string) => {
      if (callRef.current || !turnstileToken) return;
      setError(null);
      setTranscript([]);
      setElapsedSeconds(0);
      mutedRef.current = false;
      setMuted(false);
      setState('connecting');

      if (!navigator.mediaDevices?.getUserMedia) {
        setError('Microphone access is not supported in this browser. Please use Chat instead.');
        setState('error');
        return;
      }

      // Each attempt owns its resources. Late permission grants, tool responses and
      // socket events from a stopped call must never affect the next call.
      const call = new AbortController();
      callRef.current = call;
      const { signal } = call;
      const guardPlayback = needsPlaybackGuard();
      let holdingInput = false;
      const fail = (message: string) => {
        if (signal.aborted) return;
        setError(message);
        teardown('error');
      };
      const timeout = window.setTimeout(() => fail('Voice setup timed out. Please try again.'), 45000);
      signal.addEventListener('abort', () => window.clearTimeout(timeout), { once: true });

      let stream: MediaStream;
      let audio: AudioContext;
      let ws: WebSocket;
      let models: VoiceModels | undefined;
      try {
        // Resume inside the click gesture, before permission and network awaits.
        audio = new AudioContext();
        audioCtxRef.current = audio;
        await audio.resume();
        if (signal.aborted) return;
        nextPlayTimeRef.current = audio.currentTime;
      } catch {
        fail('Audio could not start in this browser. Please use Chat instead.');
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
        });
      } catch (err) {
        fail(err instanceof DOMException && err.name === 'NotAllowedError'
          ? 'Microphone access was denied. Allow access in your browser and try again.'
          : 'Could not open a microphone. Check the device and try again.');
        return;
      }
      if (signal.aborted) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      mediaStreamRef.current = stream;
      for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', () => fail('Microphone disconnected.'), { signal });
      }

      try {
        const res = await fetch('/api/librarian/voice-token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ turnstile: turnstileToken }),
          signal,
        });
        const data = await res.json().catch(() => ({}));
        if (signal.aborted) return;
        if (!res.ok || !data?.accessToken) {
          fail(data?.error || 'Voice librarian is not available right now.');
          return;
        }
        if (Number.isFinite(data.maxCallSeconds)) {
          maxSecondsRef.current = data.maxCallSeconds;
          setMaxCallSeconds(data.maxCallSeconds);
        }
        if (Number.isFinite(data.idleDisconnectSeconds)) {
          idleSecondsRef.current = data.idleDisconnectSeconds;
        }
        models = data.models;
        ws = new WebSocket('wss://agent.deepgram.com/v1/agent/converse', ['bearer', data.accessToken]);
      } catch {
        fail('Unable to start the voice session. Please check your connection and try again.');
        return;
      }
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;
      let ready = false;
      // Deepgram can send several ConversationText events for one spoken reply.
      // Keep a stable turn so later sentences and cards don't move the reader.
      let sequence = 0;
      let turn: VoiceTurn | undefined;
      let pendingCards = new Map<string, LibrarianRecordSummary>();
      const endTurn = () => {
        turn = undefined;
        pendingCards = new Map();
      };
      const appendText = (field: 'question' | 'answer', text: string) => {
        if (field === 'question' && turn?.answer) endTurn();
        turn ??= { id: ++sequence };
        const previous = turn[field];
        const next = {
          ...turn,
          [field]: previous ? previous + ' ' + text : text,
          cards: field === 'answer' ? Array.from(pendingCards.values()).slice(0, 6) : undefined,
        };
        turn = next;
        setTranscript(prev => prev[prev.length - 1]?.id === next.id
          ? [...prev.slice(0, -1), next]
          : [...prev, next]);
      };
      ws.onopen = () => {
        if (signal.aborted) return;
        const returning = connectedHere.current || hasConnectedBefore();
        ws.send(JSON.stringify(buildVoiceAgentSettings(context, returning, models)));
      };

      const beginAudio = () => {
        window.clearTimeout(timeout);
        lastActivityRef.current = Date.now();
        const source = audio.createMediaStreamSource(stream);
        const processor = audio.createScriptProcessor(guardPlayback ? 2048 : 4096, 1, 1);
        processorRef.current = processor;
        processor.onaudioprocess = evt => {
          if (signal.aborted || ws.readyState !== WebSocket.OPEN) return;
          if (holdingInput) {
            // AgentAudioDone ends the network stream, not local playback. Use
            // the audio clock so queued chunks and cancelled playback both count.
            const latency = (audio.baseLatency || 0) + (audio.outputLatency || 0);
            const resumeAt = nextPlayTimeRef.current + latency + MOBILE_ECHO_TAIL_SECONDS;
            if (audio.currentTime - evt.inputBuffer.duration < resumeAt) return;
            holdingInput = false;
            setMicPausedForPlayback(false);
          }
          if (mutedRef.current) return;
          const down = downsampleTo16k(evt.inputBuffer.getChannelData(0), audio.sampleRate);
          ws.send(floatToPcm16(down));
        };
        source.connect(processor);
        processor.connect(audio.destination);

        const startedAt = Date.now();
        timerRef.current = window.setInterval(() => {
          if (signal.aborted) return;
          const elapsed = Math.floor((Date.now() - startedAt) / 1000);
          setElapsedSeconds(elapsed);
          if ((mutedRef.current || holdingInput) && elapsed > 0 && elapsed % 5 === 0 && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'KeepAlive' }));
          }
          const idleSec = (Date.now() - lastActivityRef.current) / 1000;
          if (elapsed >= maxSecondsRef.current || idleSec >= idleSecondsRef.current) {
            teardown('ended');
          }
        }, 1000);
      };

      ws.onmessage = async evt => {
        if (signal.aborted) return;
        if (evt.data instanceof ArrayBuffer) {
          lastActivityRef.current = Date.now();
          playPcm24k(evt.data);
          if (guardPlayback && evt.data.byteLength && !holdingInput) {
            holdingInput = true;
            setMicPausedForPlayback(true);
          }
          return;
        }
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(String(evt.data)); } catch { return; }
        const type = typeof msg.type === 'string' ? msg.type : '';

        if (type === 'Error') {
          fail(typeof msg.description === 'string' ? msg.description : 'Voice connection encountered an error.');
          return;
        }
        // Welcome acknowledges the socket only. Never transmit audio until
        // Deepgram confirms the settings and client-side library functions.
        if (!ready && type !== 'SettingsApplied') return;
        if (type === 'SettingsApplied' && !ready) {
          try {
            beginAudio();
            ready = true;
            // Permission prompts and failed handshakes do not count as visits.
            connectedHere.current = true;
            try {
              window.localStorage.setItem(VOICE_VISIT_KEY, '1');
            } catch {
              // Storage can be blocked. Calls in this widget still use the shorter greeting.
            }
          } catch {
            fail('Could not start microphone streaming. Please try again.');
            return;
          }
          setState('listening');
        } else if (type === 'UserStartedSpeaking') {
          lastActivityRef.current = Date.now();
          clearPlayback();
          endTurn();
          setState('listening');
        } else if (type === 'AgentThinking') {
          lastActivityRef.current = Date.now();
          setState('thinking');
        } else if (type === 'AgentStartedSpeaking') {
          lastActivityRef.current = Date.now();
          setState('speaking');
        } else if (type === 'AgentAudioDone') {
          endTurn();
          setState('listening');
        } else if (type === 'ConversationText') {
          lastActivityRef.current = Date.now();
          const text = typeof msg.content === 'string' ? msg.content.trim() : '';
          if (text) appendText(msg.role === 'user' ? 'question' : 'answer', text);
        } else if (type === 'FunctionCallRequest') {
          lastActivityRef.current = Date.now();
          // An interruption replaces the map while a search can still be in flight.
          const requestCards = pendingCards;
          const fns = Array.isArray(msg.functions) ? msg.functions : [];
          for (const rawFn of fns) {
            const fn = rawFn as Record<string, unknown>;
            if (signal.aborted || ws.readyState !== WebSocket.OPEN) return;
            if (fn.client_side === false) continue;
            const fnId = String(fn.id || '');
            const fnName = String(fn.name || '');
            let parsedArgs: Record<string, unknown> = {};
            try {
              parsedArgs = typeof fn.arguments === 'string' ? JSON.parse(fn.arguments) : (fn.arguments as Record<string, unknown>) || {};
            } catch {
              parsedArgs = {};
            }
            if (fnName === 'end_call') {
              ws.send(JSON.stringify({ type: 'FunctionCallResponse', id: fnId, name: fnName, content: '{"ended":true}' }));
              window.setTimeout(() => { if (!signal.aborted) teardown('ended'); }, 1200);
              continue;
            }
            const content = await runVoiceTool(fnName, parsedArgs, cards => {
              if (!signal.aborted) for (const card of cards) requestCards.set(card.id, card);
            }, signal);
            if (!signal.aborted && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'FunctionCallResponse', id: fnId, name: fnName, content }));
            }
          }
        }
      };

      ws.onerror = () => fail('Could not connect to the voice service. Please try again.');
      ws.onclose = event => {
        if (signal.aborted) return;
        if (!ready || event.code !== 1000) {
          fail(`The voice service disconnected (code ${event.code}). Please try again.`);
        } else {
          teardown('ended');
        }
      };
    },
    [clearPlayback, playPcm24k, teardown],
  );

  return {
    state: micPausedForPlayback ? 'speaking' : state,
    micPausedForPlayback,
    error,
    muted,
    elapsedSeconds,
    maxCallSeconds,
    transcript,
    startCall,
    stopCall,
    toggleMute,
  };
}
