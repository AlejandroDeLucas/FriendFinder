/**
 * 100% client-side AI/DSP Audio Source Separation & Multi-Voice Diarization Engine
 *
 * Uses radix-2 STFT (Overlap-Add, N=2048, hop=512, Hann window), Mid/Side stereo
 * decomposition, adaptive spectral noise-floor estimation, and acoustic speaker
 * clustering (pitch F0 + 12-band timbre MFCC-like vectors) to separate any audio into:
 *   1. Individual detected voices (Voz 1, Voz 2, ...) with active time intervals
 *   2. Instruments / Music
 *   3. Background Noise / Ambience
 */

import { audioBufferToWavBlob } from './videoEditor';

export type StemKind = 'voice' | 'music' | 'noise';

export interface VoiceSegment {
  startSec: number;
  endSec: number;
  speakerIndex: number; // 0-based
}

export interface SeparatedStem {
  id: string;
  kind: StemKind;
  label: string;
  subtitle: string;
  color: string;
  speakerIndex?: number;
  pitchHz?: number;
  speakingSec?: number;
  segments?: Array<{ startSec: number; endSec: number }>;
  channels: Float32Array[];
  sampleRate: number;
  blob: Blob;
  url: string;
  filename: string;
  peaks: number[];
}

export interface AudioSeparationResult {
  durationSec: number;
  sampleRate: number;
  numVoicesDetected: number;
  stems: SeparatedStem[];
  timelineSegments: VoiceSegment[];
}

const VOICE_COLORS = [
  '#3b82f6', // blue
  '#ec4899', // pink
  '#f59e0b', // amber
  '#10b981', // emerald
  '#8b5cf6', // violet
  '#06b6d4', // cyan
];

function yieldToMain(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function sanitizeStemName(base: string): string {
  return (
    base
      .replace(/\.[^.]+$/, '')
      .replace(/[^a-zA-Z0-9áéíóúÁÉÍÓÚñÑ _-]+/g, '')
      .trim()
      .replace(/\s+/g, '_')
      .slice(0, 48) || 'audio'
  );
}

/** Encode Float32Array channel arrays into a 16-bit PCM WAV Blob. */
export function floatChannelsToWavBlob(channels: Float32Array[], sampleRate: number): Blob {
  const numChannels = Math.min(2, Math.max(1, channels.length));
  const length = channels[0]?.length || 0;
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
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < length; i++) {
    for (let c = 0; c < numChannels; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i] || 0));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
  }

  return new Blob([arrayBuffer], { type: 'audio/wav' });
}

function computePeaksFromFloat(ch: Float32Array, bars = 48): number[] {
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
  return peaks.map((p) => Math.max(0.06, Math.round((p / maxVal) * 100) / 100));
}

// ---------- In-place Radix-2 Cooley-Tukey FFT ----------
function buildBitReversal(n: number): Uint32Array {
  const rev = new Uint32Array(n);
  const bits = Math.round(Math.log2(n));
  for (let i = 0; i < n; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = r;
  }
  return rev;
}

function fftInPlace(
  re: Float32Array,
  im: Float32Array,
  inverse: boolean,
  bitRev: Uint32Array
): void {
  const n = re.length;
  for (let i = 0; i < n; i++) {
    const j = bitRev[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (sign * 2 * Math.PI) / len;
    const wLenRe = Math.cos(angle);
    const wLenIm = Math.sin(angle);

    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextWRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextWRe;
      }
    }
  }

  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i++) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

// ---------- Pitch (F0) & Acoustic Speaker Features ----------
function estimatePitchHz(samples: Float32Array, sampleRate: number): number | null {
  const n = samples.length;
  if (n < 512) return null;

  // Compute RMS energy
  let energy = 0;
  for (let i = 0; i < n; i++) energy += samples[i] * samples[i];
  if (energy / n < 1e-5) return null;

  const minLag = Math.max(20, Math.floor(sampleRate / 420)); // 420 Hz max
  const maxLag = Math.min(n >> 1, Math.floor(sampleRate / 75)); // 75 Hz min
  if (maxLag <= minLag) return null;

  let bestLag = -1;
  let bestCorr = 0;

  for (let lag = minLag; lag <= maxLag; lag += 2) {
    let sum = 0;
    let normA = 0;
    let normB = 0;
    const limit = n - lag;
    for (let i = 0; i < limit; i += 2) {
      const a = samples[i];
      const b = samples[i + lag];
      sum += a * b;
      normA += a * a;
      normB += b * b;
    }
    const denom = Math.sqrt(normA * normB) + 1e-9;
    const corr = sum / denom;
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }

  if (bestLag <= 0 || bestCorr < 0.32) return null;
  return sampleRate / bestLag;
}

