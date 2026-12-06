import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Clapperboard,
  Copy,
  Download,
  Film,
  Layers,
  Music,
  Play,
  Scissors,
  Upload,
  X,
} from 'lucide-react';
import { assetUrl, formatBytes, formatTime } from '../api';
import { copyImageBlobToClipboard, extractVideosFromPasteEvent } from '../clipboard';
import type { MediaItem } from '../types';
import { type EditorClip } from '../videoEditor';
import {
  type ExtractedFrame,
  exportFramesZip,
  extractFirstAndLastFrames,
} from '../videoFrames';
import { VideoEditorPanel } from './VideoEditorPanel';
import { VideoFrameExtractor } from './VideoFrameExtractor';

type StudioTool = 'frames' | 'edit';

interface Props {
  media: MediaItem[];
  onSearchFrame: (file: File) => void;
  onAddFrameToPeople: (file: File) => void;
  onToast: (msg: string) => void;
}

interface ActiveVideoSource {
  id: string;
  url: string;
  filename: string;
  sizeBytes?: number;
  isLocalBlob: boolean;
  isAudioOnly?: boolean;
  durationSec?: number;
  width?: number;
  height?: number;
}

interface BatchVideoItem {
  id: string;
  url: string;
  filename: string;
  sizeBytes: number;
  status: 'pending' | 'done' | 'error';
  error?: string;
  first?: ExtractedFrame;
  last?: ExtractedFrame;
}

