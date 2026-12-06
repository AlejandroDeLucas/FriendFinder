/**
 * 100% client-side Video & Audio Editor Engine (zero external WASM, Cloudflare-ready):
 * - Extract lossless WAV audio + visual waveform from any video
 * - Split a video into two independent downloadable videos (Part 1 & Part 2)
 * - Merge a drag-and-drop list of videos with visual transitions (cut, crossfade, dip-to-black, slide)
 * - Replace or mix original video audio (completely or by time ranges) with multiple custom audio tracks
 */

export type TransitionType = 'none' | 'crossfade' | 'dip_black' | 'slide_left';

export interface EditorClip {
  id: string;
  url: string;
  filename: string;
  durationSec: number;
  width: number;
  height: number;
  sizeBytes?: number;
  isLocalBlob?: boolean;
  isAudioOnly?: boolean;
}

export interface MutedRange {
  id: string;
  startSec: number;
  endSec: number;
}

export interface AudioTrackItem {
  id: string;
  name: string;
  url: string;
  durationSec: number;
  startAtSec: number; // where on the video timeline this track begins
  trimStartSec: number; // offset inside the audio file
  trimEndSec: number; // end offset inside the audio file
  volume: number; // 0..1.5
  replaceOriginal: boolean; // mute original video audio while this track plays
}

export interface AudioMixConfig {
  originalVolume: number; // 0..1.5 (0 = mute all original audio)
  mutedRanges: MutedRange[];
  tracks: AudioTrackItem[];
}

export interface ExtractedAudioResult {
  blob: Blob;
  url: string;
  filename: string;
  durationSec: number;
  sampleRate: number;
  channels: number;
  peaks: number[];
}

export function pickSupportedVideoMime(): { mimeType: string; ext: string } {
  if (typeof MediaRecorder === 'undefined') {
    return { mimeType: 'video/webm', ext: 'webm' };
  }
  const candidates = [
    { mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', ext: 'mp4' },
    { mimeType: 'video/mp4', ext: 'mp4' },
    { mimeType: 'video/webm;codecs=vp9,opus', ext: 'webm' },
    { mimeType: 'video/webm;codecs=vp8,opus', ext: 'webm' },
    { mimeType: 'video/webm', ext: 'webm' },
  ];
  for (const c of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(c.mimeType)) {
        return c;
      }
    } catch {
      // ignore
    }
  }
  return { mimeType: '', ext: 'webm' };
}

function stripExt(filename: string): string {
  return (
    filename
      .replace(/\.[^.]+$/, '')
      .replace(/[^a-zA-Z0-9áéíóúÁÉÍÓÚñÑ _-]+/g, '')
      .trim() || 'video'
  );
}

/** Probe a video URL for its duration and native dimensions. */
export function probeVideoMeta(
  url: string
): Promise<{ durationSec: number; width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.crossOrigin = 'anonymous';
    v.preload = 'metadata';

    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error('Tiempo de espera agotado al leer el vídeo.'));
    }, 10000);

    const cleanup = () => {
      window.clearTimeout(timer);
      v.removeEventListener('loadedmetadata', onMeta);
      v.removeEventListener('error', onErr);
      v.removeAttribute('src');
      v.load();
    };

    const onMeta = () => {
      const durationSec = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 1;
      const width = v.videoWidth || 1280;
      const height = v.videoHeight || 720;
      cleanup();
      resolve({ durationSec, width, height });
    };

    const onErr = () => {
      cleanup();
      reject(new Error('No se pudo leer este formato de vídeo en el navegador.'));
    };

    v.addEventListener('loadedmetadata', onMeta);
    v.addEventListener('error', onErr);
    v.src = url;
    v.load();
  });
}

/** Probe an audio file URL for its duration. */
export function probeAudioMeta(url: string): Promise<{ durationSec: number }> {
  return new Promise((resolve, reject) => {
    const a = document.createElement('audio');
    a.preload = 'metadata';
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error('No se pudo leer el archivo de audio.'));
    }, 8000);
    const cleanup = () => {
      window.clearTimeout(timer);
      a.removeEventListener('loadedmetadata', onMeta);
      a.removeEventListener('error', onErr);
      a.removeAttribute('src');
    };
    const onMeta = () => {
      const durationSec = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : 1;
      cleanup();
      resolve({ durationSec });
    };
    const onErr = () => {
      cleanup();
      reject(new Error('Formato de audio no compatible con este navegador.'));
    };
    a.addEventListener('loadedmetadata', onMeta);
    a.addEventListener('error', onErr);
    a.src = url;
  });
}