interface SpeechChunk {
  startSample: number;
  endSample: number;
  startSec: number;
  endSec: number;
  pitchHz: number;
  timbre: Float32Array; // 12-band normalized log energy
}

function extractSpeakerFeatures(
  mono: Float32Array,
  sampleRate: number,
  startSample: number,
  endSample: number,
  fftSize: number,
  hann: Float32Array,
  bitRev: Uint32Array
): { pitchHz: number; timbre: Float32Array } {
  const len = endSample - startSample;
  // Median pitch across up to 5 sub-windows
  const pitchSamples: number[] = [];
  const winLen = Math.min(len, Math.floor(sampleRate * 0.06)); // 60 ms
  const step = Math.max(1, Math.floor((len - winLen) / 5));
  for (let pos = startSample; pos + winLen <= endSample && pitchSamples.length < 6; pos += step) {
    const sub = mono.subarray(pos, pos + winLen);
    const f0 = estimatePitchHz(sub, sampleRate);
    if (f0 && f0 >= 75 && f0 <= 420) {
      pitchSamples.push(f0);
    }
  }
  pitchSamples.sort((a, b) => a - b);
  const medianPitch =
    pitchSamples.length > 0 ? pitchSamples[Math.floor(pitchSamples.length / 2)] : 155;

  // 12 logarithmic frequency bands between 100 Hz and 4200 Hz
  const numBands = 12;
  const bandEdges: number[] = [];
  const minLog = Math.log(100);
  const maxLog = Math.log(Math.min(4200, sampleRate / 2 - 100));
  for (let b = 0; b <= numBands; b++) {
    const freq = Math.exp(minLog + (b / numBands) * (maxLog - minLog));
    bandEdges.push(Math.max(1, Math.min((fftSize >> 1) - 1, Math.round((freq * fftSize) / sampleRate))));
  }

  const timbre = new Float32Array(numBands);
  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);
  const specStep = Math.max(fftSize >> 1, Math.floor(len / 8));
  let frameCount = 0;

  for (let pos = startSample; pos + fftSize <= endSample && frameCount < 10; pos += specStep) {
    for (let i = 0; i < fftSize; i++) {
      re[i] = mono[pos + i] * hann[i];
      im[i] = 0;
    }
    fftInPlace(re, im, false, bitRev);
    for (let b = 0; b < numBands; b++) {
      let bandEnergy = 0;
      const lo = bandEdges[b];
      const hi = Math.max(lo + 1, bandEdges[b + 1]);
      for (let k = lo; k < hi; k++) {
        bandEnergy += re[k] * re[k] + im[k] * im[k];
      }
      timbre[b] += Math.log1p(bandEnergy / (hi - lo));
    }
    frameCount++;
  }

  if (frameCount > 0) {
    let mean = 0;
    for (let b = 0; b < numBands; b++) {
      timbre[b] /= frameCount;
      mean += timbre[b];
    }
    mean /= numBands;
    let norm = 0;
    for (let b = 0; b < numBands; b++) {
      timbre[b] -= mean;
      norm += timbre[b] * timbre[b];
    }
    norm = Math.sqrt(norm) + 1e-8;
    for (let b = 0; b < numBands; b++) {
      timbre[b] /= norm;
    }
  }

  return { pitchHz: medianPitch, timbre };
}

function speakerDistance(a: SpeechChunk, b: SpeechChunk): number {
  // Cosine distance on normalized timbre (0..2) + pitch semitone difference
  let dot = 0;
  for (let i = 0; i < a.timbre.length; i++) {
    dot += a.timbre[i] * b.timbre[i];
  }
  const timbreDist = 1 - Math.max(-1, Math.min(1, dot)); // 0..2
  const semitoneDiff = Math.abs(12 * Math.log2(Math.max(60, a.pitchHz) / Math.max(60, b.pitchHz)));
  const pitchDist = Math.min(2.0, semitoneDiff / 5.0); // ~5 semitones = 1.0
  return 0.55 * timbreDist + 0.45 * pitchDist;
}

