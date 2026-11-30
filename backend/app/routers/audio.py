"""Extract audio tracks from YouTube, TikTok, Instagram, X, Vimeo, SoundCloud, and other URLs via yt-dlp."""

from __future__ import annotations

import asyncio
import ipaddress
import mimetypes
import re
import shutil
import time
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse

from .. import config
from ..schemas import AudioExtractUrlRequest

router = APIRouter(prefix="/api/audio", tags=["audio"])

AUDIO_TTL_SECONDS = 3600  # Auto-clean temporary extracted audio after 1 hour
_TOKEN_RE = re.compile(r"^[a-f0-9]{12,24}$")


def _validate_public_url(raw_url: str) -> str:
    url = raw_url.strip()
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise HTTPException(
            status_code=400,
            detail="Introduce una URL válida que empiece por http:// o https://",
        )
    host = (parsed.hostname or "").lower()
    if not host or host in ("localhost", "localhost.localdomain") or host.endswith(".local"):
        raise HTTPException(status_code=400, detail="No se permiten URLs locales o privadas.")
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved:
            raise HTTPException(status_code=400, detail="No se permiten direcciones IP privadas.")
    except ValueError:
        pass
    return url


def _sanitize_filename(title: str, ext: str) -> str:
    clean = re.sub(r"[^a-zA-Z0-9áéíóúÁÉÍÓÚñÑüÜ _-]+", "", title or "").strip()
    clean = re.sub(r"\s+", "_", clean)[:72] or "audio_extraido"
    clean_ext = ext.lstrip(".").lower() or "m4a"
    return f"{clean}.{clean_ext}"


def _cleanup_expired_temp_audio() -> None:
    base = config.TEMP_AUDIO_DIR
    if not base.exists():
        return
    cutoff = time.time() - AUDIO_TTL_SECONDS
    for entry in base.iterdir():
        if not entry.is_dir():
            continue
        try:
            if entry.stat().st_mtime < cutoff:
                shutil.rmtree(entry, ignore_errors=True)
        except OSError:
            pass


def _extract_audio_sync(url: str, requested_format: str) -> dict[str, Any]:
    try:
        import yt_dlp
    except ImportError as exc:
        raise RuntimeError(
            "yt-dlp no está instalado en el backend. Ejecuta: pip install yt-dlp"
        ) from exc

    config.TEMP_AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    _cleanup_expired_temp_audio()

    token = uuid.uuid4().hex[:16]
    out_dir = config.TEMP_AUDIO_DIR / token
    out_dir.mkdir(parents=True, exist_ok=True)

    has_ffmpeg = bool(shutil.which("ffmpeg"))
    is_video_mode = requested_format == "mp4"
    use_postprocessor = (not is_video_mode) and has_ffmpeg and requested_format in ("mp3", "wav", "m4a")

    ydl_format = (
        "best[ext=mp4]/bestvideo[ext=mp4]+bestaudio[ext=m4a]/best"
        if is_video_mode
        else "bestaudio[ext=m4a]/bestaudio/best"
    )

    ydl_opts: dict[str, Any] = {
        "format": ydl_format,
        "outtmpl": str(out_dir / "track.%(ext)s"),
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "socket_timeout": 25,
        "retries": 2,
        "max_filesize": 250 * 1024 * 1024,  # 250 MB safety cap
    }

    if is_video_mode and has_ffmpeg:
        ydl_opts["merge_output_format"] = "mp4"
    elif use_postprocessor:
        ydl_opts["postprocessors"] = [
            {
                "key": "FFmpegExtractAudio",
                "preferredcodec": requested_format,
                "preferredquality": "192",
            }
        ]

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=True)
            if not info:
                raise RuntimeError("No se pudo obtener información de ese enlace.")
            if "entries" in info and info["entries"]:
                info = info["entries"][0]
    except Exception as exc:
        shutil.rmtree(out_dir, ignore_errors=True)
        msg = str(exc)
        # Keep error message concise and user-friendly
        if len(msg) > 260:
            msg = msg[:260] + "..."
        raise RuntimeError(f"No se pudo descargar de esta URL: {msg}") from exc

    # Locate the downloaded/converted media file in out_dir
    files = sorted(
        [p for p in out_dir.iterdir() if p.is_file() and not p.name.endswith(".part")],
        key=lambda p: p.stat().st_size,
        reverse=True,
    )
    if not files:
        shutil.rmtree(out_dir, ignore_errors=True)
        raise RuntimeError("No se generó ningún archivo descargable.")

    media_file = files[0]
    actual_ext = media_file.suffix.lstrip(".").lower() or ("mp4" if is_video_mode else "m4a")
    title = str(info.get("title") or ("Vídeo descargado" if is_video_mode else "Audio extraído"))
    uploader = str(info.get("uploader") or info.get("channel") or info.get("extractor_key") or "")
    duration_sec = float(info.get("duration") or 0.0)
    thumbnail = info.get("thumbnail")
    download_filename = _sanitize_filename(title, actual_ext)

    # Rename file inside token folder to the clean filename so FileResponse serves it neatly
    final_path = out_dir / download_filename
    if media_file != final_path:
        try:
            media_file.rename(final_path)
        except OSError:
            final_path = media_file

    return {
        "token": token,
        "title": title,
        "uploader": uploader,
        "duration_sec": round(duration_sec, 1),
        "thumbnail": str(thumbnail) if thumbnail else None,
        "format": actual_ext,
        "media_kind": "video" if is_video_mode else "audio",
        "filename": final_path.name,
        "file_size": final_path.stat().st_size,
        "download_url": f"/api/audio/download/{token}",
        "ffmpeg_used": use_postprocessor,
        "source": "yt-dlp",
    }


@router.post("/extract-url")
async def extract_audio_from_url(payload: AudioExtractUrlRequest) -> dict[str, Any]:
    """Download and extract audio from YouTube, TikTok, Instagram, X, Vimeo, SoundCloud, etc."""
    clean_url = _validate_public_url(payload.url)
    try:
        return await asyncio.to_thread(_extract_audio_sync, clean_url, payload.format)
    except RuntimeError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/download/{token}")
def download_extracted_audio(token: str) -> FileResponse:
    """Stream or download a previously extracted audio file."""
    if not _TOKEN_RE.match(token):
        raise HTTPException(status_code=400, detail="Token de audio no válido")
    target_dir = config.TEMP_AUDIO_DIR / token
    if not target_dir.exists() or not target_dir.is_dir():
        raise HTTPException(status_code=404, detail="Audio expirado o no encontrado")

    files = [p for p in target_dir.iterdir() if p.is_file()]
    if not files:
        raise HTTPException(status_code=404, detail="Archivo de audio no encontrado")

    audio_file = files[0]
    mime, _ = mimetypes.guess_type(str(audio_file))
    media_type = mime or "application/octet-stream"
    return FileResponse(
        path=str(audio_file),
        media_type=media_type,
        filename=audio_file.name,
    )