/** Encode an AudioBuffer into a standard 16-bit PCM WAV Blob. */
export function audioBufferToWavBlob(buffer: AudioBuffer): Blob {
  const numChannels = Math.min(2, buffer.numberOfChannels || 1);
  const sampleRate = buffer.sampleRate || 44100;
  const length = buffer.length;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = length * blockAlign;
  const arrayBuffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(arrayBuffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  const channels: Float32Array[] = [];
  for (let c = 0; c < numChannels; c++) {
    channels.push(buffer.getChannelData(c));
  }

  let offset = 44;
  for (let i = 0; i < length; i++) {
    for (let c = 0; c < numChannels; c++) {
      const sample = Math.max(-1, Math.min(1, channels[c][i]));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }

  return new Blob([arrayBuffer], { type: 'audio/wav' });
}

function computeWaveformPeaks(buffer: AudioBuffer, bars = 64): number[] {
  const ch = buffer.getChannelData(0);
  const step = Math.max(1, Math.floor(ch.length / bars));
  const peaks: number[] = [];
  let maxVal = 0.001;
  for (let i = 0; i < bars; i++) {
    const start = i * step;
    const end = Math.min(ch.length, start + step);
    let peak = 0;
    for (let j = start; j < end; j++) {
      const v = Math.abs(ch[j]);
      if (v > peak) peak = v;
    }
    peaks.push(peak);
    if (peak > maxVal) maxVal = peak;
  }
  return peaks.map((p) => Math.max(0.08, Math.round((p / maxVal) * 100) / 100));
}

async function decodeUrlToAudioBuffer(
  url: string,
  ctx: BaseAudioContext
): Promise<AudioBuffer | null> {
  try {
    const resp = await fetch(url);
    if (!resp.ok) return null;
    const arr = await resp.arrayBuffer();
    if (arr.byteLength === 0) return null;
    return await ctx.decodeAudioData(arr);
  } catch {
    return null;
  }
}

/** Extracts the complete audio track from a video URL as lossless WAV + waveform peaks. */
export async function extractAudioFromVideoUrl(
  videoUrl: string,
  baseFilename: string
): Promise<ExtractedAudioResult> {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('Este navegador no soporta extracción de audio Web Audio.');
  }

  const ctx = new AudioCtx();
  try {
    const decoded = await decodeUrlToAudioBuffer(videoUrl, ctx);
    if (!decoded) {
      throw new Error(
        'Este vídeo no contiene pista de audio o su códec de audio no es decodificable en el navegador.'
      );
    }
    const wavBlob = audioBufferToWavBlob(decoded);
    const stem = stripExt(baseFilename);
    return {
      blob: wavBlob,
      url: URL.createObjectURL(wavBlob),
      filename: `${stem}_audio.wav`,
      durationSec: decoded.duration,
      sampleRate: decoded.sampleRate,
      channels: decoded.numberOfChannels,
      peaks: computeWaveformPeaks(decoded, 64),
    };
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

export interface TimelineSegmentInput {
  clip: EditorClip;
  startSec: number;
  endSec: number;
}

interface ScheduledSegment {
  clip: EditorClip;
  clipStart: number;
  clipEnd: number;
  timelineStart: number;
  timelineEnd: number;
}

function buildSchedule(
  segments: TimelineSegmentInput[],
  transition: TransitionType,
  transitionSec: number
): { scheduled: ScheduledSegment[]; totalDuration: number; effectiveTransitionSec: number } {
  const scheduled: ScheduledSegment[] = [];
  let cursor = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const dur = Math.max(0.1, seg.endSec - seg.startSec);
    let overlap = 0;
    if (i > 0 && transition !== 'none' && transitionSec > 0) {
      const prevDur = scheduled[i - 1].timelineEnd - scheduled[i - 1].timelineStart;
      overlap = Math.min(transitionSec, prevDur * 0.4, dur * 0.4);
    }
    const timelineStart = Math.max(0, cursor - overlap);
    const timelineEnd = timelineStart + dur;
    scheduled.push({
      clip: seg.clip,
      clipStart: seg.startSec,
      clipEnd: seg.endSec,
      timelineStart,
      timelineEnd,
    });
    cursor = timelineEnd;
  }

  return {
    scheduled,
    totalDuration: Math.max(0.1, cursor),
    effectiveTransitionSec: transition === 'none' ? 0 : transitionSec,
  };
}

function createHiddenPlayableVideo(url: string): Promise<HTMLVideoElement> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.muted = true; // Audio is mixed sample-accurately via OfflineAudioContext
    video.playsInline = true;
    video.crossOrigin = 'anonymous';
    video.setAttribute('playsinline', 'true');
    video.setAttribute('webkit-playsinline', 'true');
    video.preload = 'auto';
    video.style.position = 'fixed';
    video.style.left = '-9999px';
    video.style.top = '0';
    video.style.width = '2px';
    video.style.height = '2px';
    video.style.opacity = '0.001';
    video.style.pointerEvents = 'none';
    document.body.appendChild(video);

    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error('Tiempo de espera agotado cargando vídeo para renderizar.'));
    }, 15000);

    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener('canplay', onReady);
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('error', onErr);
    };

    const onReady = () => {
      cleanup();
      resolve(video);
    };
    const onErr = () => {
      cleanup();
      video.remove();
      reject(new Error('No se pudo cargar el vídeo para exportar.'));
    };

    video.addEventListener('canplay', onReady);
    video.addEventListener('loadeddata', onReady);
    video.addEventListener('error', onErr);
    video.src = url;
    video.load();
    if (video.readyState >= 2) onReady();
  });
}