export function VideoFramesStudio({ media, onSearchFrame, onAddFrameToPeople, onToast }: Props) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [studioTool, setStudioTool] = useState<StudioTool>('frames');
  const [dragging, setDragging] = useState(false);
  const [activeVideo, setActiveVideo] = useState<ActiveVideoSource | null>(null);
  const [batchItems, setBatchItems] = useState<BatchVideoItem[]>([]);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [exportingZip, setExportingZip] = useState(false);

  const batchUrlsRef = useRef<Set<string>>(new Set());
  const libraryVideos = media.filter((m) => m.media_type === 'video' && !m.source_deleted);

  const isVideoFile = (file: File) =>
    file.type.startsWith('video/') ||
    /\.(mp4|mov|webm|mkv|m4v|avi|3gp|ogv)$/i.test(file.name);

  const isAudioFile = (file: File) =>
    !isVideoFile(file) &&
    (file.type.startsWith('audio/') ||
      /\.(mp3|wav|m4a|ogg|aac|flac|opus)$/i.test(file.name));

  const clearBatch = () => {
    for (const url of batchUrlsRef.current) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
    batchUrlsRef.current.clear();
    setBatchItems([]);
  };

  const handleFilesSelected = async (incoming: FileList | File[]) => {
    const allFiles = Array.from(incoming);
    const videos = allFiles.filter(isVideoFile);
    const audios = allFiles.filter(isAudioFile);

    if (videos.length === 0 && audios.length === 0) {
      onToast(
        'Por favor selecciona o arrastra archivos de vídeo (MP4, MOV, WebM...) o audio (MP3, WAV, M4A...).'
      );
      return;
    }

    if (videos.length === 0 && audios.length >= 1) {
      const file = audios[0];
      clearBatch();
      setStudioTool('edit');
      setActiveVideo((prev) => {
        if (prev?.isLocalBlob) URL.revokeObjectURL(prev.url);
        return {
          id: `local_audio_${Date.now()}`,
          url: URL.createObjectURL(file),
          filename: file.name,
          sizeBytes: file.size,
          isLocalBlob: true,
          isAudioOnly: true,
        };
      });
      onToast(`Audio "${file.name}" cargado en Edición de vídeo y audio.`);
      return;
    }

    if (videos.length === 1) {
      const file = videos[0];
      setActiveVideo((prev) => {
        if (prev?.isLocalBlob) URL.revokeObjectURL(prev.url);
        return {
          id: `local_${Date.now()}`,
          url: URL.createObjectURL(file),
          filename: file.name,
          sizeBytes: file.size,
          isLocalBlob: true,
          isAudioOnly: false,
        };
      });
      return;
    }

    // Multi-video batch mode! Extract 1st & Last frame of EVERY video sequentially
    clearBatch();
    setActiveVideo((prev) => {
      if (prev?.isLocalBlob) URL.revokeObjectURL(prev.url);
      return null;
    });

    const initial: BatchVideoItem[] = videos.map((f, idx) => {
      const url = URL.createObjectURL(f);
      batchUrlsRef.current.add(url);
      return {
        id: `batch_${Date.now()}_${idx}`,
        url,
        filename: f.name,
        sizeBytes: f.size,
        status: 'pending',
      };
    });
    setBatchItems(initial);

    for (const item of initial) {
      try {
        const { first, last } = await extractFirstAndLastFrames(item.url, item.filename);
        batchUrlsRef.current.add(first.url);
        batchUrlsRef.current.add(last.url);
        setBatchItems((prev) =>
          prev.map((x) =>
            x.id === item.id ? { ...x, status: 'done', first, last } : x
          )
        );
      } catch (err) {
        setBatchItems((prev) =>
          prev.map((x) =>
            x.id === item.id
              ? {
                  ...x,
                  status: 'error',
                  error: err instanceof Error ? err.message : 'Error extrayendo frames',
                }
              : x
          )
        );
      }
    }
    onToast(`¡Listo! 1.º y último frame extraídos de ${videos.length} vídeo(s).`);
  };

  const selectLibraryVideo = (item: MediaItem, targetTool?: StudioTool) => {
    const url = assetUrl.mediaStream(item.id);
    if (!url) {
      onToast('Este vídeo ya no tiene el original disponible.');
      return;
    }
    if (targetTool) setStudioTool(targetTool);
    setActiveVideo((prev) => {
      if (prev?.isLocalBlob) URL.revokeObjectURL(prev.url);
      return {
        id: item.id,
        url,
        filename: item.original_filename,
        sizeBytes: item.file_size,
        durationSec: item.duration_sec ?? undefined,
        isLocalBlob: false,
      };
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const loadRemoteVideoUrl = (url: string, filename: string, isAudioOnly = false) => {
    setActiveVideo((prev) => {
      if (prev?.isLocalBlob) URL.revokeObjectURL(prev.url);
      return {
        id: `url_${Date.now()}`,
        url,
        filename,
        sizeBytes: 0,
        isLocalBlob: false,
        isAudioOnly,
      };
    });
    if (isAudioOnly) setStudioTool('edit');
    onToast(`${isAudioOnly ? 'Audio' : 'Vídeo'} "${filename}" abierto en el editor.`);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const openBatchVideoInEditor = (item: BatchVideoItem) => {
    setActiveVideo((prev) => {
      if (prev?.isLocalBlob && !batchUrlsRef.current.has(prev.url)) {
        URL.revokeObjectURL(prev.url);
      }
      return {
        id: item.id,
        url: item.url,
        filename: item.filename,
        sizeBytes: item.sizeBytes,
        isLocalBlob: false, // owned by batchUrlsRef
      };
    });
  };

  const handleCopyBatchFrame = async (key: string, frame: ExtractedFrame) => {
    try {
      await copyImageBlobToClipboard(frame.blob);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2000);
      onToast(`${frame.label} copiado al portapapeles.`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'No se pudo copiar');
    }
  };

  const handleDownloadBatchZip = async () => {
    const ready: Array<{ filename: string; blob: Blob }> = [];
    for (const item of batchItems) {
      if (item.first) ready.push({ filename: item.first.filename, blob: item.first.blob });
      if (item.last) ready.push({ filename: item.last.filename, blob: item.last.blob });
    }
    if (ready.length === 0) return;
    setExportingZip(true);
    try {
      await exportFramesZip(ready, 'FriendFinder_Frames_Lote.zip');
      onToast(`ZIP descargado con ${ready.length} frames PNG.`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Error creando ZIP');
    } finally {
      setExportingZip(false);
    }
  };

  const clearActive = () => {
    setActiveVideo((prev) => {
      if (prev?.isLocalBlob && !batchUrlsRef.current.has(prev.url)) {
        URL.revokeObjectURL(prev.url);
      }
      return null;
    });
  };

  // Support Ctrl+V / Cmd+V video paste directly on the Frames studio tab
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      const videos = extractVideosFromPasteEvent(e);
      if (videos.length > 0) {
        e.preventDefault();
        void handleFilesSelected(videos);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);

  useEffect(() => {
    return () => {
      clearBatch();
    };
  }, []);

  const doneBatchCount = batchItems.filter((b) => b.status === 'done').length;

  const activeEditorClip: EditorClip | null = activeVideo
    ? {
        id: activeVideo.id,
        url: activeVideo.url,
        filename: activeVideo.filename,
        durationSec: activeVideo.durationSec || 1,
        width: activeVideo.isAudioOnly ? 0 : activeVideo.width || 1280,
        height: activeVideo.isAudioOnly ? 0 : activeVideo.height || 720,
        sizeBytes: activeVideo.sizeBytes,
        isLocalBlob: activeVideo.isLocalBlob,
        isAudioOnly: activeVideo.isAudioOnly,
      }
    : null;

  return (
    <section>
      <header className="page-header">
        <div>
          <h1 className="page-title">Estudio de Vídeo, Audio y Frames</h1>
          <p className="page-subtitle">
            Extrae el <strong>1.º y último frame</strong>, edita <strong>vídeos y audios (MP3, WAV, M4A)</strong>,
            graba voz en off, separa voces/instrumentos/ruido, divide en dos o une varios clips con
            transiciones.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {libraryVideos.length > 0 && (
            <select
              aria-label="Elegir vídeo ya subido"
              className="select"
              style={{ width: 'auto', maxWidth: 230, fontSize: '0.84rem' }}
              value={activeVideo && !activeVideo.isLocalBlob ? activeVideo.id : ''}
              onChange={(e) => {
                const chosen = libraryVideos.find((v) => v.id === e.target.value);
                if (chosen) selectLibraryVideo(chosen);
              }}
            >
              <option value="">Elegir vídeo ya subido ({libraryVideos.length})...</option>
              {libraryVideos.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.original_filename}
                  {v.duration_sec ? ` (${formatTime(v.duration_sec)})` : ''}
                </option>
              ))}
            </select>
          )}
          {(activeVideo || batchItems.length > 0) && (
            <button className="btn" onClick={() => inputRef.current?.click()}>
              <Upload size={15} /> Subir vídeo o audio
            </button>
          )}
          {activeVideo && (
            <button className="btn btn-ghost" onClick={clearActive}>
              <X size={15} /> Cerrar
            </button>
          )}
        </div>
      </header>

      <div className="subtabs" style={{ marginBottom: 18 }}>
        <button
          id="subtab-studio-frames"
          className={`subtab ${studioTool === 'frames' ? 'active' : ''}`}
          onClick={() => setStudioTool('frames')}
        >
          <Clapperboard size={15} /> Frames (1.º y último)
        </button>
        <button
          id="subtab-studio-edit"
          className={`subtab ${studioTool === 'edit' ? 'active' : ''}`}
          onClick={() => setStudioTool('edit')}
        >
          <Scissors size={15} /> <Music size={14} /> Edición de vídeo y audio
        </button>
      </div>

      <input
        ref={inputRef}
        type="file"
        accept="video/*,audio/*,.mp3,.wav,.m4a,.ogg,.aac,.flac"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            void handleFilesSelected(e.target.files);
          }
          e.target.value = '';
        }}
      />

      {!activeVideo && batchItems.length === 0 && (
        <div
          className="panel"
          style={{ marginBottom: 20, display: 'flex', flexDirection: 'column', gap: 16 }}
        >
          <div
            className={`dropzone ${dragging ? 'dragging' : ''}`}
            onClick={() => inputRef.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                void handleFilesSelected(e.dataTransfer.files);
              }
            }}
          >
            <div className="empty-studio-icon" style={{ marginBottom: 10 }}>
              <Clapperboard size={24} />
            </div>
            <div className="dropzone-title">Elige, arrastra o pega vídeos o audios</div>
            <p style={{ margin: 0, color: 'var(--ink-secondary)', fontSize: '0.88rem' }}>
              MP4, MOV, WebM, MKV, MP3, WAV, M4A, OGG · Saca frames, divide en 2, graba voz en off,
              separa voces/instrumentos/ruido o une clips
            </p>
          </div>

          {libraryVideos.length > 0 && (
            <div>
              <div
                style={{
                  fontSize: '0.84rem',
                  fontWeight: 700,
                  color: 'var(--ink-secondary)',
                  marginBottom: 8,
                }}
              >
                O elige directamente un vídeo ya subido ({libraryVideos.length}):
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {libraryVideos.map((lv) => (
                  <button
                    key={lv.id}
                    type="button"
                    className="ts-chip"
                    style={{ padding: '6px 11px', fontFamily: 'var(--font-sans)' }}
                    onClick={() => selectLibraryVideo(lv)}
                  >
                    <Play size={11} />
                    <span style={{ fontWeight: 600 }}>{lv.original_filename}</span>
                    {lv.duration_sec ? (
                      <span className="mono" style={{ color: 'var(--ink-muted)' }}>
                        {formatTime(lv.duration_sec)}
                      </span>
                    ) : null}
                  </button>
                ))}
              </div>
            </div>
          )}

          {studioTool === 'edit' && (
            <VideoEditorPanel
              mode="edit"
              activeClip={null}
              videoElementRef={videoRef}
              libraryVideos={libraryVideos}
              onLoadVideoUrl={loadRemoteVideoUrl}
              onToast={onToast}
            />
          )}
        </div>
      )}

      {activeVideo && (
        <div
          className="panel"
          style={{ marginBottom: 20, display: 'flex', flexDirection: 'column', gap: 18 }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
              {activeVideo.isAudioOnly ? (
                <Music size={18} style={{ color: 'var(--accent)', flexShrink: 0 }} />
              ) : (
                <Film size={18} style={{ color: 'var(--accent)', flexShrink: 0 }} />
              )}
              <div style={{ minWidth: 0 }}>
                <div
                  style={{
                    fontWeight: 700,
                    fontSize: '0.98rem',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {activeVideo.filename}
                </div>
                {activeVideo.sizeBytes ? (
                  <div style={{ fontSize: '0.78rem', color: 'var(--ink-muted)' }}>
                    {activeVideo.isAudioOnly ? 'Audio · ' : ''}
                    {formatBytes(activeVideo.sizeBytes)}
                    {activeVideo.durationSec ? ` · ${formatTime(activeVideo.durationSec)}` : ''}
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          {activeVideo.isAudioOnly ? (
            <div
              style={{
                background: 'var(--bg-darkroom)',
                borderRadius: 'var(--radius-md)',
                padding: '18px 20px',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  color: 'var(--ink-inverse)',
                  fontSize: '0.84rem',
                  fontWeight: 600,
                }}
              >
                <Music size={16} /> Pista de audio activa — lista para dividir, mezclar, grabar
                voiceover o separar voces
              </div>
              <audio
                key={activeVideo.id}
                ref={audioRef}
                src={activeVideo.url}
                crossOrigin="anonymous"
                controls
                onLoadedMetadata={(e) => {
                  const el = e.currentTarget;
                  const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 1;
                  setActiveVideo((prev) =>
                    prev && prev.id === activeVideo.id ? { ...prev, durationSec: dur } : prev
                  );
                }}
                style={{ width: '100%' }}
              />
            </div>
          ) : (
            <div
              style={{
                background: 'var(--bg-darkroom)',
                borderRadius: 'var(--radius-md)',
                overflow: 'hidden',
                display: 'grid',
                placeItems: 'center',
              }}
            >
              <video
                key={activeVideo.id}
                ref={videoRef}
                src={activeVideo.url}
                crossOrigin="anonymous"
                controls
                playsInline
                onLoadedMetadata={(e) => {
                  const el = e.currentTarget;
                  const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 1;
                  const vw = el.videoWidth || 1280;
                  const vh = el.videoHeight || 720;
                  setActiveVideo((prev) =>
                    prev && prev.id === activeVideo.id
                      ? { ...prev, durationSec: dur, width: vw, height: vh }
                      : prev
                  );
                }}
                style={{ width: '100%', maxHeight: 420 }}
              />
            </div>
          )}

          {studioTool === 'frames' && !activeVideo.isAudioOnly ? (
            <VideoFrameExtractor
              videoUrl={activeVideo.url}
              filename={activeVideo.filename}
              videoElementRef={videoRef}
              onSearchFrame={onSearchFrame}
              onAddFrameToPeople={onAddFrameToPeople}
              onToast={onToast}
            />
          ) : (
            <VideoEditorPanel
              mode="edit"
              activeClip={activeEditorClip}
              videoElementRef={activeVideo.isAudioOnly ? audioRef : videoRef}
              libraryVideos={libraryVideos}
              onLoadVideoUrl={loadRemoteVideoUrl}
              onToast={onToast}
            />
          )}
        </div>
      )}

      {/* Multi-Video Batch Extraction Results */}
      {batchItems.length > 0 && (
        <div className="panel" style={{ marginBottom: 20 }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 12,
              marginBottom: 14,
            }}
          >
            <div>
              <h2 className="section-title" style={{ marginBottom: 2 }}>
                Lote de vídeos ({doneBatchCount}/{batchItems.length} procesados)
              </h2>
              <p style={{ margin: 0, fontSize: '0.84rem', color: 'var(--ink-secondary)' }}>
                Copia al instante el 1.º o último frame de cada vídeo, ábrelo en el editor o descarga
                todo en un ZIP.
              </p>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                className="btn btn-dark btn-sm"
                disabled={exportingZip || doneBatchCount === 0}
                onClick={() => void handleDownloadBatchZip()}
              >
                <Download size={14} />{' '}
                {exportingZip ? 'Empaquetando...' : `Descargar todos (${doneBatchCount * 2} PNG) ZIP`}
              </button>
              <button className="btn btn-ghost btn-sm" onClick={clearBatch}>
                <X size={14} /> Limpiar lote
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {batchItems.map((item) => (
              <div key={item.id} className="batch-video-row">
                <div className="batch-video-meta">
                  <strong
                    style={{
                      fontSize: '0.92rem',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                    title={item.filename}
                  >
                    {item.filename}
                  </strong>
                  <span style={{ fontSize: '0.76rem', color: 'var(--ink-muted)' }}>
                    {formatBytes(item.sizeBytes)}
                  </span>
                  <button
                    className="btn btn-sm"
                    style={{ marginTop: 6, width: 'fit-content' }}
                    onClick={() => openBatchVideoInEditor(item)}
                  >
                    <Layers size={13} /> Abrir en editor
                  </button>
                </div>

                {item.status === 'pending' ? (
                  <div className="batch-video-status">Extrayendo 1.º y último frame...</div>
                ) : item.status === 'error' ? (
                  <div className="batch-video-status" style={{ color: 'var(--danger)' }}>
                    {item.error || 'No se pudo leer este vídeo'}
                  </div>
                ) : (
                  <div className="batch-video-frames">
                    {[
                      { key: `${item.id}_first`, frame: item.first, btn: 'Copiar 1.º' },
                      { key: `${item.id}_last`, frame: item.last, btn: 'Copiar último' },
                    ].map(({ key, frame, btn }) =>
                      frame ? (
                        <div key={key} className="batch-mini-frame">
                          <img
                            src={frame.url}
                            alt={frame.label}
                            onClick={() => void handleCopyBatchFrame(key, frame)}
                            title="Clic para copiar"
                          />
                          <div className="batch-mini-actions">
                            <span className="mono" style={{ fontSize: '0.72rem', color: 'var(--ink-muted)' }}>
                              {formatTime(frame.timestampSec)}
                            </span>
                            <button
                              className={`btn btn-sm ${copiedKey === key ? 'btn-success' : 'btn-primary'}`}
                              style={{ padding: '4px 8px', fontSize: '0.74rem' }}
                              onClick={() => void handleCopyBatchFrame(key, frame)}
                            >
                              {copiedKey === key ? <Check size={12} /> : <Copy size={12} />}
                              {copiedKey === key ? 'Copiado' : btn}
                            </button>
                          </div>
                        </div>
                      ) : null
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {libraryVideos.length > 0 && (
        <div className="panel">
          <div style={{ marginBottom: 12 }}>
            <h2 className="section-title" style={{ marginBottom: 2 }}>
              Vídeos de tu biblioteca ({libraryVideos.length})
            </h2>
            <p style={{ margin: 0, fontSize: '0.84rem', color: 'var(--ink-secondary)' }}>
              Pulsa cualquier vídeo para extraer su primer y último frame en un clic.
            </p>
          </div>
          <div className="media-grid">
            {libraryVideos.map((item) => {
              const isCurrent = activeVideo?.id === item.id;
              return (
                <article
                  key={item.id}
                  className={`media-card ${isCurrent ? 'selected' : ''}`}
                  style={{ cursor: 'pointer' }}
                  onClick={() => selectLibraryVideo(item)}
                >
                  <div className="media-card-thumb">
                    {item.thumb_path ? (
                      <img
                        src={assetUrl.thumb(item.thumb_path)}
                        alt={item.original_filename}
                        loading="lazy"
                      />
                    ) : (
                      <div
                        style={{
                          width: '100%',
                          height: '100%',
                          display: 'grid',
                          placeItems: 'center',
                          color: '#aaa',
                        }}
                      >
                        <Film size={28} />
                      </div>
                    )}
                    <div className="card-overlay-top">
                      <span className="badge badge-dark">
                        <Play size={10} />{' '}
                        {item.duration_sec ? formatTime(item.duration_sec) : 'Vídeo'}
                      </span>
                      {isCurrent && <span className="badge badge-accent">Abierto</span>}
                    </div>
                  </div>
                  <div className="media-card-body">
                    <div
                      style={{
                        fontWeight: 700,
                        fontSize: '0.88rem',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {item.original_filename}
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 6,
                        flexWrap: 'wrap',
                      }}
                    >
                      <span style={{ fontSize: '0.76rem', color: 'var(--ink-muted)' }}>
                        {formatBytes(item.file_size)}
                      </span>
                      <div style={{ display: 'flex', gap: 4 }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ padding: '3px 7px', fontSize: '0.72rem' }}
                          onClick={(e) => {
                            e.stopPropagation();
                            selectLibraryVideo(item, 'frames');
                          }}
                        >
                          Frames
                        </button>
                        <button
                          type="button"
                          className="btn btn-dark btn-sm"
                          style={{ padding: '3px 7px', fontSize: '0.72rem' }}
                          onClick={(e) => {
                            e.stopPropagation();
                            selectLibraryVideo(item, 'edit');
                          }}
                        >
                          Edición de vídeo y audio
                        </button>
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