function describeVoicePitch(pitchHz: number): string {
  if (pitchHz < 135) return `Tono grave (~${Math.round(pitchHz)} Hz)`;
  if (pitchHz < 185) return `Tono medio (~${Math.round(pitchHz)} Hz)`;
  return `Tono agudo (~${Math.round(pitchHz)} Hz)`;
}

function diarizeVoices(
  voiceMono: Float32Array,
  sampleRate: number,
  fftSize: number,
  hann: Float32Array,
  bitRev: Uint32Array
): { segments: VoiceSegment[]; speakerPitches: number[] } {
  const frameLen = Math.max(128, Math.floor(sampleRate * 0.03)); // 30 ms VAD frames
  const numFrames = Math.floor(voiceMono.length / frameLen);
  if (numFrames < 4) return { segments: [], speakerPitches: [] };

  const rms = new Float32Array(numFrames);
  const sortedRms: number[] = [];
  for (let f = 0; f < numFrames; f++) {
    let sum = 0;
    const base = f * frameLen;
    for (let i = 0; i < frameLen; i++) {
      const s = voiceMono[base + i];
      sum += s * s;
    }
    const r = Math.sqrt(sum / frameLen);
    rms[f] = r;
    sortedRms.push(r);
  }
  sortedRms.sort((a, b) => a - b);
  const floor = sortedRms[Math.floor(sortedRms.length * 0.2)] || 0;
  const peak = sortedRms[Math.floor(sortedRms.length * 0.96)] || 0;
  if (peak < 0.008) {
    return { segments: [], speakerPitches: [] };
  }

  const threshold = Math.max(0.01, floor * 2.2 + (peak - floor) * 0.14);

  // Build active speech intervals
  const rawIntervals: Array<{ startF: number; endF: number }> = [];
  let inSpeech = false;
  let startF = 0;
  for (let f = 0; f < numFrames; f++) {
    if (rms[f] >= threshold && !inSpeech) {
      inSpeech = true;
      startF = f;
    } else if (rms[f] < threshold * 0.7 && inSpeech) {
      inSpeech = false;
      rawIntervals.push({ startF, endF: f });
    }
  }
  if (inSpeech) {
    rawIntervals.push({ startF, endF: numFrames });
  }

  // Merge small pauses (< 0.30s) and discard tiny blips (< 0.22s)
  const mergeGapFrames = Math.round(0.3 / 0.03);
  const minSpeechFrames = Math.round(0.22 / 0.03);
  const merged: Array<{ startF: number; endF: number }> = [];
  for (const iv of rawIntervals) {
    if (merged.length > 0 && iv.startF - merged[merged.length - 1].endF <= mergeGapFrames) {
      merged[merged.length - 1].endF = iv.endF;
    } else {
      merged.push({ ...iv });
    }
  }
  const validIntervals = merged.filter((iv) => iv.endF - iv.startF >= minSpeechFrames);
  if (validIntervals.length === 0) {
    return { segments: [], speakerPitches: [] };
  }

  // Sub-chunk long intervals (~2.4s max) so back-and-forth speakers can be separated
  const maxChunkFrames = Math.round(2.4 / 0.03);
  const chunks: SpeechChunk[] = [];
  for (const iv of validIntervals) {
    let cursor = iv.startF;
    while (cursor < iv.endF) {
      const end = Math.min(iv.endF, cursor + maxChunkFrames);
      if (iv.endF - end < minSpeechFrames) {
        // Absorb small tail into current chunk
        const startSample = cursor * frameLen;
        const endSample = Math.min(voiceMono.length, iv.endF * frameLen);
        const feat = extractSpeakerFeatures(
          voiceMono,
          sampleRate,
          startSample,
          endSample,
          fftSize,
          hann,
          bitRev
        );
        chunks.push({
          startSample,
          endSample,
          startSec: startSample / sampleRate,
          endSec: endSample / sampleRate,
          ...feat,
        });
        break;
      }
      const startSample = cursor * frameLen;
      const endSample = Math.min(voiceMono.length, end * frameLen);
      const feat = extractSpeakerFeatures(
        voiceMono,
        sampleRate,
        startSample,
        endSample,
        fftSize,
        hann,
        bitRev
      );
      chunks.push({
        startSample,
        endSample,
        startSec: startSample / sampleRate,
        endSec: endSample / sampleRate,
        ...feat,
      });
      cursor = end;
    }
  }

  if (chunks.length === 1) {
    return {
      segments: [{ startSec: chunks[0].startSec, endSec: chunks[0].endSec, speakerIndex: 0 }],
      speakerPitches: [chunks[0].pitchHz],
    };
  }

  // Agglomerative average-link clustering of speech chunks into speakers
  const clusters: number[][] = chunks.map((_, i) => [i]);
  const MERGE_THRESHOLD = 0.62;
  const MAX_SPEAKERS = 6;

  while (clusters.length > 1) {
    let bestI = -1;
    let bestJ = -1;
    let bestDist = Infinity;

    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        let sumDist = 0;
        let pairs = 0;
        for (const ci of clusters[i]) {
          for (const cj of clusters[j]) {
            sumDist += speakerDistance(chunks[ci], chunks[cj]);
            pairs++;
          }
        }
        const avgDist = sumDist / Math.max(1, pairs);
        if (avgDist < bestDist) {
          bestDist = avgDist;
          bestI = i;
          bestJ = j;
        }
      }
    }

    if (bestDist > MERGE_THRESHOLD && clusters.length <= MAX_SPEAKERS) {
      break;
    }
    if (bestI < 0 || bestJ < 0) break;
    clusters[bestI] = [...clusters[bestI], ...clusters[bestJ]];
    clusters.splice(bestJ, 1);
  }

  // Order speakers by total speaking duration (descending) so Voz 1 is the main speaker
  const clusterStats = clusters.map((idxs) => {
    const totalSec = idxs.reduce((acc, idx) => acc + (chunks[idx].endSec - chunks[idx].startSec), 0);
    const pitches = idxs.map((idx) => chunks[idx].pitchHz).sort((a, b) => a - b);
    const medianPitch = pitches[Math.floor(pitches.length / 2)] || 155;
    return { idxs, totalSec, medianPitch };
  });
  clusterStats.sort((a, b) => b.totalSec - a.totalSec);

  const chunkSpeaker = new Int32Array(chunks.length);
  const speakerPitches: number[] = [];
  clusterStats.forEach((cl, spIdx) => {
    speakerPitches.push(cl.medianPitch);
    for (const idx of cl.idxs) {
      chunkSpeaker[idx] = spIdx;
    }
  });

  // Merge adjacent segments of the same speaker
  const segments: VoiceSegment[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const seg: VoiceSegment = {
      startSec: chunks[i].startSec,
      endSec: chunks[i].endSec,
      speakerIndex: chunkSpeaker[i],
    };
    const prev = segments[segments.length - 1];
    if (prev && prev.speakerIndex === seg.speakerIndex && seg.startSec - prev.endSec <= 0.35) {
      prev.endSec = seg.endSec;
    } else {
      segments.push(seg);
    }
  }

  return { segments, speakerPitches };
}