function drawCoverContained(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  cw: number,
  ch: number,
  offsetX = 0
) {
  const vw = video.videoWidth || cw;
  const vh = video.videoHeight || ch;
  const scale = Math.min(cw / Math.max(1, vw), ch / Math.max(1, vh));
  const dw = vw * scale;
  const dh = vh * scale;
  const dx = (cw - dw) / 2 + offsetX;
  const dy = (ch - dh) / 2;
  ctx.drawImage(video, dx, dy, dw, dh);
}

/**
 * Offline-mixes all original video audio segments (with volume, mutedRanges, and replaceOriginal ducking)
 * plus all added custom AudioTracks into a single sample-accurate AudioBuffer.
 */
async function buildMixedTimelineAudio(
  scheduled: ScheduledSegment[],
  totalDuration: number,
  audioConfig: AudioMixConfig
): Promise<AudioBuffer | null> {
  const sampleRate = 44100;
  const totalSamples = Math.max(1, Math.ceil(totalDuration * sampleRate));
  const OfflineCtx =
    window.OfflineAudioContext ||
    (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext })
      .webkitOfflineAudioContext;
  if (!OfflineCtx) return null;

  const offline = new OfflineCtx(2, totalSamples, sampleRate);
  const decodedCache = new Map<string, AudioBuffer | null>();

  const getDecoded = async (url: string) => {
    if (decodedCache.has(url)) return decodedCache.get(url) ?? null;
    const buf = await decodeUrlToAudioBuffer(url, offline);
    decodedCache.set(url, buf);
    return buf;
  };

  let hasAnySound = false;

  // 1. Schedule original video audio segments (if originalVolume > 0)
  if (audioConfig.originalVolume > 0.01) {
    // Collect intervals where original audio should be muted (manual mutedRanges + replaceOriginal tracks)
    const muteIntervals: Array<{ start: number; end: number }> = audioConfig.mutedRanges
      .filter((r) => r.endSec > r.startSec)
      .map((r) => ({ start: Math.max(0, r.startSec), end: Math.min(totalDuration, r.endSec) }));

    for (const tr of audioConfig.tracks) {
      if (tr.replaceOriginal) {
        const playDur = Math.max(0, tr.trimEndSec - tr.trimStartSec);
        if (playDur > 0.02) {
          muteIntervals.push({
            start: Math.max(0, tr.startAtSec),
            end: Math.min(totalDuration, tr.startAtSec + playDur),
          });
        }
      }
    }

    for (const seg of scheduled) {
      const buf = await getDecoded(seg.clip.url);
      if (!buf) continue;
      hasAnySound = true;

      const src = offline.createBufferSource();
      src.buffer = buf;

      const gain = offline.createGain();
      const baseVol = audioConfig.originalVolume;
      gain.gain.setValueAtTime(baseVol, seg.timelineStart);

      // Apply smooth fade-ins/outs at transition overlaps
      const segDur = seg.timelineEnd - seg.timelineStart;
      const offsetInClip = Math.max(0, seg.clipStart);
      const playDur = Math.min(segDur, Math.max(0.01, buf.duration - offsetInClip));

      // Apply muted intervals via tiny 20ms ramps to prevent clicks
      for (const mi of muteIntervals) {
        if (mi.end <= seg.timelineStart || mi.start >= seg.timelineEnd) continue;
        const mStart = Math.max(seg.timelineStart, mi.start);
        const mEnd = Math.min(seg.timelineEnd, mi.end);
        gain.gain.setValueAtTime(baseVol, Math.max(seg.timelineStart, mStart - 0.02));
        gain.gain.linearRampToValueAtTime(0, mStart);
        gain.gain.setValueAtTime(0, Math.max(mStart, mEnd - 0.02));
        gain.gain.linearRampToValueAtTime(baseVol, mEnd);
      }

      src.connect(gain);
      gain.connect(offline.destination);
      src.start(seg.timelineStart, offsetInClip, playDur);
    }
  }

  // 2. Schedule custom added audio tracks
  for (const tr of audioConfig.tracks) {
    if (tr.volume <= 0.01) continue;
    const buf = await getDecoded(tr.url);
    if (!buf) continue;
    hasAnySound = true;

    const trimStart = Math.max(0, Math.min(tr.trimStartSec, buf.duration - 0.05));
    const maxAvail = Math.max(0.05, Math.min(tr.trimEndSec, buf.duration) - trimStart);
    const remainingTimeline = Math.max(0, totalDuration - tr.startAtSec);
    const playDur = Math.min(maxAvail, remainingTimeline);
    if (playDur <= 0.02) continue;

    const src = offline.createBufferSource();
    src.buffer = buf;
    const gain = offline.createGain();
    gain.gain.setValueAtTime(tr.volume, Math.max(0, tr.startAtSec));
    src.connect(gain);
    gain.connect(offline.destination);
    src.start(Math.max(0, tr.startAtSec), trimStart, playDur);
  }

  if (!hasAnySound) return null;
  return await offline.startRendering();
}

