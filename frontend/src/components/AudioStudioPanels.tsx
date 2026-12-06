import { useEffect, useRef, useState } from 'react';
import {
  Download,
  Mic,
  Music,
  Plus,
  RotateCcw,
  Sliders,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Users,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { formatBytes, formatTime } from '../api';
import {
  type AudioSeparationResult,
  convertRecordedBlobToWav,
  mixSeparatedStems,
  separateAudioSources,
} from '../audioSeparator';
import type { AudioTrackItem, EditorClip } from '../videoEditor';
import { downloadBlob } from '../videoFrames';

function uid(): string {
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

// ============================================================================
// 1. VOICEOVER RECORDER CARD (Record synchronized voice takes while video plays)
// ============================================================================

interface VoiceoverTake {
  id: string;
  name: string;
  url: string;
  blob: Blob;
  filename: string;
  startAtSec: number;
  durationSec: number;
  integratedTrackId?: string;
}

interface VoiceoverRecorderCardProps {
  activeClip: EditorClip | null;
  videoElementRef?: React.RefObject<HTMLMediaElement | null>;
  onAddTrackToVideo: (track: AudioTrackItem) => void;
  onUpdateTrackStart?: (trackId: string, startAtSec: number) => void;
  onToast: (msg: string) => void;
}

export function VoiceoverRecorderCard({
  activeClip,
  videoElementRef,
  onAddTrackToVideo,
  onUpdateTrackStart,
  onToast,
}: VoiceoverRecorderCardProps) {
  const [takes, setTakes] = useState<VoiceoverTake[]>([]);
  const [isRecording, setIsRecording] = useState(false);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [useCountdown, setUseCountdown] = useState(true);
  const [syncWithVideo, setSyncWithVideo] = useState(true);
  const [videoMonitorVolume, setVideoMonitorVolume] = useState(0.35);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [micLevel, setMicLevel] = useState(0);
  const [replaceOriginalOnInsert, setReplaceOriginalOnInsert] = useState(false);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recordStartTimeRef = useRef<number>(0);
  const recordVideoStartSecRef = useRef<number>(0);
  const prevVideoVolumeRef = useRef<{ volume: number; muted: boolean } | null>(null);
  const timerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const analyserCtxRef = useRef<AudioContext | null>(null);
  const ownedUrlsRef = useRef<Set<string>>(new Set());
  const takeCounterRef = useRef(1);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      try {
        if (mediaRecorderRef.current?.state === 'recording') {
          mediaRecorderRef.current.stop();
        }
      } catch {
        // ignore
      }
      streamRef.current?.getTracks().forEach((t) => t.stop());
      analyserCtxRef.current?.close().catch(() => {});
      for (const u of ownedUrlsRef.current) {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // ignore
        }
      }
    };
  }, []);

  const restoreVideoVolume = () => {
    const v = videoElementRef?.current;
    if (v && prevVideoVolumeRef.current) {
      v.volume = prevVideoVolumeRef.current.volume;
      v.muted = prevVideoVolumeRef.current.muted;
      prevVideoVolumeRef.current = null;
    }
  };

  const cleanupRecordingHandles = () => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    analyserCtxRef.current?.close().catch(() => {});
    analyserCtxRef.current = null;
    setMicLevel(0);
    setIsRecording(false);
    restoreVideoVolume();
  };

  const beginActualRecording = async () => {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      onToast('Tu navegador no permite acceso al micrófono en este contexto.');
      return;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      onToast(
        err instanceof Error
          ? `No se pudo abrir el micrófono: ${err.message}`
          : 'Permiso de micrófono denegado.'
      );
      return;
    }

    streamRef.current = stream;
    chunksRef.current = [];

    // Live mic VU meter
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        analyserCtxRef.current = ctx;
        const src = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        src.connect(analyser);
        const data = new Uint8Array(analyser.frequencyBinCount);
        const tick = () => {
          analyser.getByteTimeDomainData(data);
          let maxDev = 0;
          for (let i = 0; i < data.length; i++) {
            const dev = Math.abs(data[i] - 128) / 128;
            if (dev > maxDev) maxDev = dev;
          }
          setMicLevel(Math.min(1, maxDev * 2.2));
          rafRef.current = requestAnimationFrame(tick);
        };
        rafRef.current = requestAnimationFrame(tick);
      }
    } catch {
      // optional meter
    }

    const mimeCandidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
    let mimeType = '';
    for (const c of mimeCandidates) {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(c)) {
        mimeType = c;
        break;
      }
    }

    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    mediaRecorderRef.current = recorder;

    const videoEl = videoElementRef?.current;
    const startAtSec =
      activeClip && syncWithVideo && videoEl
        ? Math.max(0, Math.round((videoEl.currentTime || 0) * 10) / 10)
        : 0;
    recordVideoStartSecRef.current = startAtSec;

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        chunksRef.current.push(ev.data);
      }
    };

    recorder.onstop = async () => {
      const rawBlob = new Blob(chunksRef.current, { type: mimeType || 'audio/webm' });
      const fallbackDur = Math.max(0.2, (performance.now() - recordStartTimeRef.current) / 1000);
      cleanupRecordingHandles();

      if (rawBlob.size < 100) {
        onToast('Grabación demasiado corta, descartada.');
        return;
      }

      const converted = await convertRecordedBlobToWav(rawBlob);
      const url = URL.createObjectURL(converted.blob);
      ownedUrlsRef.current.add(url);
      const num = takeCounterRef.current++;
      const durationSec =
        converted.durationSec > 0 ? Math.round(converted.durationSec * 10) / 10 : Math.round(fallbackDur * 10) / 10;

      const newTake: VoiceoverTake = {
        id: uid(),
        name: `Voz en off #${num}`,
        url,
        blob: converted.blob,
        filename: `voiceover_toma_${num}.${converted.ext}`,
        startAtSec: recordVideoStartSecRef.current,
        durationSec,
      };
      setTakes((prev) => [newTake, ...prev]);
      onToast(
        `Toma "${newTake.name}" grabada (${formatTime(durationSec)}) en ${formatTime(newTake.startAtSec)}.`
      );
    };

    // Start video playback synchronized with recording if requested
    if (activeClip && syncWithVideo && videoEl) {
      prevVideoVolumeRef.current = { volume: videoEl.volume, muted: videoEl.muted };
      if (videoMonitorVolume <= 0.01) {
        videoEl.muted = true;
      } else {
        videoEl.muted = false;
        videoEl.volume = Math.min(1, videoMonitorVolume);
      }
      try {
        await videoEl.play();
      } catch {
        // user can still record even if autoplay is paused
      }
    }

    recordStartTimeRef.current = performance.now();
    setElapsedSec(0);
    setIsRecording(true);
    recorder.start(250);

    timerRef.current = window.setInterval(() => {
      setElapsedSec((performance.now() - recordStartTimeRef.current) / 1000);
    }, 100);
  };

  const handleStartRecording = () => {
    if (isRecording || countdown !== null) return;
    if (!useCountdown) {
      void beginActualRecording();
      return;
    }
    setCountdown(3);
    let step = 3;
    const id = window.setInterval(() => {
      step -= 1;
      if (step <= 0) {
        window.clearInterval(id);
        setCountdown(null);
        void beginActualRecording();
      } else {
        setCountdown(step);
      }
    }, 800);
  };

  const handleStopRecording = () => {
    const videoEl = videoElementRef?.current;
    if (activeClip && syncWithVideo && videoEl && !videoEl.paused) {
      videoEl.pause();
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
      mediaRecorderRef.current.stop();
    } else {
      cleanupRecordingHandles();
    }
  };

  const handleIntegrateTake = (take: VoiceoverTake) => {
    const trackId = uid();
    onAddTrackToVideo({
      id: trackId,
      name: take.name,
      url: take.url,
      durationSec: take.durationSec,
      startAtSec: take.startAtSec,
      trimStartSec: 0,
      trimEndSec: take.durationSec,
      volume: 1,
      replaceOriginal: replaceOriginalOnInsert,
    });
    setTakes((prev) =>
      prev.map((t) => (t.id === take.id ? { ...t, integratedTrackId: trackId } : t))
    );
    onToast(
      `"${take.name}" integrado en el vídeo en el segundo ${formatTime(take.startAtSec)}. Puedes moverlo o ajustar su volumen abajo.`
    );
  };

  const handleChangeTakeStart = (take: VoiceoverTake, nextSec: number) => {
    const clamped = Math.max(0, Math.round(nextSec * 10) / 10);
    setTakes((prev) =>
      prev.map((t) => (t.id === take.id ? { ...t, startAtSec: clamped } : t))
    );
    if (take.integratedTrackId && onUpdateTrackStart) {
      onUpdateTrackStart(take.integratedTrackId, clamped);
    }
  };

  const handleDeleteTake = (take: VoiceoverTake) => {
    setTakes((prev) => prev.filter((t) => t.id !== take.id));
  };

  return (
    <div className="editor-subcard">
      <div className="editor-subcard-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Mic size={17} style={{ color: 'var(--accent)' }} />
          <div>
            <h3 style={{ margin: 0, fontSize: '0.96rem', fontWeight: 700 }}>
              Grabar voz en off (Voiceover sincronizado)
            </h3>
            <div style={{ fontSize: '0.78rem', color: 'var(--ink-secondary)' }}>
              Graba tu voz mientras suena el vídeo. Cada toma se guarda por separado para
              descargarla aparte, moverla de segundo o integrarla en el vídeo (puedes grabar varias
              partes seguidas).
            </div>
          </div>
        </div>
        {takes.length > 0 && (
          <span className="badge badge-success">
            {takes.length} toma{takes.length === 1 ? '' : 's'}
          </span>
        )}
      </div>

      {/* Recorder Controls */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 10,
          padding: '10px 12px',
          borderRadius: 'var(--radius-sm)',
          background: isRecording ? 'hsla(4, 75%, 52%, 0.08)' : 'var(--bg-muted)',
          border: isRecording ? '1px solid var(--danger)' : '1px solid var(--border-subtle)',
        }}
      >
        {!isRecording ? (
          <button
            id="btn-start-voiceover"
            type="button"
            className="btn btn-primary btn-sm"
            disabled={countdown !== null}
            onClick={handleStartRecording}
          >
            <Mic size={14} />
            {countdown !== null
              ? `Preparado... ${countdown}`
              : activeClip && syncWithVideo
              ? `Grabar con vídeo (desde ${formatTime(videoElementRef?.current?.currentTime || 0)})`
              : 'Grabar voz'}
          </button>
        ) : (
          <button
            id="btn-stop-voiceover"
            type="button"
            className="btn btn-danger btn-sm"
            onClick={handleStopRecording}
          >
            <Square size={14} /> Detener ({formatTime(elapsedSec)})
          </button>
        )}

        {/* Live VU Meter when recording */}
        {isRecording && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 140 }}>
            <span style={{ fontSize: '0.76rem', fontWeight: 700, color: 'var(--danger)' }}>
              ● REC
            </span>
            <div
              style={{
                flex: 1,
                height: 8,
                borderRadius: 99,
                background: 'rgba(0,0,0,0.14)',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  width: `${Math.max(6, Math.round(micLevel * 100))}%`,
                  height: '100%',
                  background: micLevel > 0.8 ? 'var(--danger)' : 'var(--success)',
                  transition: 'width 60ms linear',
                }}
              />
            </div>
          </div>
        )}

        <label
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            fontSize: '0.78rem',
            cursor: 'pointer',
          }}
        >
          <input
            type="checkbox"
            checked={useCountdown}
            disabled={isRecording}
            onChange={(e) => setUseCountdown(e.target.checked)}
          />
          Cuenta atrás 3s
        </label>

        {activeClip && (
          <>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontSize: '0.78rem',
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={syncWithVideo}
                disabled={isRecording}
                onChange={(e) => setSyncWithVideo(e.target.checked)}
              />
              Reproducir vídeo al grabar
            </label>

            {syncWithVideo && (
              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: '0.76rem',
                  color: 'var(--ink-secondary)',
                }}
                title="Usa auriculares si subes el volumen del vídeo para que no se cuele por el micrófono"
              >
                Vol. vídeo al grabar:
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={videoMonitorVolume}
                  disabled={isRecording}
                  onChange={(e) => setVideoMonitorVolume(Number(e.target.value))}
                  style={{ width: 76 }}
                />
                <span className="mono">{Math.round(videoMonitorVolume * 100)}%</span>
              </label>
            )}
          </>
        )}
      </div>

      {/* Recorded Takes List */}
      {takes.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 8,
            }}
          >
            <span style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--ink-secondary)' }}>
              Tomas grabadas por separado ({takes.length}):
            </span>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontSize: '0.76rem',
                color: 'var(--ink-secondary)',
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={replaceOriginalOnInsert}
                onChange={(e) => setReplaceOriginalOnInsert(e.target.checked)}
              />
              Al integrar, silenciar audio original del vídeo en ese tramo
            </label>
          </div>

          {takes.map((t) => (
            <div key={t.id} className="audio-track-card" style={{ gap: 8 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <Mic size={14} style={{ color: 'var(--accent)' }} />
                  <input
                    type="text"
                    className="input"
                    style={{ width: 150, padding: '3px 7px', fontSize: '0.82rem', fontWeight: 600 }}
                    value={t.name}
                    onChange={(e) =>
                      setTakes((prev) =>
                        prev.map((x) => (x.id === t.id ? { ...x, name: e.target.value } : x))
                      )
                    }
                  />
                  <span className="mono" style={{ fontSize: '0.75rem', color: 'var(--ink-muted)' }}>
                    Duración: {formatTime(t.durationSec)} · {formatBytes(t.blob.size)}
                  </span>
                  {t.integratedTrackId && (
                    <span className="badge badge-success">✓ Integrada en vídeo</span>
                  )}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <label style={{ fontSize: '0.76rem', color: 'var(--ink-secondary)' }}>
                    Posición (s):{' '}
                    <input
                      type="number"
                      className="input"
                      style={{ width: 70, padding: '3px 6px', fontSize: '0.78rem', display: 'inline' }}
                      min={0}
                      max={activeClip ? Math.max(0, activeClip.durationSec) : 3600}
                      step={0.1}
                      value={t.startAtSec}
                      onChange={(e) => handleChangeTakeStart(t, Number(e.target.value))}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ color: 'var(--danger)', padding: '3px 6px' }}
                    onClick={() => handleDeleteTake(t)}
                    title="Eliminar toma"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 8,
                }}
              >
                <audio src={t.url} controls style={{ flex: 1, minWidth: 210 }} />
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => downloadBlob(t.blob, t.filename)}
                  >
                    <Download size={14} /> Descargar aparte
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => handleIntegrateTake(t)}
                    title="Añade esta toma al mezclador del vídeo en la posición indicada"
                  >
                    <Plus size={14} />{' '}
                    {t.integratedTrackId ? 'Añadir otra copia al vídeo' : 'Integrar en vídeo'}
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ============================================================================
// 2. AUDIO SOURCE SEPARATOR CARD (Multi-voice diarization + Instruments + Noise)
// ============================================================================