/**
 * Separate a video or audio URL into individual detected voices, instruments/music,
 * and background noise using client-side STFT spectral separation + speaker diarization.
 */
export async function separateAudioSources(
  mediaUrl: string,
  baseFilename: string,
  onProgress?: (fraction: number, step: string) => void
): Promise<AudioSeparationResult> {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('Este navegador no soporta Web Audio API para separar pistas.');
  }

  onProgress?.(0.05, 'Decodificando pista de audio...');
  const ctx = new AudioCtx();
  let decoded: AudioBuffer;
  try {
    const resp = await fetch(mediaUrl);
    if (!resp.ok) throw new Error(`No se pudo leer el audio (HTTP ${resp.status})`);
    const arr = await resp.arrayBuffer();
    decoded = await ctx.decodeAudioData(arr);
  } catch (err) {
    throw new Error(
      err instanceof Error
        ? `No se pudo decodificar el audio: ${err.message}`
        : 'Este vídeo no contiene pista de audio decodificable.'
    );
  } finally {
    await ctx.close().catch(() => {});
  }

  const sampleRate = decoded.sampleRate;
  const length = decoded.length;
  const durationSec = decoded.duration;
  const isStereo = decoded.numberOfChannels >= 2;
  const leftIn = decoded.getChannelData(0);
  const rightIn = isStereo ? decoded.getChannelData(1) : leftIn;

  // STFT parameters (75% overlap Hann -> clean COLA reconstruction)
  const fftSize = 2048;
  const hopSize = 512;
  const halfBins = (fftSize >> 1) + 1;
  const hann = new Float32Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / fftSize));
  }
  const bitRev = buildBitReversal(fftSize);
  const numFrames = Math.max(1, Math.ceil((length - fftSize) / hopSize) + 1);

  // Pass 1: Estimate per-bin stationary noise floor across up to 160 sampled frames
  onProgress?.(0.14, 'Estimando perfil de ruido de fondo...');
  const sampleStride = Math.max(1, Math.floor(numFrames / 160));
  const sampledMagCols: Float32Array[] = [];
  const tmpRe = new Float32Array(fftSize);
  const tmpIm = new Float32Array(fftSize);

  for (let f = 0; f < numFrames; f += sampleStride) {
    const start = f * hopSize;
    for (let i = 0; i < fftSize; i++) {
      const idx = start + i;
      const monoVal = idx < length ? 0.5 * (leftIn[idx] + rightIn[idx]) : 0;
      tmpRe[i] = monoVal * hann[i];
      tmpIm[i] = 0;
    }
    fftInPlace(tmpRe, tmpIm, false, bitRev);
    const mags = new Float32Array(halfBins);
    for (let k = 0; k < halfBins; k++) {
      mags[k] = Math.hypot(tmpRe[k], tmpIm[k]);
    }
    sampledMagCols.push(mags);
    if (sampledMagCols.length % 40 === 0) await yieldToMain();
  }

  const noiseFloor = new Float32Array(halfBins);
  const colScratch = new Float32Array(sampledMagCols.length);
  const p20Idx = Math.max(0, Math.floor(sampledMagCols.length * 0.18));
  for (let k = 0; k < halfBins; k++) {
    for (let c = 0; c < sampledMagCols.length; c++) {
      colScratch[c] = sampledMagCols[c][k];
    }
    colScratch.sort();
    noiseFloor[k] = colScratch[p20Idx] || 0;
  }

  // Frequency weights for vocal band (smooth ramp 85 Hz -> 160 Hz ... 3600 Hz -> 5200 Hz)
  const vocalBandWeight = new Float32Array(halfBins);
  for (let k = 0; k < halfBins; k++) {
    const freq = (k * sampleRate) / fftSize;
    let w = 0;
    if (freq >= 85 && freq <= 5200) {
      if (freq < 160) {
        w = (freq - 85) / (160 - 85);
      } else if (freq <= 3400) {
        w = 1;
      } else {
        w = 1 - (freq - 3400) / (5200 - 3400);
      }
    }
    vocalBandWeight[k] = Math.max(0, Math.min(1, w));
  }

  // Output buffers (stereo if input stereo, else mono)
  const outChCount = isStereo ? 2 : 1;
  const voiceOut = Array.from({ length: outChCount }, () => new Float32Array(length));
  const musicOut = Array.from({ length: outChCount }, () => new Float32Array(length));
  const noiseOut = Array.from({ length: outChCount }, () => new Float32Array(length));
  const normWeight = new Float32Array(length);

  // Reusable FFT buffers
  const midRe = new Float32Array(fftSize);
  const midIm = new Float32Array(fftSize);
  const sideRe = new Float32Array(fftSize);
  const sideIm = new Float32Array(fftSize);

  const vRe = new Float32Array(fftSize);
  const vIm = new Float32Array(fftSize);
  const mMidRe = new Float32Array(fftSize);
  const mMidIm = new Float32Array(fftSize);
  const nRe = new Float32Array(fftSize);
  const nIm = new Float32Array(fftSize);

  // Pass 2: Full STFT separation (Voices + Music/Instruments + Background Noise)
  onProgress?.(0.24, 'Separando voces, instrumentos y ruido de fondo...');
  for (let f = 0; f < numFrames; f++) {
    const start = f * hopSize;
    for (let i = 0; i < fftSize; i++) {
      const idx = start + i;
      const w = hann[i];
      if (idx < length) {
        const l = leftIn[idx];
        const r = rightIn[idx];
        midRe[i] = 0.5 * (l + r) * w;
        sideRe[i] = isStereo ? 0.5 * (l - r) * w : 0;
      } else {
        midRe[i] = 0;
        sideRe[i] = 0;
      }
      midIm[i] = 0;
      sideIm[i] = 0;
    }

    fftInPlace(midRe, midIm, false, bitRev);
    if (isStereo) {
      fftInPlace(sideRe, sideIm, false, bitRev);
    }

    for (let k = 0; k < halfBins; k++) {
      const mReVal = midRe[k];
      const mImVal = midIm[k];
      const midMag2 = mReVal * mReVal + mImVal * mImVal + 1e-12;
      const sideMag2 = isStereo ? sideRe[k] * sideRe[k] + sideIm[k] * sideIm[k] : 0;

      // 1. Noise soft mask (Wiener filter against stationary spectral floor)
      const nf = noiseFloor[k] * 1.35;
      const nf2 = nf * nf;
      const noiseMask = Math.min(0.95, nf2 / (midMag2 + nf2));
      const cleanMask = 1 - noiseMask;

      // 2. Voice vs Music soft mask on the clean Mid component
      // Center-panned energy in vocal band goes to Voice; wide stereo & out-of-band go to Music
      const centerRatio = isStereo ? midMag2 / (midMag2 + sideMag2 * 1.45 + 1e-12) : 0.85;
      const voiceMask = cleanMask * vocalBandWeight[k] * Math.pow(centerRatio, 1.35);
      const musicMidMask = Math.max(0, cleanMask - voiceMask);

      vRe[k] = mReVal * voiceMask;
      vIm[k] = mImVal * voiceMask;
      mMidRe[k] = mReVal * musicMidMask;
      mMidIm[k] = mImVal * musicMidMask;
      nRe[k] = mReVal * noiseMask;
      nIm[k] = mImVal * noiseMask;

      if (k > 0 && k < halfBins - 1) {
        const mirror = fftSize - k;
        vRe[mirror] = vRe[k];
        vIm[mirror] = -vIm[k];
        mMidRe[mirror] = mMidRe[k];
        mMidIm[mirror] = -mMidIm[k];
        nRe[mirror] = nRe[k];
        nIm[mirror] = -nIm[k];
      }
    }

    fftInPlace(vRe, vIm, true, bitRev);
    fftInPlace(mMidRe, mMidIm, true, bitRev);
    fftInPlace(nRe, nIm, true, bitRev);
    if (isStereo) {
      // Side channel goes cleanly into Instruments/Music (with slight noise attenuation)
      for (let k = 0; k < halfBins; k++) {
        const sMag2 = sideRe[k] * sideRe[k] + sideIm[k] * sideIm[k] + 1e-12;
        const nf2 = (noiseFloor[k] * 0.8) ** 2;
        const keep = 1 - Math.min(0.7, nf2 / (sMag2 + nf2));
        sideRe[k] *= keep;
        sideIm[k] *= keep;
        if (k > 0 && k < halfBins - 1) {
          const mirror = fftSize - k;
          sideRe[mirror] = sideRe[k];
          sideIm[mirror] = -sideIm[k];
        }
      }
      fftInPlace(sideRe, sideIm, true, bitRev);
    }

    for (let i = 0; i < fftSize; i++) {
      const idx = start + i;
      if (idx >= length) break;
      const w = hann[i];
      normWeight[idx] += w * w;
      const vSample = vRe[i] * w;
      const mSample = mMidRe[i] * w;
      const nSample = nRe[i] * w;
      const sSample = isStereo ? sideRe[i] * w : 0;

      if (isStereo) {
        voiceOut[0][idx] += vSample;
        voiceOut[1][idx] += vSample;
        musicOut[0][idx] += mSample + sSample;
        musicOut[1][idx] += mSample - sSample;
        noiseOut[0][idx] += nSample;
        noiseOut[1][idx] += nSample;
      } else {
        voiceOut[0][idx] += vSample;
        musicOut[0][idx] += mSample;
        noiseOut[0][idx] += nSample;
      }
    }

    if (f % 140 === 0) {
      const frac = 0.24 + (f / numFrames) * 0.5;
      onProgress?.(frac, 'Separando voces, instrumentos y ruido de fondo...');
      await yieldToMain();
    }
  }

  // Normalize overlap-add weights
  for (let i = 0; i < length; i++) {
    const inv = normWeight[i] > 1e-6 ? 1 / normWeight[i] : 1;
    for (let c = 0; c < outChCount; c++) {
      voiceOut[c][i] *= inv;
      musicOut[c][i] *= inv;
      noiseOut[c][i] *= inv;
    }
  }

  // Pass 3: Detect how many distinct voices exist and build one isolated stem per voice
  onProgress?.(0.78, 'Detectando cuántas voces distintas hay...');
  await yieldToMain();

  const { segments, speakerPitches } = diarizeVoices(
    voiceOut[0],
    sampleRate,
    fftSize,
    hann,
    bitRev
  );

  const safeBase = sanitizeStemName(baseFilename);
  const stems: SeparatedStem[] = [];

  if (speakerPitches.length > 0) {
    onProgress?.(0.88, `Aislando ${speakerPitches.length} voz(ces) individuales...`);
    const fadeSamples = Math.max(16, Math.floor(sampleRate * 0.025)); // 25 ms smooth fade

    for (let spIdx = 0; spIdx < speakerPitches.length; spIdx++) {
      const spSegments = segments.filter((s) => s.speakerIndex === spIdx);
      const spChannels = Array.from({ length: outChCount }, () => new Float32Array(length));
      let speakingSec = 0;

      for (const seg of spSegments) {
        speakingSec += seg.endSec - seg.startSec;
        const startS = Math.max(0, Math.floor(seg.startSec * sampleRate));
        const endS = Math.min(length, Math.ceil(seg.endSec * sampleRate));
        const segLen = endS - startS;
        const fLen = Math.min(fadeSamples, Math.floor(segLen / 3));

        for (let i = startS; i < endS; i++) {
          let gain = 1;
          if (i - startS < fLen) {
            gain = 0.5 * (1 - Math.cos((Math.PI * (i - startS)) / fLen));
          } else if (endS - i < fLen) {
            gain = 0.5 * (1 - Math.cos((Math.PI * (endS - i)) / fLen));
          }
          for (let c = 0; c < outChCount; c++) {
            spChannels[c][i] = voiceOut[c][i] * gain;
          }
        }
      }

      const blob = floatChannelsToWavBlob(spChannels, sampleRate);
      const url = URL.createObjectURL(blob);
      const pitchHz = speakerPitches[spIdx];
      stems.push({
        id: `voice_${spIdx + 1}`,
        kind: 'voice',
        label: `Voz ${spIdx + 1}`,
        subtitle: `${describeVoicePitch(pitchHz)} · ${speakingSec.toFixed(1)}s hablando`,
        color: VOICE_COLORS[spIdx % VOICE_COLORS.length],
        speakerIndex: spIdx,
        pitchHz,
        speakingSec,
        segments: spSegments.map((s) => ({ startSec: s.startSec, endSec: s.endSec })),
        channels: spChannels,
        sampleRate,
        blob,
        url,
        filename: `${safeBase}_voz_${spIdx + 1}.wav`,
        peaks: computePeaksFromFloat(spChannels[0]),
      });
      await yieldToMain();
    }
  } else {
    // No distinct speech segments detected; still provide the general vocal-band stem
    const blob = floatChannelsToWavBlob(voiceOut, sampleRate);
    stems.push({
      id: 'voice_all',
      kind: 'voice',
      label: 'Voces (banda vocal)',
      subtitle: 'No se detectaron turnos claros de habla',
      color: VOICE_COLORS[0],
      channels: voiceOut,
      sampleRate,
      blob,
      url: URL.createObjectURL(blob),
      filename: `${safeBase}_voces.wav`,
      peaks: computePeaksFromFloat(voiceOut[0]),
    });
  }

  // Instruments / Music stem
  onProgress?.(0.94, 'Generando pistas de instrumentos y ruido de fondo...');
  const musicBlob = floatChannelsToWavBlob(musicOut, sampleRate);
  stems.push({
    id: 'music',
    kind: 'music',
    label: 'Instrumentos / Música',
    subtitle: 'Acompañamiento estéreo, graves y armonías musicales',
    color: '#14b8a6',
    channels: musicOut,
    sampleRate,
    blob: musicBlob,
    url: URL.createObjectURL(musicBlob),
    filename: `${safeBase}_instrumentos_musica.wav`,
    peaks: computePeaksFromFloat(musicOut[0]),
  });

  // Background Noise / Ambience stem
  const noiseBlob = floatChannelsToWavBlob(noiseOut, sampleRate);
  stems.push({
    id: 'noise',
    kind: 'noise',
    label: 'Ruido de fondo / Ambiente',
    subtitle: 'Viento, zumbido, sala o ruido estacionario',
    color: '#64748b',
    channels: noiseOut,
    sampleRate,
    blob: noiseBlob,
    url: URL.createObjectURL(noiseBlob),
    filename: `${safeBase}_ruido_fondo.wav`,
    peaks: computePeaksFromFloat(noiseOut[0]),
  });

  onProgress?.(1, '¡Separación completada!');
  return {
    durationSec,
    sampleRate,
    numVoicesDetected: speakerPitches.length,
    stems,
    timelineSegments: segments,
  };
}

