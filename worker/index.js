/**
 * FriendFinder Cloudflare Worker
 *
 * Serves the static SPA via env.ASSETS and provides same-origin `/api/edge/*`
 * endpoints so the web app can fetch/download public videos and audio tracks
 * server-side without browser CORS blocks.
 */

const MAX_HTML_BYTES = 1024 * 1024; // 1 MB for metadata scraping
const UPSTREAM_TIMEOUT_MS = 10_000;
const RESOLVER_TIMEOUT_MS = 6_500;

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Public documented Invidious & Piped API instances (tried in parallel with short timeout)
const INVIDIOUS_INSTANCES = [
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://yewtu.be',
  'https://iv.datura.network',
];

const PIPED_INSTANCES = [
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de',
  'https://api.piped.private.coffee',
];

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

/**
 * Validate that a URL is a public http(s) URL (SSRF guard).
 */
export function validatePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('Introduce una URL válida que empiece por https:// o http://');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Solo se permiten URLs con protocolo http:// o https://');
  }

  const host = (parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host === 'localhost.localdomain' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '0.0.0.0' ||
    host === '::1'
  ) {
    throw new Error('No se permiten URLs locales o privadas.');
  }

  // Block private / loopback / link-local IPv4 addresses
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      throw new Error('No se permiten direcciones IP privadas.');
    }
  }

  // Block IPv6 private/link-local ranges
  if (host.includes(':')) {
    if (
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe80') ||
      host === '::' ||
      host === '::1'
    ) {
      throw new Error('No se permiten direcciones IPv6 privadas.');
    }
  }

  return parsed.toString();
}

function sanitizeFilename(title, ext) {
  const cleanTitle = String(title || 'media')
    .replace(/[^a-zA-Z0-9áéíóúÁÉÍÓÚñÑüÜ _-]+/g, '')
    .trim()
    .replace(/\s+/g, '_')
    .slice(0, 72) || 'media';
  const cleanExt = String(ext || 'mp4')
    .replace(/^\./, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '') || 'mp4';
  return `${cleanTitle}.${cleanExt}`;
}

function extFromContentType(contentType, fallback = 'mp4') {
  const ct = String(contentType || '').toLowerCase().split(';')[0].trim();
  const map = {
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'video/x-matroska': 'mkv',
    'audio/mpeg': 'mp3',
    'audio/mp3': 'mp3',
    'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/webm': 'webm',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/ogg': 'ogg',
    'audio/aac': 'aac',
  };
  return map[ct] || fallback;
}

