import { useEffect, useRef, useState } from 'react';
import {
  Clipboard,
  Download,
  Film,
  GripVertical,
  Layers,
  Link2,
  Music,
  Play,
  Plus,
  Scissors,
  Sparkles,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { api, assetUrl, formatBytes, formatTime, getEngineMode } from '../api';
import type { ExtractedUrlAudio, MediaItem } from '../types';
import {
  type AudioMixConfig,
  type AudioTrackItem,
  type EditorClip,
  type ExtractedAudioResult,
  type MutedRange,
  type TransitionType,
  extractAudioFromVideoUrl,
  probeAudioMeta,
  probeVideoMeta,
  renderEditedVideo,
} from '../videoEditor';
import {
  type FilmstripThumb,
  downloadBlob,
  extractVideoFilmstrip,
} from '../videoFrames';
import { AudioSeparatorCard, VoiceoverRecorderCard } from './AudioStudioPanels';

export type VideoEditorMode = 'edit' | 'split_audio' | 'merge';

interface Props {
  mode?: VideoEditorMode;
  activeClip: EditorClip | null;
  videoElementRef?: React.RefObject<HTMLMediaElement | null>;
  libraryVideos: MediaItem[];
  onLoadVideoUrl?: (url: string, filename: string, isAudioOnly?: boolean) => void;
  onToast: (msg: string) => void;
}

function uid(): string {
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

export function VideoEditorPanel({
  mode = 'edit',
  activeClip,
  videoElementRef,
  libraryVideos,
  onLoadVideoUrl,
  onToast,
}: Props) {
  // ---------- Filmstrip & Split State ----------
  const [filmstrip, setFilmstrip] = useState<FilmstripThumb[]>([]);
  const [splitSec, setSplitSec] = useState<number>(1);
  const [renderedSplits, setRenderedSplits] = useState<{
    part1?: { url: string; blob: Blob; filename: string; isAudioOnly?: boolean };
    part2?: { url: string; blob: Blob; filename: string; isAudioOnly?: boolean };
  }>({});

  // ---------- Audio Extraction State ----------
  const [extractedAudio, setExtractedAudio] = useState<ExtractedAudioResult | null>(null);
  const [extractingAudio, setExtractingAudio] = useState(false);

  // ---------- YouTube / Platform URL Video & Audio Extractor State ----------
  const [urlInput, setUrlInput] = useState('');
  const [urlFormat, setUrlFormat] = useState<'mp4' | 'mp3' | 'wav' | 'm4a' | 'best'>('mp4');
  const [extractingUrl, setExtractingUrl] = useState(false);
  const [urlAudioResult, setUrlAudioResult] = useState<ExtractedUrlAudio | null>(null);
  const [urlError, setUrlError] = useState<string | null>(null);

  // ---------- Audio Replacement / Mixing State ----------
  const [originalVolume, setOriginalVolume] = useState<number>(1);
  const [mutedRanges, setMutedRanges] = useState<MutedRange[]>([]);
  const [audioTracks, setAudioTracks] = useState<AudioTrackItem[]>([]);
  const audioInputRef = useRef<HTMLInputElement | null>(null);

  // ---------- Merge List (Drag & Drop + Transitions) State ----------
  const [mergeClips, setMergeClips] = useState<EditorClip[]>([]);
  const [transition, setTransition] = useState<TransitionType>('crossfade');
  const [transitionSec, setTransitionSec] = useState<number>(0.6);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dropIdx, setDropIdx] = useState<number | null>(null);
  const mergeFileRef = useRef<HTMLInputElement | null>(null);
  const pointerDragRef = useRef<{ idx: number; pointerId: number; active: boolean } | null>(null);

  // ---------- Render / Export Progress State ----------
  const [rendering, setRendering] = useState(false);
  const [renderProgress, setRenderProgress] = useState(0);
  const [renderStep, setRenderStep] = useState('');
  const [exportedVideo, setExportedVideo] = useState<{
    url: string;
    blob: Blob;
    filename: string;
    isAudioOnly?: boolean;
  } | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const ownedUrlsRef = useRef<Set<string>>(new Set());

  const trackUrl = (url: string) => {
    ownedUrlsRef.current.add(url);
  };

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      for (const u of ownedUrlsRef.current) {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // ignore
        }
      }
      ownedUrlsRef.current.clear();
    };
  }, []);

  // Reset split midpoint, filmstrip & extracted audio whenever activeClip changes
  useEffect(() => {
    if (!activeClip) {
      setFilmstrip([]);
      return;
    }
    setSplitSec(Math.max(0.2, Math.round((activeClip.durationSec / 2) * 10) / 10));
    setRenderedSplits({});
    setExtractedAudio((prev) => {
      if (prev) URL.revokeObjectURL(prev.url);
      return null;
    });
    setMutedRanges([]);
    // Seed merge list with activeClip if merge list is empty
    setMergeClips((prev) => (prev.length === 0 ? [activeClip] : prev));

    let cancelled = false;
    setFilmstrip([]);
    if (!activeClip.isAudioOnly) {
      void extractVideoFilmstrip(activeClip.url, 10)
        .then((thumbs) => {
          if (cancelled) {
            thumbs.forEach((t) => URL.revokeObjectURL(t.url));
            return;
          }
          thumbs.forEach((t) => trackUrl(t.url));
          setFilmstrip(thumbs);
        })
        .catch(() => {
          // optional filmstrip
        });
    }
    return () => {
      cancelled = true;
    };
  }, [activeClip?.id, activeClip?.url]);

  const currentAudioMixConfig: AudioMixConfig = {
    originalVolume,
    mutedRanges,
    tracks: audioTracks,
  };

  // ---------- Handlers: Split Video or Audio ----------
  const handleUseCurrentTimeForSplit = () => {
    const v = videoElementRef?.current;
    if (!v || !activeClip) return;
    const t = Math.max(0.2, Math.min(activeClip.durationSec - 0.2, v.currentTime || 0));
    setSplitSec(Math.round(t * 10) / 10);
    onToast(`Punto de corte fijado en ${formatTime(t)}.`);
  };

  const handleRenderSplitPart = async (part: 1 | 2) => {
    if (!activeClip || rendering) return;
    const startSec = part === 1 ? 0 : splitSec;
    const endSec = part === 1 ? splitSec : activeClip.durationSec;
    if (endSec - startSec < 0.15) {
      onToast('Cada parte debe durar al menos 0.2 segundos.');
      return;
    }

    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRendering(true);
    setRenderProgress(0.05);
    setRenderStep(`Dividiendo Parte ${part}...`);

    try {
      const stem = activeClip.filename.replace(/\.[^.]+$/, '');
      const res = await renderEditedVideo({
        segments: [{ clip: activeClip, startSec, endSec }],
        transition: 'none',
        transitionSec: 0,
        audioConfig: {
          originalVolume,
          // Adjust muted ranges & audio tracks relative to part offset
          mutedRanges: mutedRanges
            .map((r) => ({
              ...r,
              startSec: r.startSec - startSec,
              endSec: r.endSec - startSec,
            }))
            .filter((r) => r.endSec > 0 && r.startSec < endSec - startSec),
          tracks: audioTracks
            .map((t) => ({
              ...t,
              startAtSec: t.startAtSec - startSec,
            }))
            .filter((t) => t.startAtSec + (t.trimEndSec - t.trimStartSec) > 0),
        },
        outputBasename: `${stem}_parte${part}`,
        onProgress: (frac, step) => {
          setRenderProgress(frac);
          setRenderStep(step);
        },
        signal: ctrl.signal,
      });

      const url = URL.createObjectURL(res.blob);
      trackUrl(url);
      setRenderedSplits((prev) => ({
        ...prev,
        [part === 1 ? 'part1' : 'part2']: {
          url,
          blob: res.blob,
          filename: res.filename,
          isAudioOnly: res.isAudioOnly,
        },
      }));
      onToast(`Parte ${part} lista para guardar.`);
    } catch (err) {
      if ((err as Error).message !== 'Exportación cancelada') {
        onToast(err instanceof Error ? err.message : `Error generando Parte ${part}`);
      }
    } finally {
      setRendering(false);
      abortRef.current = null;
    }
  };

  // ---------- Handlers: Extract Sound (WAV) ----------
  const handleExtractAudio = async () => {
    if (!activeClip || extractingAudio) return;
    setExtractingAudio(true);
    try {
      const res = await extractAudioFromVideoUrl(activeClip.url, activeClip.filename);
      trackUrl(res.url);
      setExtractedAudio((prev) => {
        if (prev) URL.revokeObjectURL(prev.url);
        return res;
      });
      onToast('Sonido extraído en calidad WAV sin pérdida.');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'No se pudo extraer el audio');
    } finally {
      setExtractingAudio(false);
    }
  };

  // ---------- Handlers: Extract Audio from YouTube / Other Platforms ----------
  const handlePasteUrl = async () => {
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
        onToast('Pega el enlace directamente en el campo con Ctrl+V / ⌘V.');
        return;
      }
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        onToast('El portapapeles está vacío.');
        return;
      }
      setUrlInput(text);
      setUrlError(null);
    } catch {
      onToast('Pega el enlace en el campo con Ctrl+V / ⌘V.');
    }
  };

  const handleExtractFromUrl = async () => {
    const trimmed = urlInput.trim();
    if (!trimmed || extractingUrl) return;
    setExtractingUrl(true);
    setUrlError(null);
    try {
      const res = await api.extractAudioFromUrl(trimmed, urlFormat);
      if (res.blob && res.download_url.startsWith('blob:')) {
        trackUrl(res.download_url);
      }
      setUrlAudioResult(res);
      const kindLabel = res.media_kind === 'video' ? 'Vídeo listo' : 'Audio extraído';
      onToast(`${kindLabel}: "${res.title}" (${res.format.toUpperCase()}).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'No se pudo descargar desde esa URL.';
      setUrlError(msg);
      onToast(msg);
    } finally {
      setExtractingUrl(false);
    }
  };

  const handleAddUrlVideoToMerge = async () => {
    if (!urlAudioResult) return;
    try {
      const meta = await probeVideoMeta(urlAudioResult.download_url);
      const clip: EditorClip = {
        id: uid(),
        filename: urlAudioResult.filename,
        url: urlAudioResult.download_url,
        durationSec: meta.durationSec,
        width: meta.width,
        height: meta.height,
      };
      setMergeClips((prev) => [...prev, clip]);
      onToast(`"${urlAudioResult.title}" añadido a la lista para unir vídeos.`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'No se pudo añadir el vídeo a la lista');
    }
  };

  const handleUseUrlAudioAsTrack = async () => {
    if (!urlAudioResult) return;
    try {
      let dur = urlAudioResult.duration_sec;
      if (!dur || dur <= 0) {
        const meta = await probeAudioMeta(urlAudioResult.download_url);
        dur = meta.durationSec;
      }
      const startAt = Math.max(
        0,
        Math.round((videoElementRef?.current?.currentTime || 0) * 10) / 10
      );
      setAudioTracks((prev) => [
        ...prev,
        {
          id: uid(),
          name: urlAudioResult.title || urlAudioResult.filename,
          url: urlAudioResult.download_url,
          durationSec: dur,
          startAtSec: startAt,
          trimStartSec: 0,
          trimEndSec: dur,
          volume: 1,
          replaceOriginal: prev.length === 0 && originalVolume === 1,
        },
      ]);
      onToast(`"${urlAudioResult.title}" añadido como pista de audio al editor.`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'No se pudo añadir la pista al editor');
    }
  };

  // ---------- Handlers: Audio Mixing / Replacement ----------
  const handleAddMutedRange = () => {
    if (!activeClip) return;
    const cur = videoElementRef?.current?.currentTime || 0;
    const start = Math.max(0, Math.min(activeClip.durationSec - 0.5, Math.round(cur * 10) / 10));
    const end = Math.min(activeClip.durationSec, Math.round((start + 3) * 10) / 10);
    setMutedRanges((prev) => [...prev, { id: uid(), startSec: start, endSec: end }]);
  };

  const handleAddAudioFiles = async (files: FileList | File[]) => {
    for (const f of Array.from(files)) {
      const url = URL.createObjectURL(f);
      trackUrl(url);
      try {
        const meta = await probeAudioMeta(url);
        const startAt = Math.max(0, Math.round((videoElementRef?.current?.currentTime || 0) * 10) / 10);
        setAudioTracks((prev) => [
          ...prev,
          {
            id: uid(),
            name: f.name,
            url,
            durationSec: meta.durationSec,
            startAtSec: startAt,
            trimStartSec: 0,
            trimEndSec: meta.durationSec,
            volume: 1,
            replaceOriginal: prev.length === 0 && originalVolume === 1,
          },
        ]);
        onToast(`Pista "${f.name}" añadida.`);
      } catch (err) {
        onToast(err instanceof Error ? err.message : `No se pudo cargar "${f.name}"`);
      }
    }
  };

  const handleExportSingleWithNewAudio = async () => {
    if (!activeClip || rendering) return;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRendering(true);
    setRenderProgress(0.05);
    setRenderStep('Aplicando pistas de audio al vídeo...');

    try {
      const stem = activeClip.filename.replace(/\.[^.]+$/, '');
      const res = await renderEditedVideo({
        segments: [{ clip: activeClip, startSec: 0, endSec: activeClip.durationSec }],
        transition: 'none',
        transitionSec: 0,
        audioConfig: currentAudioMixConfig,
        outputBasename: `${stem}_nuevo_audio`,
        onProgress: (frac, step) => {
          setRenderProgress(frac);
          setRenderStep(step);
        },
        signal: ctrl.signal,
      });
      const url = URL.createObjectURL(res.blob);
      trackUrl(url);
      setExportedVideo((prev) => {
        if (prev) URL.revokeObjectURL(prev.url);
        return { url, blob: res.blob, filename: res.filename, isAudioOnly: res.isAudioOnly };
      });
      onToast(
        res.isAudioOnly ? '¡Audio mezclado exportado en WAV!' : '¡Vídeo exportado con el nuevo audio!'
      );
    } catch (err) {
      if ((err as Error).message !== 'Exportación cancelada') {
        onToast(err instanceof Error ? err.message : 'Error exportando archivo con audio');
      }
    } finally {
      setRendering(false);
      abortRef.current = null;
    }
  };

  // ---------- Handlers: Drag & Drop Merge List ----------
  const handleAddMergeFiles = async (files: FileList | File[]) => {
    for (const f of Array.from(files)) {
      const isVid =
        f.type.startsWith('video/') || /\.(mp4|mov|webm|mkv|m4v|avi|3gp|ogv)$/i.test(f.name);
      const isAud =
        !isVid &&
        (f.type.startsWith('audio/') || /\.(mp3|wav|m4a|ogg|aac|flac|opus)$/i.test(f.name));
      if (!isVid && !isAud) continue;
      const url = URL.createObjectURL(f);
      trackUrl(url);
      try {
        if (isAud) {
          const meta = await probeAudioMeta(url);
          setMergeClips((prev) => [
            ...prev,
            {
              id: `mc_${uid()}`,
              url,
              filename: f.name,
              durationSec: meta.durationSec,
              width: 0,
              height: 0,
              sizeBytes: f.size,
              isLocalBlob: true,
              isAudioOnly: true,
            },
          ]);
        } else {
          const meta = await probeVideoMeta(url);
          setMergeClips((prev) => [
            ...prev,
            {
              id: `mc_${uid()}`,
              url,
              filename: f.name,
              durationSec: meta.durationSec,
              width: meta.width,
              height: meta.height,
              sizeBytes: f.size,
              isLocalBlob: true,
              isAudioOnly: false,
            },
          ]);
        }
      } catch (err) {
        onToast(err instanceof Error ? err.message : `Error leyendo "${f.name}"`);
      }
    }
  };

  const handleAddLibraryVideoToMerge = async (item: MediaItem) => {
    const url = assetUrl.mediaStream(item.id);
    if (!url) return;
    try {
      const meta = await probeVideoMeta(url);
      setMergeClips((prev) => [
        ...prev,
        {
          id: `lib_${item.id}_${uid()}`,
          url,
          filename: item.original_filename,
          durationSec: meta.durationSec,
          width: meta.width,
          height: meta.height,
          sizeBytes: item.file_size,
          isLocalBlob: false,
        },
      ]);
      onToast(`"${item.original_filename}" añadido a la lista de unión.`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'No se pudo cargar este vídeo');
    }
  };

  const reorderMergeClips = (fromIdx: number, toIdx: number) => {
    if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0) return;
    setMergeClips((prev) => {
      if (fromIdx >= prev.length || toIdx >= prev.length) return prev;
      const copy = [...prev];
      const [moved] = copy.splice(fromIdx, 1);
      copy.splice(toIdx, 0, moved);
      return copy;
    });
  };

  const handleMergeExport = async () => {
    if (mergeClips.length < 2 || rendering) {
      onToast('Añade al menos 2 vídeos o audios a la lista para unirlos.');
      return;
    }
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRendering(true);
    setRenderProgress(0.05);
    setRenderStep('Uniendo clips y aplicando transiciones...');

    try {
      const res = await renderEditedVideo({
        segments: mergeClips.map((c) => ({ clip: c, startSec: 0, endSec: c.durationSec })),
        transition,
        transitionSec,
        audioConfig: currentAudioMixConfig,
        outputBasename: `FriendFinder_Union_${mergeClips.length}clips`,
        onProgress: (frac, step) => {
          setRenderProgress(frac);
          setRenderStep(step);
        },
        signal: ctrl.signal,
      });
      const url = URL.createObjectURL(res.blob);
      trackUrl(url);
      setExportedVideo((prev) => {
        if (prev) URL.revokeObjectURL(prev.url);
        return { url, blob: res.blob, filename: res.filename, isAudioOnly: res.isAudioOnly };
      });
      onToast(res.isAudioOnly ? '¡Audios unidos en WAV correctamente!' : '¡Vídeos unidos correctamente!');
    } catch (err) {
      if ((err as Error).message !== 'Exportación cancelada') {
        onToast(err instanceof Error ? err.message : 'Error uniendo clips');
      }
    } finally {
      setRendering(false);
      abortRef.current = null;
    }
  };

  // Mobile touch drag handlers for merge list
  const handleMergeGripDown = (e: React.PointerEvent<HTMLButtonElement>, idx: number) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    pointerDragRef.current = { idx, pointerId: e.pointerId, active: true };
    setDragIdx(idx);
    setDropIdx(idx);
  };

  const handleMergeGripMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const st = pointerDragRef.current;
    if (!st || !st.active || st.pointerId !== e.pointerId) return;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const row = el?.closest<HTMLElement>('[data-merge-idx]');
    if (row && row.dataset.mergeIdx !== undefined) {
      const target = Number(row.dataset.mergeIdx);
      if (!Number.isNaN(target)) setDropIdx(target);
    }
  };

  const handleMergeGripUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const st = pointerDragRef.current;
    if (!st || st.pointerId !== e.pointerId) return;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    if (dropIdx !== null && dropIdx !== st.idx) {
      reorderMergeClips(st.idx, dropIdx);
    }
    pointerDragRef.current = null;
    setDragIdx(null);
    setDropIdx(null);
  };

  // ---------- Reusable Audio Mixer Panel ----------
  const renderAudioMixerSection = (timelineDuration: number, showExportButton: boolean) => (
    <div className="editor-subcard">
      <div className="editor-subcard-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Music size={17} style={{ color: 'var(--accent)' }} />
          <div>
            <h3 style={{ margin: 0, fontSize: '0.96rem', fontWeight: 700 }}>
              Cambiar o mezclar audio (completo o por partes)
            </h3>
            <div style={{ fontSize: '0.78rem', color: 'var(--ink-secondary)' }}>
              Silencia el audio original entero o solo en tramos concretos y añade nuevas pistas de
              música o voz.
            </div>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          {libraryVideos.length > 0 && (
            <select
              aria-label="Usar sonido de un vídeo ya subido"
              className="select"
              style={{ width: 'auto', maxWidth: 210, padding: '4px 8px', fontSize: '0.78rem' }}
              value=""
              onChange={async (e) => {
                const chosen = libraryVideos.find((v) => v.id === e.target.value);
                if (!chosen) return;
                const url = assetUrl.mediaStream(chosen.id);
                if (!url) return;
                try {
                  const meta = await probeVideoMeta(url);
                  const startAt = Math.max(
                    0,
                    Math.round((videoElementRef?.current?.currentTime || 0) * 10) / 10
                  );
                  setAudioTracks((prev) => [
                    ...prev,
                    {
                      id: uid(),
                      name: `Audio de ${chosen.original_filename}`,
                      url,
                      durationSec: chosen.duration_sec || meta.durationSec,
                      startAtSec: startAt,
                      trimStartSec: 0,
                      trimEndSec: chosen.duration_sec || meta.durationSec,
                      volume: 1,
                      replaceOriginal: prev.length === 0 && originalVolume === 1,
                    },
                  ]);
                  onToast(`Audio de "${chosen.original_filename}" añadido como pista.`);
                } catch (err) {
                  onToast(err instanceof Error ? err.message : 'No se pudo cargar ese audio');
                }
              }}
            >
              <option value="">+ Audio de vídeo subido...</option>
              {libraryVideos.map((lv) => (
                <option key={lv.id} value={lv.id}>
                  {lv.original_filename}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => audioInputRef.current?.click()}
          >
            <Plus size={14} /> Añadir pista de audio
          </button>
          <input
            ref={audioInputRef}
            type="file"
            accept="audio/*,video/*"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => {
              if (e.target.files?.length) void handleAddAudioFiles(e.target.files);
              e.target.value = '';
            }}
          />
        </div>
      </div>

      {/* Original Audio Controls */}
      <div className="audio-row">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 170 }}>
          {originalVolume === 0 ? (
            <VolumeX size={16} style={{ color: 'var(--danger)' }} />
          ) : (
            <Volume2 size={16} style={{ color: 'var(--success)' }} />
          )}
          <strong style={{ fontSize: '0.85rem' }}>Audio original</strong>
          <span className="mono" style={{ fontSize: '0.78rem', color: 'var(--ink-muted)' }}>
            {Math.round(originalVolume * 100)}%
          </span>
        </div>

        <input
          type="range"
          min={0}
          max={1.5}
          step={0.05}
          value={originalVolume}
          onChange={(e) => setOriginalVolume(Number(e.target.value))}
          style={{ flex: 1, minWidth: 120 }}
        />

        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`btn btn-sm ${originalVolume === 0 ? 'btn-danger' : ''}`}
            onClick={() => setOriginalVolume((v) => (v === 0 ? 1 : 0))}
          >
            {originalVolume === 0 ? 'Reactivar original' : 'Silenciar todo'}
          </button>
          {activeClip && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={handleAddMutedRange}
              title="Silencia el audio original solo en un tramo concreto de tiempo"
            >
              + Silenciar tramo
            </button>
          )}
        </div>
      </div>

      {/* Muted Time Ranges */}
      {mutedRanges.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--ink-secondary)' }}>
            Tramos silenciados del audio original:
          </div>
          {mutedRanges.map((r) => (
            <div key={r.id} className="audio-range-row">
              <span className="badge badge-warning">Silencio</span>
              <label style={{ fontSize: '0.78rem' }}>
                Desde (s):{' '}
                <input
                  type="number"
                  className="input"
                  style={{ width: 76, padding: '3px 6px', fontSize: '0.8rem', display: 'inline' }}
                  min={0}
                  max={Math.max(0, timelineDuration)}
                  step={0.1}
                  value={r.startSec}
                  onChange={(e) =>
                    setMutedRanges((prev) =>
                      prev.map((x) =>
                        x.id === r.id ? { ...x, startSec: Number(e.target.value) } : x
                      )
                    )
                  }
                />
              </label>
              <label style={{ fontSize: '0.78rem' }}>
                Hasta (s):{' '}
                <input
                  type="number"
                  className="input"
                  style={{ width: 76, padding: '3px 6px', fontSize: '0.8rem', display: 'inline' }}
                  min={0}
                  max={Math.max(0.1, timelineDuration)}
                  step={0.1}
                  value={r.endSec}
                  onChange={(e) =>
                    setMutedRanges((prev) =>
                      prev.map((x) =>
                        x.id === r.id ? { ...x, endSec: Number(e.target.value) } : x
                      )
                    )
                  }
                />
              </label>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ marginLeft: 'auto', color: 'var(--danger)' }}
                onClick={() => setMutedRanges((prev) => prev.filter((x) => x.id !== r.id))}
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Custom Added Audio Tracks */}
      {audioTracks.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--ink-secondary)' }}>
            Pistas de audio añadidas ({audioTracks.length}):
          </div>
          {audioTracks.map((tr) => (
            <div key={tr.id} className="audio-track-card">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                  <Music size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                  <strong
                    style={{
                      fontSize: '0.84rem',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {tr.name}
                  </strong>
                  <span className="mono" style={{ fontSize: '0.74rem', color: 'var(--ink-muted)' }}>
                    ({formatTime(tr.durationSec)})
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ color: 'var(--danger)', padding: '3px 6px' }}
                  onClick={() => setAudioTracks((prev) => prev.filter((x) => x.id !== tr.id))}
                >
                  <Trash2 size={14} />
                </button>
              </div>

              <div className="audio-track-controls">
                <label>
                  Empieza en vídeo (s):
                  <input
                    type="number"
                    className="input"
                    min={0}
                    max={Math.max(0, timelineDuration)}
                    step={0.1}
                    value={tr.startAtSec}
                    onChange={(e) =>
                      setAudioTracks((prev) =>
                        prev.map((x) =>
                          x.id === tr.id ? { ...x, startAtSec: Math.max(0, Number(e.target.value)) } : x
                        )
                      )
                    }
                  />
                </label>
                <label>
                  Recorte audio desde (s):
                  <input
                    type="number"
                    className="input"
                    min={0}
                    max={Math.max(0, tr.durationSec - 0.1)}
                    step={0.1}
                    value={tr.trimStartSec}
                    onChange={(e) =>
                      setAudioTracks((prev) =>
                        prev.map((x) =>
                          x.id === tr.id
                            ? { ...x, trimStartSec: Math.max(0, Number(e.target.value)) }
                            : x
                        )
                      )
                    }
                  />
                </label>
                <label>
                  Hasta (s):
                  <input
                    type="number"
                    className="input"
                    min={0.1}
                    max={tr.durationSec}
                    step={0.1}
                    value={tr.trimEndSec}
                    onChange={(e) =>
                      setAudioTracks((prev) =>
                        prev.map((x) =>
                          x.id === tr.id
                            ? {
                                ...x,
                                trimEndSec: Math.min(tr.durationSec, Math.max(0.1, Number(e.target.value))),
                              }
                            : x
                        )
                      )
                    }
                  />
                </label>
                <label>
                  Volumen ({Math.round(tr.volume * 100)}%):
                  <input
                    type="range"
                    min={0}
                    max={1.5}
                    step={0.05}
                    value={tr.volume}
                    onChange={(e) =>
                      setAudioTracks((prev) =>
                        prev.map((x) =>
                          x.id === tr.id ? { ...x, volume: Number(e.target.value) } : x
                        )
                      )
                    }
                  />
                </label>
              </div>

              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: '0.78rem',
                  color: 'var(--ink-secondary)',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={tr.replaceOriginal}
                  onChange={(e) =>
                    setAudioTracks((prev) =>
                      prev.map((x) =>
                        x.id === tr.id ? { ...x, replaceOriginal: e.target.checked } : x
                      )
                    )
                  }
                />
                Reemplazar (silenciar) el audio original mientras suena esta pista
              </label>
            </div>
          ))}
        </div>
      )}

      {showExportButton && activeClip && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', paddingTop: 4 }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={rendering}
            onClick={() => void handleExportSingleWithNewAudio()}
          >
            <Sparkles size={15} />
            {rendering ? 'Exportando vídeo...' : 'Exportar vídeo con este audio'}
          </button>
        </div>
      )}
    </div>
  );

  // ---------- Render Progress & Result Banner ----------
  const renderProgressAndOutput = () => (
    <>
      {rendering && (
        <div
          className="panel"
          style={{
            background: 'var(--bg-darkroom)',
            color: 'var(--ink-inverse)',
            padding: 14,
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
              marginBottom: 8,
            }}
          >
            <span style={{ fontSize: '0.86rem', fontWeight: 600 }}>{renderStep}</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span className="mono" style={{ fontSize: '0.82rem' }}>
                {Math.round(renderProgress * 100)}%
              </span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => abortRef.current?.abort()}
              >
                Cancelar
              </button>
            </div>
          </div>
          <div className="progress-track" style={{ maxWidth: '100%' }}>
            <div
              className="progress-fill"
              style={{ width: `${Math.max(4, Math.round(renderProgress * 100))}%` }}
            />
          </div>
        </div>
      )}

      {exportedVideo && (
        <div className="editor-subcard" style={{ borderColor: 'var(--success)' }}>
          <div className="editor-subcard-header">
            <div>
              <strong style={{ color: 'var(--success)', fontSize: '0.94rem' }}>
                {exportedVideo.isAudioOnly ? '✓ Audio exportado listo' : '✓ Vídeo exportado listo'}
              </strong>
              <div style={{ fontSize: '0.78rem', color: 'var(--ink-secondary)' }}>
                {exportedVideo.filename} · {formatBytes(exportedVideo.blob.size)}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => downloadBlob(exportedVideo.blob, exportedVideo.filename)}
              >
                <Download size={14} />{' '}
                {exportedVideo.isAudioOnly ? 'Descargar audio' : 'Descargar vídeo'}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setExportedVideo(null)}
              >
                <X size={14} />
              </button>
            </div>
          </div>
          {exportedVideo.isAudioOnly ? (
            <audio src={exportedVideo.url} controls style={{ width: '100%' }} />
          ) : (
            <video
              src={exportedVideo.url}
              controls
              playsInline
              style={{
                width: '100%',
                maxHeight: 280,
                borderRadius: 'var(--radius-sm)',
                background: '#000',
              }}
            />
          )}
        </div>
      )}
    </>
  );

  const showSplitAndAudio = mode === 'edit' || mode === 'split_audio';
  const showMerge = mode === 'edit' || mode === 'merge';

  const totalMergeDuration = mergeClips.reduce((acc, c, i) => {
    const overlap = i > 0 && transition !== 'none' ? Math.min(transitionSec, c.durationSec * 0.4) : 0;
    return acc + Math.max(0.1, c.durationSec - overlap);
  }, 0);

  // Find which filmstrip thumb is closest to splitSec so we can highlight the active cut frame
  let closestThumbIdx = -1;
  if (filmstrip.length > 0) {
    let bestDiff = Infinity;
    filmstrip.forEach((t, idx) => {
      const diff = Math.abs(t.timestampSec - splitSec);
      if (diff < bestDiff) {
        bestDiff = diff;
        closestThumbIdx = idx;
      }
    });
  }

  const isServerMode = getEngineMode() === 'server';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Download Video or Extract Audio from YouTube, TikTok, Direct URLs, etc. (CORS-free via Cloudflare Edge or yt-dlp) */}
      {showSplitAndAudio && (
        <div className="editor-subcard">
          <div className="editor-subcard-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Link2 size={17} style={{ color: 'var(--accent)' }} />
              <div>
                <h3 style={{ margin: 0, fontSize: '0.96rem', fontWeight: 700 }}>
                  Descargar vídeo o audio desde URL (sin bloqueo CORS)
                </h3>
                <div style={{ fontSize: '0.78rem', color: 'var(--ink-secondary)' }}>
                  Pega un enlace de YouTube, TikTok, un vídeo directo (.mp4/.webm) o cualquier web
                  para descargarlo, editarlo o extraer su sonido.
                </div>
              </div>
            </div>
            <span className="badge badge-success">
              {isServerMode ? 'Servidor IA (yt-dlp)' : 'Proxy Edge Cloudflare (sin CORS)'}
            </span>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <input
              id="input-url-audio-extract"
              type="url"
              className="input"
              style={{ flex: 1, minWidth: 220 }}
              placeholder="https://www.youtube.com/watch?v=... (TikTok, .mp4 directo, SoundCloud...)"
              value={urlInput}
              onChange={(e) => {
                setUrlInput(e.target.value);
                if (urlError) setUrlError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleExtractFromUrl();
              }}
            />
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void handlePasteUrl()}
              title="Pegar enlace desde el portapapeles"
            >
              <Clipboard size={14} /> Pegar
            </button>
            <select
              aria-label="Formato de descarga"
              className="select"
              style={{ width: 'auto', padding: '7px 10px', fontSize: '0.82rem' }}
              value={urlFormat}
              onChange={(e) =>
                setUrlFormat(e.target.value as 'mp4' | 'mp3' | 'wav' | 'm4a' | 'best')
              }
            >
              <option value="mp4">Vídeo MP4</option>
              <option value="mp3">Audio MP3</option>
              <option value="wav">Audio WAV</option>
              <option value="m4a">Audio M4A</option>
              <option value="best">Audio original</option>
            </select>
            <button
              id="btn-extract-url-audio"
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!urlInput.trim() || extractingUrl}
              onClick={() => void handleExtractFromUrl()}
            >
              {urlFormat === 'mp4' ? <Film size={14} /> : <Music size={14} />}
              {extractingUrl
                ? 'Descargando...'
                : urlFormat === 'mp4'
                ? 'Obtener vídeo'
                : 'Extraer audio'}
            </button>
          </div>

          {urlError && (
            <div
              style={{
                padding: '9px 12px',
                borderRadius: 'var(--radius-sm)',
                background: 'hsla(4, 70%, 50%, 0.08)',
                color: 'var(--danger)',
                fontSize: '0.8rem',
              }}
            >
              {urlError}
            </div>
          )}

          {urlAudioResult && (() => {
            const isVideoResult = urlAudioResult.media_kind === 'video';
            const downloadHref = urlAudioResult.download_url.startsWith('/api/edge/proxy?')
              ? `${urlAudioResult.download_url}&download=1`
              : urlAudioResult.download_url;
            return (
              <div className="audio-track-card" style={{ gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                  {urlAudioResult.thumbnail && (
                    <img
                      src={urlAudioResult.thumbnail}
                      alt={urlAudioResult.title}
                      style={{
                        width: 72,
                        height: 44,
                        borderRadius: 6,
                        objectFit: 'cover',
                        flexShrink: 0,
                        background: '#111',
                      }}
                    />
                  )}
                  <div style={{ flex: 1, minWidth: 160 }}>
                    <div style={{ fontWeight: 700, fontSize: '0.88rem' }}>{urlAudioResult.title}</div>
                    <div style={{ fontSize: '0.76rem', color: 'var(--ink-muted)' }}>
                      {urlAudioResult.uploader ? `${urlAudioResult.uploader} · ` : ''}
                      {urlAudioResult.duration_sec > 0
                        ? `${formatTime(urlAudioResult.duration_sec)} · `
                        : ''}
                      {urlAudioResult.format.toUpperCase()}
                      {urlAudioResult.file_size > 0
                        ? ` · ${formatBytes(urlAudioResult.file_size)}`
                        : ''}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setUrlAudioResult(null)}
                    aria-label="Cerrar resultado"
                  >
                    <X size={14} />
                  </button>
                </div>

                {isVideoResult ? (
                  <>
                    <video
                      src={urlAudioResult.download_url}
                      controls
                      playsInline
                      style={{
                        width: '100%',
                        maxHeight: 280,
                        borderRadius: 'var(--radius-sm)',
                        background: '#000',
                      }}
                    />
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {urlAudioResult.blob ? (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() =>
                            downloadBlob(urlAudioResult.blob!, urlAudioResult.filename)
                          }
                        >
                          <Download size={14} /> Descargar vídeo
                        </button>
                      ) : (
                        <a
                          className="btn btn-primary btn-sm"
                          href={downloadHref}
                          download={urlAudioResult.filename}
                        >
                          <Download size={14} /> Descargar {urlAudioResult.format.toUpperCase()}
                        </a>
                      )}
                      {onLoadVideoUrl && (
                        <button
                          type="button"
                          className="btn btn-dark btn-sm"
                          onClick={() =>
                            onLoadVideoUrl(urlAudioResult.download_url, urlAudioResult.filename)
                          }
                          title="Carga este vídeo arriba para extraer frames, dividirlo o cambiar su audio"
                        >
                          <Film size={14} /> Abrir en editor
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void handleAddUrlVideoToMerge()}
                        title="Añade este vídeo a la cola para unir vídeos"
                      >
                        <Plus size={14} /> Añadir a unir
                      </button>
                    </div>
                  </>
                ) : (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: 8,
                    }}
                  >
                    <audio
                      src={urlAudioResult.download_url}
                      controls
                      style={{ flex: 1, minWidth: 220 }}
                    />
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {urlAudioResult.blob ? (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() =>
                            downloadBlob(urlAudioResult.blob!, urlAudioResult.filename)
                          }
                        >
                          <Download size={14} /> Descargar
                        </button>
                      ) : (
                        <a
                          className="btn btn-primary btn-sm"
                          href={downloadHref}
                          download={urlAudioResult.filename}
                        >
                          <Download size={14} /> Descargar {urlAudioResult.format.toUpperCase()}
                        </a>
                      )}
                      <button
                        type="button"
                        className="btn btn-dark btn-sm"
                        onClick={() => void handleUseUrlAudioAsTrack()}
                        title="Añade este audio como nueva pista en el mezclador del vídeo"
                      >
                        <Plus size={14} /> Usar como pista en vídeo
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })()}
        </div>
      )}

      {/* Voiceover Recorder (synchronized with video, separate movable takes) & AI/DSP Sound Separator */}
      {showSplitAndAudio && (
        <>
          <VoiceoverRecorderCard
            activeClip={activeClip}
            videoElementRef={videoElementRef}
            onAddTrackToVideo={(track) => setAudioTracks((prev) => [...prev, track])}
            onUpdateTrackStart={(trackId, nextSec) =>
              setAudioTracks((prev) =>
                prev.map((x) => (x.id === trackId ? { ...x, startAtSec: nextSec } : x))
              )
            }
            onToast={onToast}
          />

          <AudioSeparatorCard
            activeClip={activeClip}
            videoElementRef={videoElementRef}
            onApplyMixToVideo={(mix) => {
              setOriginalVolume(0);
              setAudioTracks((prev) => [
                ...prev.filter((t) => !t.name.startsWith('Mezcla IA · ')),
                {
                  id: uid(),
                  name: `Mezcla IA · ${mix.filename}`,
                  url: mix.url,
                  durationSec: mix.durationSec,
                  startAtSec: 0,
                  trimStartSec: 0,
                  trimEndSec: mix.durationSec,
                  volume: 1,
                  replaceOriginal: true,
                },
              ]);
            }}
            onToast={onToast}
          />
        </>
      )}

      {showSplitAndAudio && activeClip && (
        <>
          {/* 1. Visual Filmstrip + Split Video in Two */}
          <div className="editor-subcard">
            <div className="editor-subcard-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Scissors size={17} style={{ color: 'var(--accent)' }} />
                <div>
                  <h3 style={{ margin: 0, fontSize: '0.96rem', fontWeight: 700 }}>
                    Dividir vídeo en dos vídeos individuales
                  </h3>
                  <div style={{ fontSize: '0.78rem', color: 'var(--ink-secondary)' }}>
                    Toca cualquier miniatura o mueve el deslizador para elegir el punto exacto de
                    corte.
                  </div>
                </div>
              </div>
              {videoElementRef && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={handleUseCurrentTimeForSplit}
                >
                  Usar instante del reproductor
                </button>
              )}
            </div>

            {filmstrip.length > 0 && (
              <div className="filmstrip-strip" aria-label="Miniaturas de frames para elegir corte">
                {filmstrip.map((thumb, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className={`filmstrip-thumb ${idx === closestThumbIdx ? 'is-split-active' : ''}`}
                    onClick={() => {
                      const clamped = Math.max(
                        0.2,
                        Math.min(activeClip.durationSec - 0.2, Math.round(thumb.timestampSec * 10) / 10)
                      );
                      setSplitSec(clamped);
                      if (videoElementRef?.current) {
                        videoElementRef.current.pause();
                        videoElementRef.current.currentTime = clamped;
                      }
                    }}
                    title={`Cortar en ${formatTime(thumb.timestampSec)}`}
                  >
                    <img
                      src={thumb.url}
                      alt={`Frame ${formatTime(thumb.timestampSec)}`}
                      loading="lazy"
                    />
                    <span className="filmstrip-ts mono">{formatTime(thumb.timestampSec)}</span>
                  </button>
                ))}
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <input
                type="range"
                min={0.2}
                max={Math.max(0.4, activeClip.durationSec - 0.2)}
                step={0.1}
                value={splitSec}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  setSplitSec(val);
                  if (videoElementRef?.current) {
                    videoElementRef.current.currentTime = val;
                  }
                }}
                style={{ flex: 1, minWidth: 180 }}
              />
              <span className="badge badge-dark mono">
                Corte en {formatTime(splitSec)} / {formatTime(activeClip.durationSec)}
              </span>
            </div>

            <div className="frame-cards-grid">
              <div className="split-part-box">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: '0.88rem' }}>Parte 1</strong>
                  <span className="mono" style={{ fontSize: '0.76rem', color: 'var(--ink-muted)' }}>
                    00:00.0 → {formatTime(splitSec)}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-dark btn-sm"
                    disabled={rendering}
                    onClick={() => void handleRenderSplitPart(1)}
                  >
                    <Scissors size={13} /> Generar Parte 1
                  </button>
                  {renderedSplits.part1 && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() =>
                        downloadBlob(renderedSplits.part1!.blob, renderedSplits.part1!.filename)
                      }
                    >
                      <Download size={13} /> Guardar Parte 1
                    </button>
                  )}
                </div>
                {renderedSplits.part1 &&
                  (renderedSplits.part1.isAudioOnly ? (
                    <audio src={renderedSplits.part1.url} controls style={{ width: '100%' }} />
                  ) : (
                    <video
                      src={renderedSplits.part1.url}
                      controls
                      playsInline
                      style={{ width: '100%', maxHeight: 160, borderRadius: 6, background: '#000' }}
                    />
                  ))}
              </div>

              <div className="split-part-box">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: '0.88rem' }}>Parte 2</strong>
                  <span className="mono" style={{ fontSize: '0.76rem', color: 'var(--ink-muted)' }}>
                    {formatTime(splitSec)} → {formatTime(activeClip.durationSec)}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-dark btn-sm"
                    disabled={rendering}
                    onClick={() => void handleRenderSplitPart(2)}
                  >
                    <Scissors size={13} /> Generar Parte 2
                  </button>
                  {renderedSplits.part2 && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() =>
                        downloadBlob(renderedSplits.part2!.blob, renderedSplits.part2!.filename)
                      }
                    >
                      <Download size={13} /> Guardar Parte 2
                    </button>
                  )}
                </div>
                {renderedSplits.part2 &&
                  (renderedSplits.part2.isAudioOnly ? (
                    <audio src={renderedSplits.part2.url} controls style={{ width: '100%' }} />
                  ) : (
                    <video
                      src={renderedSplits.part2.url}
                      controls
                      playsInline
                      style={{ width: '100%', maxHeight: 160, borderRadius: 6, background: '#000' }}
                    />
                  ))}
              </div>
            </div>
          </div>

          {/* 2. Extract Sound (WAV) */}
          <div className="editor-subcard">
            <div className="editor-subcard-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Volume2 size={17} style={{ color: 'var(--accent)' }} />
                <div>
                  <h3 style={{ margin: 0, fontSize: '0.96rem', fontWeight: 700 }}>
                    {activeClip.isAudioOnly
                      ? 'Convertir / Exportar audio a WAV sin pérdida'
                      : 'Extraer sonido del vídeo (WAV sin pérdida)'}
                  </h3>
                  <div style={{ fontSize: '0.78rem', color: 'var(--ink-secondary)' }}>
                    Saca la pista de audio completa lista para usar en otros vídeos o editores.
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="btn btn-dark btn-sm"
                disabled={extractingAudio}
                onClick={() => void handleExtractAudio()}
              >
                <Music size={14} />
                {extractingAudio ? 'Extrayendo...' : 'Extraer sonido'}
              </button>
            </div>

            {extractedAudio && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div className="waveform-bars" aria-hidden="true">
                  {extractedAudio.peaks.map((pk, idx) => (
                    <span
                      key={idx}
                      className="waveform-bar"
                      style={{ height: `${Math.round(pk * 100)}%` }}
                    />
                  ))}
                </div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: 10,
                  }}
                >
                  <audio src={extractedAudio.url} controls style={{ flex: 1, minWidth: 220 }} />
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => downloadBlob(extractedAudio.blob, extractedAudio.filename)}
                  >
                    <Download size={14} /> Descargar WAV ({formatBytes(extractedAudio.blob.size)})
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* 3. Replace / Mix Audio Tracks */}
          {renderAudioMixerSection(activeClip.durationSec, true)}
        </>
      )}

      {showMerge && (
        <div className="editor-subcard">
          <div className="editor-subcard-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Layers size={17} style={{ color: 'var(--accent)' }} />
              <div>
                <h3 style={{ margin: 0, fontSize: '0.96rem', fontWeight: 700 }}>
                  Unir vídeos o audios con Drag & Drop y transiciones
                </h3>
                <div style={{ fontSize: '0.78rem', color: 'var(--ink-secondary)' }}>
                  {mergeClips.length} clip(s) · Duración estimada: {formatTime(totalMergeDuration)}
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => mergeFileRef.current?.click()}
              >
                <Upload size={14} /> Añadir vídeos o audios
              </button>
              <input
                ref={mergeFileRef}
                type="file"
                accept="video/*,audio/*,.mp3,.wav,.m4a,.ogg,.aac,.flac"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  if (e.target.files?.length) void handleAddMergeFiles(e.target.files);
                  e.target.value = '';
                }}
              />
            </div>
          </div>

          {mergeClips.length === 0 ? (
            <div
              className="dropzone"
              style={{ padding: 26 }}
              onClick={() => mergeFileRef.current?.click()}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                if (e.dataTransfer.files?.length) void handleAddMergeFiles(e.dataTransfer.files);
              }}
            >
              <div style={{ fontWeight: 700, marginBottom: 4 }}>
                Añade o arrastra varios vídeos o audios (MP3, WAV...) aquí
              </div>
              <div style={{ fontSize: '0.82rem', color: 'var(--ink-secondary)' }}>
                Luego podrás ordenarlos con Drag & Drop y elegir la transición entre cada clip.
              </div>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {mergeClips.map((clip, idx) => (
                <div
                  key={clip.id}
                  data-merge-idx={idx}
                  draggable
                  onDragStart={(e) => {
                    setDragIdx(idx);
                    e.dataTransfer.effectAllowed = 'move';
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (dragIdx !== null && dragIdx !== idx) setDropIdx(idx);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (dragIdx !== null && dragIdx !== idx) {
                      reorderMergeClips(dragIdx, idx);
                    }
                    setDragIdx(null);
                    setDropIdx(null);
                  }}
                  onDragEnd={() => {
                    setDragIdx(null);
                    setDropIdx(null);
                  }}
                  className={`merge-clip-row ${dragIdx === idx ? 'is-dragging' : ''} ${
                    dropIdx === idx && dragIdx !== idx ? 'is-drop-target' : ''
                  }`}
                >
                  <button
                    type="button"
                    draggable={false}
                    className="merge-grip-btn"
                    aria-label="Arrastrar para reordenar"
                    onDragStart={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                    }}
                    onPointerDown={(e) => handleMergeGripDown(e, idx)}
                    onPointerMove={handleMergeGripMove}
                    onPointerUp={handleMergeGripUp}
                    onPointerCancel={handleMergeGripUp}
                  >
                    <GripVertical size={15} />
                  </button>

                  <span className="badge badge-dark mono">#{idx + 1}</span>

                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        fontWeight: 600,
                        fontSize: '0.86rem',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {clip.filename}
                    </div>
                    <div style={{ fontSize: '0.74rem', color: 'var(--ink-muted)' }}>
                      {formatTime(clip.durationSec)} · {clip.width}×{clip.height}
                    </div>
                  </div>

                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ color: 'var(--danger)' }}
                    onClick={() => setMergeClips((prev) => prev.filter((x) => x.id !== clip.id))}
                    title="Quitar de la lista"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Quick add from library videos */}
          {libraryVideos.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ fontSize: '0.77rem', color: 'var(--ink-muted)', fontWeight: 600 }}>
                Añadir vídeo ya subido:
              </span>
              {libraryVideos.map((lv) => (
                <button
                  key={lv.id}
                  type="button"
                  className="ts-chip"
                  onClick={() => void handleAddLibraryVideoToMerge(lv)}
                >
                  <Play size={10} /> {lv.original_filename}
                </button>
              ))}
            </div>
          )}

          {/* Transition & Export Bar */}
          <div className="audio-row" style={{ marginTop: 4 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', flex: 1 }}>
              <label style={{ fontSize: '0.8rem', fontWeight: 600 }}>
                Transición:
                <select
                  className="select"
                  style={{ width: 'auto', marginLeft: 6, padding: '5px 8px', fontSize: '0.82rem' }}
                  value={transition}
                  onChange={(e) => setTransition(e.target.value as TransitionType)}
                >
                  <option value="none">Corte directo (sin transición)</option>
                  <option value="crossfade">Fundido cruzado (Crossfade)</option>
                  <option value="dip_black">Fundido a negro</option>
                  <option value="slide_left">Deslizamiento lateral</option>
                </select>
              </label>

              {transition !== 'none' && (
                <label style={{ fontSize: '0.8rem', fontWeight: 600 }}>
                  Duración:
                  <select
                    className="select"
                    style={{ width: 'auto', marginLeft: 6, padding: '5px 8px', fontSize: '0.82rem' }}
                    value={transitionSec}
                    onChange={(e) => setTransitionSec(Number(e.target.value))}
                  >
                    <option value={0.3}>0.3s (rápida)</option>
                    <option value={0.6}>0.6s (suave)</option>
                    <option value={1.0}>1.0s (cinematográfica)</option>
                    <option value={1.5}>1.5s (lenta)</option>
                  </select>
                </label>
              )}
            </div>

            <button
              type="button"
              id="btn-merge-videos-export"
              className="btn btn-primary"
              disabled={mergeClips.length < 2 || rendering}
              onClick={() => void handleMergeExport()}
            >
              <Film size={15} />
              {rendering ? 'Uniendo...' : `Unir y exportar (${mergeClips.length})`}
            </button>
          </div>
        </div>
      )}

      {showMerge && !showSplitAndAudio && renderAudioMixerSection(Math.max(1, totalMergeDuration), false)}

      {renderProgressAndOutput()}
    </div>
  );
}