export interface RenderVideoOptions {
  segments: TimelineSegmentInput[];
  transition: TransitionType;
  transitionSec: number;
  audioConfig: AudioMixConfig;
  outputBasename: string;
  onProgress?: (frac: number, step: string) => void;
  signal?: AbortSignal;
}

/**
 * Renders any split, merged-with-transitions, or audio-replaced video timeline directly in the browser
 * and returns the resulting video Blob + suggested filename.
 */
export async function renderEditedVideo(
  opts: RenderVideoOptions
): Promise<{ blob: Blob; filename: string; mimeType: string; isAudioOnly?: boolean }> {
  const { segments, transition, transitionSec, audioConfig, outputBasename, onProgress, signal } =
    opts;
  if (segments.length === 0) {
    throw new Error('No hay ningún vídeo o audio para exportar.');
  }

  const allAudioOnly = segments.every((s) => Boolean(s.clip.isAudioOnly));
  onProgress?.(0.06, allAudioOnly ? 'Mezclando pistas de audio...' : 'Preparando pista de audio y clips...');

  const { scheduled, totalDuration, effectiveTransitionSec } = buildSchedule(
    segments,
    transition,
    transitionSec
  );

  // Pre-mix timeline audio offline
  const mixedAudioBuffer = await buildMixedTimelineAudio(scheduled, totalDuration, audioConfig);
  if (signal?.aborted) throw new Error('Exportación cancelada');

  // Pure audio-only fast path: export crisp lossless WAV instantly without video canvas encoding!
  if (allAudioOnly) {
    onProgress?.(0.85, 'Codificando archivo WAV...');
    let finalBuffer = mixedAudioBuffer;
    if (!finalBuffer) {
      const sampleRate = 44100;
      const offline = new OfflineAudioContext(
        2,
        Math.max(1, Math.ceil(totalDuration * sampleRate)),
        sampleRate
      );
      finalBuffer = await offline.startRendering();
    }
    const wavBlob = audioBufferToWavBlob(finalBuffer);
    const stem = stripExt(outputBasename);
    onProgress?.(1, '¡Audio listo!');
    return {
      blob: wavBlob,
      filename: `${stem}.wav`,
      mimeType: 'audio/wav',
      isAudioOnly: true,
    };
  }

  // Determine clean output resolution (cap at 1280px max dimension for smooth browser encoding)
  const firstClip = scheduled[0].clip;
  const maxDim = 1280;
  const scale = Math.min(1, maxDim / Math.max(1, firstClip.width, firstClip.height));
  const outW = Math.max(2, Math.round((firstClip.width * scale) / 2) * 2);
  const outH = Math.max(2, Math.round((firstClip.height * scale) / 2) * 2);

  onProgress?.(0.12, 'Cargando vídeos en el lienzo de renderizado...');

  // Create one hidden <video> element per unique clip URL
  const uniqueUrls = Array.from(new Set(scheduled.map((s) => s.clip.url)));
  const videoByUrl = new Map<string, HTMLVideoElement>();
  try {
    for (const url of uniqueUrls) {
      if (signal?.aborted) throw new Error('Exportación cancelada');
      const v = await createHiddenPlayableVideo(url);
      videoByUrl.set(url, v);
    }

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, outW, outH);

    const canvasStream = canvas.captureStream(30);
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const liveAudioCtx = new AudioCtx();
    const audioDest = liveAudioCtx.createMediaStreamDestination();
    let audioSrc: AudioBufferSourceNode | null = null;

    if (mixedAudioBuffer) {
      audioSrc = liveAudioCtx.createBufferSource();
      audioSrc.buffer = mixedAudioBuffer;
      audioSrc.connect(audioDest);
    }

    const tracks = [
      ...canvasStream.getVideoTracks(),
      ...(mixedAudioBuffer ? audioDest.stream.getAudioTracks() : []),
    ];
    const combinedStream = new MediaStream(tracks);

    const { mimeType, ext } = pickSupportedVideoMime();
    const recorder = new MediaRecorder(
      combinedStream,
      mimeType ? { mimeType, videoBitsPerSecond: 4_500_000 } : { videoBitsPerSecond: 4_500_000 }
    );
    const chunks: BlobPart[] = [];
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    const donePromise = new Promise<Blob>((resolve, reject) => {
      recorder.onstop = () => {
        resolve(new Blob(chunks, { type: mimeType || 'video/webm' }));
      };
      recorder.onerror = () => reject(new Error('Error durante la grabación del vídeo exportado.'));
    });

    // Seek first segment to its start position before starting recording
    const firstSeg = scheduled[0];
    const firstVid = videoByUrl.get(firstSeg.clip.url)!;
    firstVid.currentTime = firstSeg.clipStart;
    await new Promise<void>((res) => {
      const t = window.setTimeout(res, 600);
      firstVid.addEventListener(
        'seeked',
        () => {
          window.clearTimeout(t);
          res();
        },
        { once: true }
      );
    });

    recorder.start(250);
    const startWall = performance.now();
    if (audioSrc) {
      await liveAudioCtx.resume().catch(() => undefined);
      audioSrc.start(0);
    }

    const activePlaying = new Set<HTMLVideoElement>();

    await new Promise<void>((resolve, reject) => {
      const tick = () => {
        if (signal?.aborted) {
          try {
            recorder.stop();
          } catch {
            // ignore
          }
          reject(new Error('Exportación cancelada'));
          return;
        }

        const elapsed = (performance.now() - startWall) / 1000;
        if (elapsed >= totalDuration) {
          onProgress?.(0.98, 'Finalizando archivo de vídeo...');
          resolve();
          return;
        }

        onProgress?.(
          0.15 + 0.82 * (elapsed / totalDuration),
          `Renderizando vídeo (${elapsed.toFixed(1)}s / ${totalDuration.toFixed(1)}s)...`
        );

        // Find active segments at `elapsed`
        const active = scheduled.filter(
          (s) => elapsed >= s.timelineStart && elapsed <= s.timelineEnd + 0.04
        );

        // Pause videos that are no longer active
        const neededVideos = new Set(active.map((s) => videoByUrl.get(s.clip.url)!));
        for (const pv of activePlaying) {
          if (!neededVideos.has(pv)) {
            pv.pause();
            activePlaying.delete(pv);
          }
        }

        // Sync & play active videos
        for (const seg of active) {
          const v = videoByUrl.get(seg.clip.url)!;
          const targetClipTime = Math.min(
            seg.clipEnd,
            seg.clipStart + Math.max(0, elapsed - seg.timelineStart)
          );
          if (Math.abs(v.currentTime - targetClipTime) > 0.22) {
            try {
              v.currentTime = targetClipTime;
            } catch {
              // ignore
            }
          }
          if (v.paused) {
            void v.play().catch(() => undefined);
            activePlaying.add(v);
          }
        }

        // Draw current frame(s) + transition effect
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, outW, outH);

        if (active.length === 1) {
          const v = videoByUrl.get(active[0].clip.url)!;
          if (v.readyState >= 2) {
            ctx.globalAlpha = 1;
            drawCoverContained(ctx, v, outW, outH, 0);
          }
        } else if (active.length >= 2) {
          const prevSeg = active[0];
          const nextSeg = active[1];
          const vPrev = videoByUrl.get(prevSeg.clip.url)!;
          const vNext = videoByUrl.get(nextSeg.clip.url)!;
          const overlapDur = Math.max(
            0.05,
            Math.min(effectiveTransitionSec || 0.5, prevSeg.timelineEnd - nextSeg.timelineStart)
          );
          const tProg = Math.max(0, Math.min(1, (elapsed - nextSeg.timelineStart) / overlapDur));

          if (transition === 'crossfade') {
            if (vPrev.readyState >= 2) {
              ctx.globalAlpha = 1 - tProg;
              drawCoverContained(ctx, vPrev, outW, outH, 0);
            }
            if (vNext.readyState >= 2) {
              ctx.globalAlpha = tProg;
              drawCoverContained(ctx, vNext, outW, outH, 0);
            }
            ctx.globalAlpha = 1;
          } else if (transition === 'dip_black') {
            if (tProg < 0.5) {
              if (vPrev.readyState >= 2) {
                ctx.globalAlpha = 1 - tProg * 2;
                drawCoverContained(ctx, vPrev, outW, outH, 0);
              }
            } else if (vNext.readyState >= 2) {
              ctx.globalAlpha = (tProg - 0.5) * 2;
              drawCoverContained(ctx, vNext, outW, outH, 0);
            }
            ctx.globalAlpha = 1;
          } else if (transition === 'slide_left') {
            const ease = tProg < 0.5 ? 2 * tProg * tProg : 1 - Math.pow(-2 * tProg + 2, 2) / 2;
            if (vPrev.readyState >= 2) {
              drawCoverContained(ctx, vPrev, outW, outH, -ease * outW);
            }
            if (vNext.readyState >= 2) {
              drawCoverContained(ctx, vNext, outW, outH, (1 - ease) * outW);
            }
          } else {
            const v = tProg < 0.5 ? vPrev : vNext;
            if (v.readyState >= 2) {
              drawCoverContained(ctx, v, outW, outH, 0);
            }
          }
        }

        window.requestAnimationFrame(tick);
      };

      window.requestAnimationFrame(tick);
    });

    for (const v of activePlaying) v.pause();
    if (audioSrc) {
      try {
        audioSrc.stop();
      } catch {
        // ignore
      }
    }
    if (recorder.state !== 'inactive') {
      recorder.stop();
    }
    const finalBlob = await donePromise;
    await liveAudioCtx.close().catch(() => undefined);

    const stem = stripExt(outputBasename);
    onProgress?.(1, '¡Vídeo listo!');
    return {
      blob: finalBlob,
      filename: `${stem}.${ext}`,
      mimeType: mimeType || 'video/webm',
    };
  } finally {
    for (const v of videoByUrl.values()) {
      v.pause();
      v.removeAttribute('src');
      v.load();
      v.remove();
    }
  }
}