/**
 * Re-mix separated stems according to per-stem gains (0 = muted, 1 = 100%, 1.5 = 150%)
 * and return a ready-to-play / ready-to-apply WAV Blob.
 */
export function mixSeparatedStems(
  stems: SeparatedStem[],
  gainsById: Record<string, number>,
  baseFilename: string
): { blob: Blob; url: string; filename: string; durationSec: number } {
  if (stems.length === 0) {
    throw new Error('No hay pistas separadas para mezclar.');
  }
  const sampleRate = stems[0].sampleRate;
  const numChannels = stems[0].channels.length;
  const length = stems[0].channels[0].length;
  const out = Array.from({ length: numChannels }, () => new Float32Array(length));

  for (const stem of stems) {
    const g = gainsById[stem.id] ?? 1;
    if (g <= 0.001) continue;
    for (let c = 0; c < numChannels; c++) {
      const src = stem.channels[c] || stem.channels[0];
      const dst = out[c];
      for (let i = 0; i < length; i++) {
        dst[i] += src[i] * g;
      }
    }
  }

  // Soft limiter only if peak exceeds 0.98
  let peak = 0;
  for (let c = 0; c < numChannels; c++) {
    const ch = out[c];
    for (let i = 0; i < length; i++) {
      const a = Math.abs(ch[i]);
      if (a > peak) peak = a;
    }
  }
  if (peak > 0.98) {
    const scale = 0.96 / peak;
    for (let c = 0; c < numChannels; c++) {
      const ch = out[c];
      for (let i = 0; i < length; i++) ch[i] *= scale;
    }
  }

  const blob = floatChannelsToWavBlob(out, sampleRate);
  return {
    blob,
    url: URL.createObjectURL(blob),
    filename: `${sanitizeStemName(baseFilename)}_mezcla_personalizada.wav`,
    durationSec: length / sampleRate,
  };
}

/**
 * Convert a recorded microphone Blob (WebM/MP4/Ogg) into a clean 16-bit WAV Blob
 * when the browser supports decoding it; falls back to the original Blob otherwise.
 */
export async function convertRecordedBlobToWav(
  blob: Blob
): Promise<{ blob: Blob; ext: string; durationSec: number }> {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    return { blob, ext: blob.type.includes('mp4') ? 'm4a' : 'webm', durationSec: 0 };
  }
  const ctx = new AudioCtx();
  try {
    const arr = await blob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arr);
    const wavBlob = audioBufferToWavBlob(decoded);
    return { blob: wavBlob, ext: 'wav', durationSec: decoded.duration };
  } catch {
    return { blob, ext: blob.type.includes('mp4') ? 'm4a' : 'webm', durationSec: 0 };
  } finally {
    await ctx.close().catch(() => {});
  }
}