interface AudioSeparatorCardProps {
  activeClip: EditorClip | null;
  videoElementRef?: React.RefObject<HTMLMediaElement | null>;
  onApplyMixToVideo: (mix: {
    url: string;
    filename: string;
    durationSec: number;
  }) => void;
  onToast: (msg: string) => void;
}

export function AudioSeparatorCard({
  activeClip,
  videoElementRef,
  onApplyMixToVideo,
  onToast,
}: AudioSeparatorCardProps) {
  const [separating, setSeparating] = useState(false);
  const [progress, setProgress] = useState(0);
  const [stepLabel, setStepLabel] = useState('');
  const [sourceFilename, setSourceFilename] = useState('');
  const [result, setResult] = useState<AudioSeparationResult | null>(null);
  const [volumes, setVolumes] = useState<Record<string, number>>({});
  const [mutedIds, setMutedIds] = useState<Record<string, boolean>>({});
  const [soloId, setSoloId] = useState<string | null>(null);
  const [customMix, setCustomMix] = useState<{
    blob: Blob;
    url: string;
    filename: string;
    durationSec: number;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const ownedUrlsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    return () => {
      for (const u of ownedUrlsRef.current) {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // ignore
        }
      }
    };
  }, []);

  const runSeparation = async (url: string, filename: string) => {
    if (separating) return;
    setSeparating(true);
    setProgress(0.05);
    setStepLabel('Iniciando análisis acústico...');
    setSourceFilename(filename);
    setCustomMix(null);
    setSoloId(null);

    try {
      const res = await separateAudioSources(url, filename, (frac, step) => {
        setProgress(frac);
        setStepLabel(step);
      });
      res.stems.forEach((s) => ownedUrlsRef.current.add(s.url));
      setResult(res);

      const initVols: Record<string, number> = {};
      const initMuted: Record<string, boolean> = {};
      for (const s of res.stems) {
        initVols[s.id] = 1;
        initMuted[s.id] = false;
      }
      setVolumes(initVols);
      setMutedIds(initMuted);

      const voiceMsg =
        res.numVoicesDetected > 0
          ? `${res.numVoicesDetected} voz${res.numVoicesDetected === 1 ? '' : 'ces'} detectada${res.numVoicesDetected === 1 ? '' : 's'}`
          : 'Sin turnos de voz claros';
      onToast(`Separación lista: ${voiceMsg} + Instrumentos/Música + Ruido de fondo.`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Error al separar los sonidos.');
    } finally {
      setSeparating(false);
    }
  };

  const getEffectiveGains = (): Record<string, number> => {
    if (!result) return {};
    const gains: Record<string, number> = {};
    for (const stem of result.stems) {
      if (soloId) {
        gains[stem.id] = stem.id === soloId ? volumes[stem.id] ?? 1 : 0;
      } else if (mutedIds[stem.id]) {
        gains[stem.id] = 0;
      } else {
        gains[stem.id] = volumes[stem.id] ?? 1;
      }
    }
    return gains;
  };

  const handleBuildCustomMix = (applyToVideo: boolean) => {
    if (!result) return;
    try {
      const gains = getEffectiveGains();
      const mix = mixSeparatedStems(result.stems, gains, sourceFilename || 'audio');
      ownedUrlsRef.current.add(mix.url);
      setCustomMix(mix);
      if (applyToVideo) {
        onApplyMixToVideo({
          url: mix.url,
          filename: mix.filename,
          durationSec: mix.durationSec,
        });
        onToast('Mezcla personalizada aplicada al vídeo (audio original silenciado).');
      } else {
        onToast('Mezcla personalizada lista para escuchar o descargar.');
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'No se pudo generar la mezcla');
    }
  };

  const applyPreset = (preset: 'denoise' | 'voices_only' | 'karaoke' | 'reset') => {
    if (!result) return;
    setSoloId(null);
    const nextMuted: Record<string, boolean> = {};
    const nextVols: Record<string, number> = {};
    for (const s of result.stems) {
      nextVols[s.id] = 1;
      if (preset === 'denoise') {
        nextMuted[s.id] = s.kind === 'noise';
      } else if (preset === 'voices_only') {
        nextMuted[s.id] = s.kind !== 'voice';
      } else if (preset === 'karaoke') {
        nextMuted[s.id] = s.kind === 'voice' || s.kind === 'noise';
      } else {
        nextMuted[s.id] = false;
      }
    }
    setVolumes(nextVols);
    setMutedIds(nextMuted);
    setCustomMix(null);
  };

  return (
    <div className="editor-subcard">
      <div className="editor-subcard-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Sliders size={17} style={{ color: 'var(--accent)' }} />
          <div>
            <h3 style={{ margin: 0, fontSize: '0.96rem', fontWeight: 700 }}>
              Separador de sonidos y voces por IA (Voces 1 a 1, Instrumentos y Ruido)
            </h3>
            <div style={{ fontSize: '0.78rem', color: 'var(--ink-secondary)' }}>
              Detecta cuántas voces hablan en el vídeo y separa cada voz individualmente,
              instrumentos/música y ruido de fondo para silenciarlos uno a uno o descargarlos.
            </div>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {activeClip && (
            <button
              id="btn-separate-video-audio"
              type="button"
              className="btn btn-primary btn-sm"
              disabled={separating}
              onClick={() => void runSeparation(activeClip.url, activeClip.filename)}
            >
              <Sparkles size={14} />
              {separating ? 'Separando...' : 'Separar sonidos del vídeo'}
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm"
            disabled={separating}
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={14} /> Subir audio/vídeo
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="audio/*,video/*"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) {
                const u = URL.createObjectURL(f);
                ownedUrlsRef.current.add(u);
                void runSeparation(u, f.name);
              }
              e.target.value = '';
            }}
          />
        </div>
      </div>

      {/* Progress bar */}
      {separating && (
        <div
          style={{
            padding: '10px 12px',
            borderRadius: 'var(--radius-sm)',
            background: 'var(--bg-darkroom)',
            color: 'var(--ink-inverse)',
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: '0.8rem',
              marginBottom: 6,
            }}
          >
            <span>{stepLabel}</span>
            <span className="mono">{Math.round(progress * 100)}%</span>
          </div>
          <div className="progress-track" style={{ maxWidth: '100%' }}>
            <div
              className="progress-fill"
              style={{ width: `${Math.max(5, Math.round(progress * 100))}%` }}
            />
          </div>
        </div>
      )}

      {/* Separation Results */}
      {result && !separating && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {/* Summary Badges & Quick Presets */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span className="badge badge-success">
                <Users size={12} />{' '}
                {result.numVoicesDetected > 0
                  ? `${result.numVoicesDetected} voz${result.numVoicesDetected === 1 ? '' : 'ces'} detectada${result.numVoicesDetected === 1 ? '' : 's'}`
                  : '0 voces diferenciadas'}
              </span>
              <span className="badge">
                <Music size={12} /> Instrumentos + Ruido
              </span>
              <span className="mono" style={{ fontSize: '0.75rem', color: 'var(--ink-muted)' }}>
                {formatTime(result.durationSec)}
              </span>
            </div>

            <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => applyPreset('denoise')}
                title="Silencia el ruido de fondo manteniendo voces y música"
              >
                Quitar ruido
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => applyPreset('voices_only')}
                title="Deja solo las voces (modo podcast)"
              >
                Solo voces
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => applyPreset('karaoke')}
                title="Silencia todas las voces y deja solo instrumentos/música"
              >
                Solo música
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => applyPreset('reset')}
                title="Restaurar todas las pistas al 100%"
              >
                <RotateCcw size={13} /> Todo 100%
              </button>
            </div>
          </div>

          {/* Visual Multi-Speaker Timeline */}
          {result.timelineSegments.length > 0 && result.durationSec > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ fontSize: '0.75rem', color: 'var(--ink-secondary)', fontWeight: 600 }}>
                Línea de tiempo de voces (haz clic en un bloque para saltar en el vídeo):
              </div>
              <div
                style={{
                  position: 'relative',
                  height: 24,
                  borderRadius: 6,
                  background: 'var(--bg-muted)',
                  border: '1px solid var(--border-subtle)',
                  overflow: 'hidden',
                }}
              >
                {result.timelineSegments.map((seg, idx) => {
                  const leftPct = (seg.startSec / result.durationSec) * 100;
                  const widthPct = Math.max(
                    0.8,
                    ((seg.endSec - seg.startSec) / result.durationSec) * 100
                  );
                  const stem = result.stems.find((s) => s.speakerIndex === seg.speakerIndex);
                  const isMuted =
                    (soloId && stem && soloId !== stem.id) || (stem && mutedIds[stem.id]);
                  return (
                    <button
                      key={`${seg.speakerIndex}_${idx}`}
                      type="button"
                      title={`${stem?.label || `Voz ${seg.speakerIndex + 1}`}: ${formatTime(seg.startSec)} – ${formatTime(seg.endSec)}`}
                      onClick={() => {
                        if (videoElementRef?.current) {
                          videoElementRef.current.currentTime = seg.startSec;
                        }
                      }}
                      style={{
                        position: 'absolute',
                        left: `${leftPct}%`,
                        width: `${widthPct}%`,
                        top: 2,
                        bottom: 2,
                        border: 'none',
                        borderRadius: 4,
                        background: stem?.color || '#3b82f6',
                        opacity: isMuted ? 0.2 : 0.88,
                        cursor: 'pointer',
                        padding: 0,
                      }}
                    />
                  );
                })}
              </div>
            </div>
          )}

          {/* Individual Stem Cards */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {result.stems.map((stem) => {
              const isMuted = Boolean(mutedIds[stem.id]) || (soloId !== null && soloId !== stem.id);
              const isSolo = soloId === stem.id;
              const vol = volumes[stem.id] ?? 1;

              return (
                <div
                  key={stem.id}
                  className="audio-track-card"
                  style={{
                    gap: 8,
                    opacity: isMuted ? 0.62 : 1,
                    borderLeft: `4px solid ${stem.color}`,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: 8,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span
                        style={{
                          width: 10,
                          height: 10,
                          borderRadius: '50%',
                          background: stem.color,
                          flexShrink: 0,
                        }}
                      />
                      <div>
                        <strong style={{ fontSize: '0.86rem' }}>{stem.label}</strong>
                        <div style={{ fontSize: '0.74rem', color: 'var(--ink-muted)' }}>
                          {stem.subtitle}
                        </div>
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className={`btn btn-sm ${mutedIds[stem.id] ? 'btn-danger' : ''}`}
                        onClick={() => {
                          setMutedIds((prev) => ({ ...prev, [stem.id]: !prev[stem.id] }));
                          setCustomMix(null);
                        }}
                        title={mutedIds[stem.id] ? 'Reactivar esta pista' : 'Silenciar esta pista'}
                      >
                        {mutedIds[stem.id] ? <VolumeX size={13} /> : <Volume2 size={13} />}
                        {mutedIds[stem.id] ? 'Silenciada' : 'Silenciar'}
                      </button>

                      <button
                        type="button"
                        className={`btn btn-sm ${isSolo ? 'btn-primary' : ''}`}
                        onClick={() => {
                          setSoloId((prev) => (prev === stem.id ? null : stem.id));
                          setCustomMix(null);
                        }}
                        title="Escuchar únicamente esta pista en la mezcla"
                      >
                        Solo
                      </button>

                      <input
                        type="range"
                        min={0}
                        max={1.5}
                        step={0.05}
                        value={vol}
                        onChange={(e) => {
                          setVolumes((prev) => ({ ...prev, [stem.id]: Number(e.target.value) }));
                          setCustomMix(null);
                        }}
                        style={{ width: 88 }}
                        title="Volumen de esta pista en la mezcla"
                      />
                      <span className="mono" style={{ fontSize: '0.74rem', minWidth: 36 }}>
                        {isMuted ? '0%' : `${Math.round(vol * 100)}%`}
                      </span>
                    </div>
                  </div>

                  {/* Mini waveform */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 2,
                      height: 22,
                    }}
                  >
                    {stem.peaks.map((p, i) => (
                      <div
                        key={i}
                        style={{
                          flex: 1,
                          height: `${Math.max(10, Math.round(p * 100))}%`,
                          borderRadius: 2,
                          background: stem.color,
                          opacity: isMuted ? 0.25 : 0.72,
                        }}
                      />
                    ))}
                  </div>

                  {/* Individual playback + Download */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: 8,
                    }}
                  >
                    <audio src={stem.url} controls style={{ flex: 1, minWidth: 200, height: 32 }} />
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => downloadBlob(stem.blob, stem.filename)}
                    >
                      <Download size={13} /> Descargar WAV
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Apply / Preview Custom Mix */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 8,
              paddingTop: 6,
              borderTop: '1px solid var(--border-subtle)',
            }}
          >
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => handleBuildCustomMix(false)}
              >
                <Sparkles size={14} /> Preescuchar mezcla personalizada
              </button>
              {activeClip && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => handleBuildCustomMix(true)}
                  title="Sustituye el audio del vídeo por esta mezcla personalizada (con las voces/ruidos que hayas silenciado)"
                >
                  <Plus size={14} /> Aplicar mezcla al vídeo
                </button>
              )}
            </div>
          </div>

          {customMix && (
            <div
              className="audio-track-card"
              style={{ borderColor: 'var(--success)', gap: 8 }}
            >
              <div style={{ fontSize: '0.82rem', fontWeight: 700, color: 'var(--success)' }}>
                ✓ Mezcla personalizada lista ({formatBytes(customMix.blob.size)})
              </div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 8,
                }}
              >
                <audio src={customMix.url} controls style={{ flex: 1, minWidth: 210 }} />
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => downloadBlob(customMix.blob, customMix.filename)}
                >
                  <Download size={14} /> Descargar mezcla WAV
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
