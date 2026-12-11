"""PDF and Office document previews for the WebUI.

PDF files pass through unchanged; Office documents are converted to PDF with a
headless LibreOffice subprocess. Both stay inside the guarded preview path policy
and the bounded binary preview budget, and only re-encoded PDF bytes leave the
gateway. Conversion never blocks the event loop and is serialized per process.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import os
import shutil
import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import Any

from nanobot.config.paths import get_runtime_subdir
from nanobot.security.workspace_access import WorkspaceScope
from nanobot.webui.file_preview import (
    MAX_DOCUMENT_PREVIEW_BYTES,
    WebUIFilePreviewError,
    _display_path,
    is_document_preview_path,
    resolve_file_path,
)

OFFICE_CONVERT_TIMEOUT_SECONDS = 60.0
DOCUMENT_CACHE_MAX_BYTES = 200 * 1024 * 1024
_MEDIA_REFERENCE_PREFIX = "/api/media/"

# One conversion at a time per process: LibreOffice profiles are not reentrant.
_CONVERSION_LOCK = asyncio.Lock()


def _find_soffice() -> str | None:
    return shutil.which("soffice") or shutil.which("libreoffice")


def _cache_dir() -> Path:
    return get_runtime_subdir("document-previews")


def _cache_key(resolved: Path, stat: os.stat_result) -> str:
    version = "\0".join((os.path.normcase(str(resolved)), str(stat.st_mtime_ns), str(stat.st_size)))
    return hashlib.sha256(version.encode("utf-8")).hexdigest()


def _cache_file_for(resolved: Path, stat: os.stat_result) -> Path:
    return _cache_dir() / f"{_cache_key(resolved, stat)}.pdf"


def _read_cached_pdf(cache_file: Path) -> bytes | None:
    try:
        if not cache_file.is_file() or cache_file.stat().st_size > MAX_DOCUMENT_PREVIEW_BYTES:
            return None
        data = cache_file.read_bytes()
    except OSError:
        return None
    # Refresh recency so eviction keeps the documents actually being read.
    try:
        os.utime(cache_file, None)
    except OSError:
        pass
    return data


def _store_cached_pdf(cache_file: Path, data: bytes) -> None:
    tmp = cache_file.with_suffix(f".{os.getpid()}.tmp")
    try:
        tmp.write_bytes(data)
        tmp.replace(cache_file)
    except OSError:
        tmp.unlink(missing_ok=True)
        return
    _evict_cache(cache_file.parent)


def _evict_cache(directory: Path) -> None:
    entries: list[tuple[float, int, Path]] = []
    total = 0
    try:
        for item in directory.glob("*.pdf"):
            try:
                stat = item.stat()
            except OSError:
                continue
            entries.append((stat.st_mtime, stat.st_size, item))
            total += stat.st_size
    except OSError:
        return
    if total <= DOCUMENT_CACHE_MAX_BYTES:
        return
    for _, size, item in sorted(entries, key=lambda entry: entry[0]):
        if total <= DOCUMENT_CACHE_MAX_BYTES:
            break
        try:
            item.unlink()
        except OSError:
            continue
        total -= size


def _read_pdf_bytes(resolved: Path) -> bytes:
    size = resolved.stat().st_size
    if size > MAX_DOCUMENT_PREVIEW_BYTES:
        raise WebUIFilePreviewError(413, "document is too large to preview (maximum 8 MiB)")
    with open(resolved, "rb") as f:
        prefix = f.read(5)
        if not prefix.startswith(b"%PDF-"):
            raise WebUIFilePreviewError(415, "file is not a readable PDF document")
        data = prefix + f.read(MAX_DOCUMENT_PREVIEW_BYTES + 1 - len(prefix))
    if len(data) > MAX_DOCUMENT_PREVIEW_BYTES:
        raise WebUIFilePreviewError(413, "document is too large to preview (maximum 8 MiB)")
    return data


async def _run_soffice(soffice: str, resolved: Path, outdir: Path, profile: Path) -> None:
    command = [
        soffice,
        f"-env:UserInstallation={profile.as_uri()}",
        "--headless",
        "--norestore",
        "--convert-to",
        "pdf",
        "--outdir",
        str(outdir),
        str(resolved),
    ]
    try:
        process = await asyncio.create_subprocess_exec(
            *command,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
        )
    except OSError as exc:
        raise WebUIFilePreviewError(
            422, "document conversion failed", code="office_conversion_failed",
        ) from exc
    try:
        await asyncio.wait_for(process.communicate(), timeout=OFFICE_CONVERT_TIMEOUT_SECONDS)
    except asyncio.TimeoutError as exc:
        process.kill()
        await process.wait()
        raise WebUIFilePreviewError(
            504, "document conversion timed out", code="office_conversion_timeout",
        ) from exc
    if process.returncode != 0:
        raise WebUIFilePreviewError(422, "document conversion failed", code="office_conversion_failed")


def _prepare_conversion_dirs(tmp: Path) -> tuple[Path, Path]:
    profile = tmp / "profile"
    outdir = tmp / "out"
    profile.mkdir()
    outdir.mkdir()
    return profile, outdir


def _collect_converted_pdf(outdir: Path, resolved: Path, cache_file: Path) -> bytes:
    produced = outdir / f"{resolved.stem}.pdf"
    if not produced.is_file():
        raise WebUIFilePreviewError(422, "document conversion failed", code="office_conversion_failed")
    if produced.stat().st_size > MAX_DOCUMENT_PREVIEW_BYTES:
        raise WebUIFilePreviewError(413, "document is too large to preview (maximum 8 MiB)")
    data = produced.read_bytes()
    _store_cached_pdf(cache_file, data)
    return data


async def _convert_office_to_pdf(resolved: Path) -> bytes:
    soffice = await asyncio.to_thread(_find_soffice)
    if soffice is None:
        raise WebUIFilePreviewError(
            501, "LibreOffice is required to preview this document", code="office_converter_missing",
        )
    stat = await asyncio.to_thread(resolved.stat)
    if stat.st_size > MAX_DOCUMENT_PREVIEW_BYTES:
        raise WebUIFilePreviewError(413, "document is too large to preview (maximum 8 MiB)")
    cache_file = await asyncio.to_thread(_cache_file_for, resolved, stat)
    cached = await asyncio.to_thread(_read_cached_pdf, cache_file)
    if cached is not None:
        return cached

    async with _CONVERSION_LOCK:
        # Another request may have populated the cache while we waited.
        cached = await asyncio.to_thread(_read_cached_pdf, cache_file)
        if cached is not None:
            return cached
        tmp = Path(await asyncio.to_thread(tempfile.mkdtemp, prefix="nanobot-doc-preview-"))
        try:
            profile, outdir = await asyncio.to_thread(_prepare_conversion_dirs, tmp)
            await _run_soffice(soffice, resolved, outdir, profile)
            return await asyncio.to_thread(_collect_converted_pdf, outdir, resolved, cache_file)
        finally:
            await asyncio.to_thread(shutil.rmtree, tmp, ignore_errors=True)


def _pdf_payload(
    resolved: Path, scope: WorkspaceScope, data: bytes, source_size: int, download_url: str | None,
) -> dict[str, Any]:
    return {
        "path": str(resolved),
        "display_path": _display_path(resolved, scope.project_path),
        "project_path": str(scope.project_path),
        "size": source_size,
        "kind": "pdf",
        "mime_type": "application/pdf",
        "data_url": f"data:application/pdf;base64,{base64.b64encode(data).decode('ascii')}",
        "download_url": download_url,
    }


async def document_preview_payload(
    raw_path: str | None,
    *,
    scope: WorkspaceScope,
    resolve_media: Callable[[str], Path] | None = None,
    sign_download: Callable[[Path], dict[str, str] | None] | None = None,
) -> dict[str, Any]:
    """Return a bounded inline PDF preview for a PDF or Office document.

    ``resolve_media`` resolves a signed ``/api/media/...`` attachment reference to
    a filesystem path through the same signature and scope checks used to serve
    it; plain paths go through the standard preview path policy. ``sign_download``
    produces a signed URL so the viewer keeps a download action beside the PDF.
    """
    reference = (raw_path or "").strip()
    if reference.startswith(_MEDIA_REFERENCE_PREFIX) and resolve_media is not None:
        resolved = await asyncio.to_thread(resolve_media, reference)
    else:
        resolved = await asyncio.to_thread(resolve_file_path, raw_path, scope=scope)

    if not is_document_preview_path(resolved):
        raise WebUIFilePreviewError(415, "this file type cannot be previewed as a document")

    source_size = (await asyncio.to_thread(resolved.stat)).st_size
    try:
        if resolved.suffix.lower().lstrip(".") == "pdf":
            data = await asyncio.to_thread(_read_pdf_bytes, resolved)
        else:
            data = await _convert_office_to_pdf(resolved)
    except WebUIFilePreviewError as exc:
        # The file resolved but cannot be rendered; still offer a signed download.
        if sign_download is not None:
            signed = await asyncio.to_thread(sign_download, resolved)
            exc.download_url = signed.get("url") if signed else None
        raise
    download_url = None
    if sign_download is not None:
        signed = await asyncio.to_thread(sign_download, resolved)
        download_url = signed.get("url") if signed else None
    return await asyncio.to_thread(_pdf_payload, resolved, scope, data, source_size, download_url)