function buildProxyUrl(targetUrl, filename, download = false) {
  const params = new URLSearchParams({ url: targetUrl });
  if (filename) params.set('filename', filename);
  if (download) params.set('download', '1');
  return `/api/edge/proxy?${params.toString()}`;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function extractYouTubeId(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
      const id = u.pathname.replace(/^\//, '').split('/')[0];
      return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
      const v = u.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
      const parts = u.pathname.split('/').filter(Boolean);
      if (['shorts', 'embed', 'live', 'v'].includes(parts[0]) && /^[a-zA-Z0-9_-]{11}$/.test(parts[1] || '')) {
        return parts[1];
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function fetchYouTubeOEmbed(videoId) {
  try {
    const res = await fetchWithTimeout(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`,
      { headers: { 'User-Agent': BROWSER_UA } },
      4000
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function resolveYouTubeFromInvidious(instance, videoId, mode) {
  const res = await fetchWithTimeout(
    `${instance}/api/v1/videos/${videoId}?fields=title,author,lengthSeconds,videoThumbnails,formatStreams,adaptiveFormats`,
    { headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' } },
    RESOLVER_TIMEOUT_MS
  );
  if (!res.ok) throw new Error(`Invidious ${instance} HTTP ${res.status}`);
  const data = await res.json();

  if (mode === 'video') {
    const streams = Array.isArray(data.formatStreams) ? data.formatStreams : [];
    const mp4Streams = streams
      .filter((s) => s?.url && String(s.type || '').includes('video/mp4'))
      .sort((a, b) => (parseInt(b.qualityLabel, 10) || 0) - (parseInt(a.qualityLabel, 10) || 0));
    const chosen = mp4Streams[0] || streams.find((s) => s?.url);
    if (!chosen?.url) throw new Error('No muxed video stream found');
    return {
      streamUrl: chosen.url,
      title: data.title || 'YouTube Video',
      uploader: data.author || 'YouTube',
      durationSec: Number(data.lengthSeconds || 0),
      thumbnail: data.videoThumbnails?.[0]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      ext: extFromContentType(chosen.type, 'mp4'),
      mediaKind: 'video',
    };
  }

  const adaptive = Array.isArray(data.adaptiveFormats) ? data.adaptiveFormats : [];
  const audioStreams = adaptive
    .filter((s) => s?.url && String(s.type || '').startsWith('audio/'))
    .sort((a, b) => {
      const aMp4 = String(a.type || '').includes('audio/mp4') ? 1 : 0;
      const bMp4 = String(b.type || '').includes('audio/mp4') ? 1 : 0;
      if (aMp4 !== bMp4) return bMp4 - aMp4;
      return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
    });
  const chosen = audioStreams[0];
  if (!chosen?.url) throw new Error('No audio stream found');
  return {
    streamUrl: chosen.url,
    title: data.title || 'YouTube Audio',
    uploader: data.author || 'YouTube',
    durationSec: Number(data.lengthSeconds || 0),
    thumbnail: data.videoThumbnails?.[0]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    ext: extFromContentType(chosen.type, 'm4a'),
    mediaKind: 'audio',
  };
}

async function resolveYouTubeFromPiped(instance, videoId, mode) {
  const res = await fetchWithTimeout(
    `${instance}/streams/${videoId}`,
    { headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' } },
    RESOLVER_TIMEOUT_MS
  );
  if (!res.ok) throw new Error(`Piped ${instance} HTTP ${res.status}`);
  const data = await res.json();

  if (mode === 'video') {
    const streams = Array.isArray(data.videoStreams) ? data.videoStreams : [];
    const muxed = streams
      .filter((s) => s?.url && !s.videoOnly)
      .sort((a, b) => {
        const aMp4 = String(a.mimeType || '').includes('mp4') ? 1 : 0;
        const bMp4 = String(b.mimeType || '').includes('mp4') ? 1 : 0;
        if (aMp4 !== bMp4) return bMp4 - aMp4;
        return (Number(b.height) || 0) - (Number(a.height) || 0);
      });
    const chosen = muxed[0];
    if (!chosen?.url) throw new Error('No muxed video stream found');
    return {
      streamUrl: chosen.url,
      title: data.title || 'YouTube Video',
      uploader: data.uploader || 'YouTube',
      durationSec: Number(data.duration || 0),
      thumbnail: data.thumbnailUrl || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      ext: extFromContentType(chosen.mimeType, 'mp4'),
      mediaKind: 'video',
    };
  }

  const audioStreams = (Array.isArray(data.audioStreams) ? data.audioStreams : [])
    .filter((s) => s?.url)
    .sort((a, b) => {
      const aMp4 = String(a.mimeType || '').includes('audio/mp4') ? 1 : 0;
      const bMp4 = String(b.mimeType || '').includes('audio/mp4') ? 1 : 0;
      if (aMp4 !== bMp4) return bMp4 - aMp4;
      return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
    });
  const chosen = audioStreams[0];
  if (!chosen?.url) throw new Error('No audio stream found');
  return {
    streamUrl: chosen.url,
    title: data.title || 'YouTube Audio',
    uploader: data.uploader || 'YouTube',
    durationSec: Number(data.duration || 0),
    thumbnail: data.thumbnailUrl || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    ext: extFromContentType(chosen.mimeType, 'm4a'),
    mediaKind: 'audio',
  };
}

async function resolveYouTube(videoId, mode) {
  const oembedPromise = fetchYouTubeOEmbed(videoId);
  const attempts = [
    ...INVIDIOUS_INSTANCES.map((inst) => resolveYouTubeFromInvidious(inst, videoId, mode)),
    ...PIPED_INSTANCES.map((inst) => resolveYouTubeFromPiped(inst, videoId, mode)),
  ];

  const resolved = await Promise.any(attempts);
  const oembed = await oembedPromise;
  if (oembed) {
    if (!resolved.title || resolved.title.startsWith('YouTube ')) {
      resolved.title = oembed.title || resolved.title;
    }
    if (!resolved.uploader || resolved.uploader === 'YouTube') {
      resolved.uploader = oembed.author_name || resolved.uploader;
    }
    if (!resolved.thumbnail) {
      resolved.thumbnail = oembed.thumbnail_url || null;
    }
  }
  return resolved;
}

async function resolveTikTok(rawUrl, mode) {
  const res = await fetchWithTimeout(
    `https://www.tikwm.com/api/?url=${encodeURIComponent(rawUrl)}&hd=1`,
    { headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' } },
    RESOLVER_TIMEOUT_MS
  );
  if (!res.ok) throw new Error(`TikTok API HTTP ${res.status}`);
  const payload = await res.json();
  const data = payload?.data;
  if (!data) throw new Error('No se encontró el vídeo de TikTok');

  const streamUrl =
    mode === 'audio'
      ? data.music || data.music_info?.play || data.play
      : data.hdplay || data.play || data.wmplay;

  if (!streamUrl) throw new Error('No se obtuvo enlace de descarga de TikTok');
  const isAudio = mode === 'audio' && Boolean(data.music || data.music_info?.play);

  return {
    streamUrl,
    title: data.title || data.music_info?.title || 'TikTok',
    uploader: data.author?.nickname || data.author?.unique_id || 'TikTok',
    durationSec: Number(data.duration || 0),
    thumbnail: data.cover || data.origin_cover || null,
    ext: isAudio ? 'mp3' : 'mp4',
    mediaKind: isAudio ? 'audio' : 'video',
  };
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function extractMetaContent(html, keys) {
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re1 = new RegExp(
      `<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
      'i'
    );
    const m1 = html.match(re1);
    if (m1?.[1]) return decodeHtmlEntities(m1[1]);

    const re2 = new RegExp(
      `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`,
      'i'
    );
    const m2 = html.match(re2);
    if (m2?.[1]) return decodeHtmlEntities(m2[1]);
  }
  return null;
}

async function resolveDirectOrHtmlPage(rawUrl, mode) {
  // Check if it's already a direct media URL via HEAD (or fallback GET headers)
  const looksDirect = /\.(mp4|webm|mov|m4v|mkv|mp3|wav|m4a|ogg|aac)(\?.*)?$/i.test(rawUrl);
  let headRes = null;
  try {
    headRes = await fetchWithTimeout(
      rawUrl,
      { method: 'HEAD', redirect: 'follow', headers: { 'User-Agent': BROWSER_UA } },
      6000
    );
  } catch {
    headRes = null;
  }

  const headContentType = (headRes?.headers.get('content-type') || '').toLowerCase();
  if (looksDirect || headContentType.startsWith('video/') || headContentType.startsWith('audio/')) {
    const finalUrl = headRes?.url || rawUrl;
    const pathname = new URL(finalUrl).pathname;
    const rawBase = decodeURIComponent(pathname.split('/').pop() || 'media');
    const extMatch = rawBase.match(/\.([a-z0-9]{2,5})$/i);
    const ext = extMatch ? extMatch[1].toLowerCase() : extFromContentType(headContentType, mode === 'audio' ? 'mp3' : 'mp4');
    const isAudio = headContentType.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'ogg', 'aac'].includes(ext);
    const contentLength = Number(headRes?.headers.get('content-length') || 0);

    return {
      streamUrl: finalUrl,
      title: rawBase.replace(/\.[^.]+$/, '') || 'Media',
      uploader: new URL(finalUrl).hostname,
      durationSec: 0,
      thumbnail: null,
      ext,
      fileSize: contentLength,
      mediaKind: isAudio ? 'audio' : 'video',
    };
  }

  // Otherwise inspect HTML page for OpenGraph / Twitter Card / HTML5 <video>/<source>
  const pageRes = await fetchWithTimeout(
    rawUrl,
    { redirect: 'follow', headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,*/*' } },
    8000
  );
  if (!pageRes.ok) {
    throw new Error(`El servidor remoto devolvió HTTP ${pageRes.status}`);
  }

  const pageCt = (pageRes.headers.get('content-type') || '').toLowerCase();
  if (pageCt.startsWith('video/') || pageCt.startsWith('audio/')) {
    const ext = extFromContentType(pageCt, mode === 'audio' ? 'mp3' : 'mp4');
    return {
      streamUrl: pageRes.url || rawUrl,
      title: new URL(rawUrl).hostname,
      uploader: new URL(rawUrl).hostname,
      durationSec: 0,
      thumbnail: null,
      ext,
      fileSize: Number(pageRes.headers.get('content-length') || 0),
      mediaKind: pageCt.startsWith('audio/') ? 'audio' : 'video',
    };
  }

  // Read up to MAX_HTML_BYTES
  const reader = pageRes.body?.getReader();
  let html = '';
  if (reader) {
    const decoder = new TextDecoder();
    let total = 0;
    while (total < MAX_HTML_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      html += decoder.decode(value, { stream: true });
    }
    reader.cancel().catch(() => {});
  } else {
    html = (await pageRes.text()).slice(0, MAX_HTML_BYTES);
  }

  const metaMedia =
    mode === 'audio'
      ? extractMetaContent(html, ['og:audio:secure_url', 'og:audio', 'og:video:secure_url', 'og:video', 'twitter:player:stream'])
      : extractMetaContent(html, ['og:video:secure_url', 'og:video', 'twitter:player:stream', 'og:audio']);

  let mediaUrl = metaMedia;
  if (!mediaUrl) {
    const tagMatch = html.match(/<(?:video|audio|source)[^>]+src=["']([^"']+\.(?:mp4|webm|mov|mp3|m4a|wav|ogg)(?:\?[^"']*)?)["']/i);
    if (tagMatch?.[1]) {
      mediaUrl = decodeHtmlEntities(tagMatch[1]);
    }
  }

  if (!mediaUrl) {
    throw new Error('No se encontró un enlace directo de vídeo o audio en esta página.');
  }

  const absoluteMediaUrl = new URL(mediaUrl, pageRes.url || rawUrl).toString();
  validatePublicUrl(absoluteMediaUrl);

  const title =
    extractMetaContent(html, ['og:title', 'twitter:title']) ||
    (html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] ? decodeHtmlEntities(html.match(/<title[^>]*>([^<]+)<\/title>/i)[1].trim()) : new URL(rawUrl).hostname);
  const thumbnail = extractMetaContent(html, ['og:image', 'twitter:image']);
  const extMatch = new URL(absoluteMediaUrl).pathname.match(/\.([a-z0-9]{2,5})$/i);
  const ext = extMatch ? extMatch[1].toLowerCase() : mode === 'audio' ? 'mp3' : 'mp4';
  const isAudio = ['mp3', 'wav', 'm4a', 'ogg', 'aac'].includes(ext);

  return {
    streamUrl: absoluteMediaUrl,
    title,
    uploader: new URL(rawUrl).hostname,
    durationSec: 0,
    thumbnail,
    ext,
    mediaKind: isAudio ? 'audio' : 'video',
  };
}

async function handleExtractMedia(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ detail: 'Cuerpo JSON no válido.' }, 400);
  }

  let cleanUrl;
  try {
    cleanUrl = validatePublicUrl(body?.url);
  } catch (err) {
    return jsonResponse({ detail: err.message }, 400);
  }

  const mode = body?.mode === 'audio' ? 'audio' : 'video';
  const host = new URL(cleanUrl).hostname.toLowerCase();

  try {
    let result;
    const ytId = extractYouTubeId(cleanUrl);
    if (ytId) {
      result = await resolveYouTube(ytId, mode);
    } else if (host.includes('tiktok.com')) {
      result = await resolveTikTok(cleanUrl, mode);
    } else {
      result = await resolveDirectOrHtmlPage(cleanUrl, mode);
    }

    validatePublicUrl(result.streamUrl);
    const filename = sanitizeFilename(result.title, result.ext);
    const proxyUrl = buildProxyUrl(result.streamUrl, filename, false);

    return jsonResponse({
      token: `edge_${Date.now().toString(36)}`,
      title: result.title || 'Media',
      uploader: result.uploader || host,
      duration_sec: Math.round((result.durationSec || 0) * 10) / 10,
      thumbnail: result.thumbnail || null,
      format: result.ext || (mode === 'audio' ? 'm4a' : 'mp4'),
      media_kind: result.mediaKind || mode,
      filename,
      file_size: Number(result.fileSize || 0),
      download_url: proxyUrl,
      source: 'cloudflare-edge',
    });
  } catch (err) {
    const rawMsg = err instanceof AggregateError ? 'Las instancias públicas de YouTube están saturadas o limitadas en este momento.' : err?.message || 'Error desconocido';
    return jsonResponse(
      {
        detail: `No se pudo resolver esta URL desde el proxy Edge: ${rawMsg} Si es un vídeo protegido o de una plataforma con restricciones, conecta tu Servidor IA local (yt-dlp) en Ajustes → Conexión Cloudflare.`,
      },
      422
    );
  }
}

async function handleProxy(request, url) {
  const targetParam = url.searchParams.get('url');
  if (!targetParam) {
    return jsonResponse({ detail: 'Falta el parámetro url.' }, 400);
  }

  let targetUrl;
  try {
    targetUrl = validatePublicUrl(targetParam);
  } catch (err) {
    return jsonResponse({ detail: err.message }, 400);
  }

  const upstreamHeaders = new Headers({
    'User-Agent': BROWSER_UA,
    Accept: '*/*',
  });
  const range = request.headers.get('Range');
  if (range) {
    upstreamHeaders.set('Range', range);
  }

  let upstreamRes;
  try {
    upstreamRes = await fetch(targetUrl, {
      method: request.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: upstreamHeaders,
      redirect: 'follow',
    });
  } catch (err) {
    return jsonResponse({ detail: `Error conectando con el origen: ${err?.message || err}` }, 502);
  }

  if (!upstreamRes.ok && upstreamRes.status !== 206) {
    return jsonResponse({ detail: `El servidor de vídeo devolvió HTTP ${upstreamRes.status}` }, 502);
  }

  const outHeaders = new Headers();
  const passHeaders = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'];
  for (const h of passHeaders) {
    const val = upstreamRes.headers.get(h);
    if (val) outHeaders.set(h, val);
  }
  if (!outHeaders.has('accept-ranges')) {
    outHeaders.set('accept-ranges', 'bytes');
  }
  outHeaders.set('Cache-Control', 'private, max-age=300');

  const filename = url.searchParams.get('filename');
  const forceDownload = url.searchParams.get('download') === '1';
  if (filename) {
    const safeName = filename.replace(/["\\\r\n]/g, '_');
    outHeaders.set('Content-Disposition', `${forceDownload ? 'attachment' : 'inline'}; filename="${safeName}"`);
  }

  return new Response(request.method === 'HEAD' ? null : upstreamRes.body, {
    status: upstreamRes.status,
    headers: outHeaders,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/edge/health' && request.method === 'GET') {
      return jsonResponse({ ok: true, runtime: 'cloudflare-worker' });
    }

    if (url.pathname === '/api/edge/extract-media' && request.method === 'POST') {
      return handleExtractMedia(request);
    }

    if (url.pathname === '/api/edge/proxy' && (request.method === 'GET' || request.method === 'HEAD')) {
      return handleProxy(request, url);
    }

    if (env?.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Not Found', { status: 404 });
  },
};
