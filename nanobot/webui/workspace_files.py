from __future__ import annotations

import asyncio
import heapq
import ntpath
import os
import re
import stat
from collections.abc import AsyncIterable
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, TypedDict
from urllib.parse import quote

from nanobot.security.workspace_access import WorkspaceScope
from nanobot.security.workspace_policy import WorkspaceBoundaryError, resolve_allowed_path

MAX_LISTED_ENTRIES = 500
MAX_PATH_LENGTH = 4096
# A recursive name search answers one folder tree, so both the matches and the
# entries walked to find them are bounded.
MAX_SEARCH_RESULTS = 200
MAX_SEARCH_SCANNED = 20_000
MAX_SEARCH_TERM_LENGTH = 200
# The WebUI HTTP layer answers a download with one in-memory body, so the size
# of a served file is capped here instead of streaming it.
MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024
_SEPARATORS_RE = re.compile(r"[\\/]+")
_UNSAFE_DOWNLOAD_NAME_RE = re.compile(r'[^\x20-\x7e]|["\\]')
_WINDOWS_RESERVED_NAMES = frozenset({
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{index}" for index in range(1, 10)),
    *(f"LPT{index}" for index in range(1, 10)),
})


class WorkspaceFilesError(ValueError):
    """Raised when a workspace file request cannot be served safely."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


class WorkspaceFileEntry(TypedDict):
    name: str
    kind: str
    size: int
    modified: str


class WorkspaceFileMatch(TypedDict):
    path: str
    name: str
    kind: str
    size: int
    modified: str


def workspace_root(scope: WorkspaceScope) -> Path:
    """Return the resolved root every file request is confined to."""
    return Path(scope.project_path).expanduser().resolve(strict=False)


def _is_absolute_request(value: str) -> bool:
    return value.startswith(("/", "\\", "~")) or bool(ntpath.splitdrive(value)[0])


def _resolve_within_root(
    raw_path: str | None,
    root: Path,
    *,
    strict: bool,
    forbid_links: bool = False,
) -> Path:
    value = (raw_path or "").strip()
    if "\0" in value:
        raise WorkspaceFilesError(400, "path contains invalid characters")
    if len(value) > MAX_PATH_LENGTH:
        raise WorkspaceFilesError(400, "path is too long")
    if _is_absolute_request(value):
        raise WorkspaceFilesError(403, "path is outside the current workspace")
    segments = [part for part in _SEPARATORS_RE.split(value) if part not in ("", ".")]
    if any(part == ".." for part in segments):
        raise WorkspaceFilesError(403, "path is outside the current workspace")
    # On Windows a colon addresses an alternate data stream, which no listing shows.
    if os.name == "nt" and any(":" in part for part in segments):
        raise WorkspaceFilesError(400, "path contains invalid characters")
    candidate = root.joinpath(*segments) if segments else root
    if forbid_links:
        _refuse_link_components(candidate, root)
    try:
        return resolve_allowed_path(candidate, workspace=root, allowed_root=root, strict=strict)
    except FileNotFoundError as exc:
        raise WorkspaceFilesError(404, "path not found") from exc
    except WorkspaceBoundaryError as exc:
        raise WorkspaceFilesError(403, "path is outside the current workspace") from exc
    except PermissionError as exc:
        raise WorkspaceFilesError(403, "path is not accessible") from exc
    except OSError as exc:
        raise WorkspaceFilesError(400, "invalid path") from exc


def _is_inside(path: str | Path, root: Path) -> bool:
    """Compare fully resolved paths so links and junctions cannot escape."""
    try:
        Path(os.path.realpath(path)).relative_to(root)
    except (OSError, ValueError):
        return False
    return True


def _open_in_directory(directory: Path, name: str, flags: int, mode: int = 0o777) -> int:
    """Open *name* inside *directory* without following a link in that component."""
    if os.name == "posix":
        directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            return os.open(name, flags | os.O_NOFOLLOW, mode, dir_fd=directory_fd)
        finally:
            os.close(directory_fd)
    # Windows has no O_NOFOLLOW and no dir_fd; _opened_inside_root is the guard.
    return os.open(directory / name, flags, mode)


def _is_link(info: os.stat_result) -> bool:
    """Report a symbolic link or a Windows junction without following it."""
    if stat.S_ISLNK(info.st_mode):
        return True
    # A junction is a directory reparse point, so its mode carries no S_IFLNK.
    return bool(getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _refuse_link_components(candidate: Path, root: Path) -> None:
    """Refuse a request whose path runs through a symbolic link or a junction."""
    try:
        parts = candidate.relative_to(root).parts
    except ValueError:
        return
    current = root
    for part in parts:
        current = current / part
        try:
            info = os.lstat(current)
        except OSError:
            return
        if _is_link(info):
            raise WorkspaceFilesError(403, "symbolic links are not supported")


def _opened_real_path(fd: int, path: Path, root: Path) -> str | None:
    """Return the real path behind an opened handle when it is still inside *root*.

    The real path is captured first and stat'ed second, so a link that was in
    place while the handle was opened cannot be hidden by restoring it: an
    outside handle either matches an outside real path or fails to stat.
    """
    try:
        real = os.path.realpath(path)
        opened = os.fstat(fd)
        expected = os.stat(real)
    except OSError:
        return None
    if (opened.st_dev, opened.st_ino) != (expected.st_dev, expected.st_ino):
        return None
    if not _is_inside(real, root):
        return None
    return real


def _is_hidden(entry: os.DirEntry[str]) -> bool:
    if entry.name.startswith("."):
        return True
    try:
        info = entry.stat(follow_symlinks=False)
    except OSError:
        return False
    if os.name == "nt":
        return bool(info.st_file_attributes & stat.FILE_ATTRIBUTE_HIDDEN)
    return bool(getattr(info, "st_flags", 0) & stat.UF_HIDDEN)


def _relative_posix(path: Path, root: Path) -> str:
    if path == root:
        return ""
    try:
        return path.relative_to(root).as_posix()
    except ValueError:
        return ""


def _has_hidden_segment(directory: Path, root: Path) -> bool:
    relative = _relative_posix(directory, root)
    return any(part.startswith(".") for part in relative.split("/") if part)


def workspace_files_listing(
    raw_path: str | None,
    *,
    scope: WorkspaceScope,
    show_hidden: bool = False,
    limit: int = MAX_LISTED_ENTRIES,
) -> dict[str, Any]:
    """List one directory of the workspace root with a bounded entry count."""
    root = workspace_root(scope)
    directory = _resolve_within_root(raw_path, root, strict=True, forbid_links=True)
    if not directory.is_dir():
        raise WorkspaceFilesError(404, "directory not found")

    def entries() -> Any:
        with os.scandir(directory) as scanned:
            for entry in scanned:
                try:
                    if not show_hidden and _is_hidden(entry):
                        continue
                    info = entry.stat(follow_symlinks=False)
                    # Links and junctions behave the same on every platform:
                    # they are never listed, as files or as folders.
                    if _is_link(info):
                        continue
                    # A path that still resolves outside the root is never listed.
                    if not _is_inside(entry.path, root):
                        continue
                except OSError:
                    continue
                if stat.S_ISDIR(info.st_mode):
                    kind = "directory"
                elif stat.S_ISREG(info.st_mode):
                    kind = "file"
                else:
                    continue
                yield {
                    "name": entry.name,
                    "kind": kind,
                    "size": info.st_size,
                    "modified": datetime.fromtimestamp(info.st_mtime, tz=timezone.utc).isoformat(),
                }

    def sort_key(entry: WorkspaceFileEntry) -> tuple[bool, str]:
        return entry["kind"] != "directory", entry["name"].casefold()

    ordered = heapq.nsmallest(limit + 1, entries(), key=sort_key)
    relative = _relative_posix(directory, root)
    parent = _relative_posix(directory.parent, root) if directory != root else None
    return {
        "path": relative,
        "parent": parent,
        "entries": ordered[:limit],
        "truncated": len(ordered) > limit,
        "can_upload": not _has_hidden_segment(directory, root),
    }


def workspace_files_search(
    raw_path: str | None,
    *,
    scope: WorkspaceScope,
    query: str,
    show_hidden: bool = False,
    limit: int = MAX_SEARCH_RESULTS,
    max_scanned: int = MAX_SEARCH_SCANNED,
) -> dict[str, Any]:
    """Search entry names under one folder of the workspace root, recursively.

    The walk never leaves the root, never follows a link or junction, and
    skips hidden entries unless the caller asks for them. It stops at the first
    of the two caps and reports that the answer is incomplete.
    """
    root = workspace_root(scope)
    directory = _resolve_within_root(raw_path, root, strict=True, forbid_links=True)
    if not directory.is_dir():
        raise WorkspaceFilesError(404, "directory not found")
    term = (query or "").strip().casefold()
    if not term:
        raise WorkspaceFilesError(400, "a search term is required")
    if len(term) > MAX_SEARCH_TERM_LENGTH:
        raise WorkspaceFilesError(400, "search term is too long")

    matches: list[WorkspaceFileMatch] = []
    scanned = 0
    truncated = False
    pending = [directory]
    while pending and not truncated:
        current = pending.pop()
        # A folder swapped for a link after it was queued is never walked.
        if not _is_inside(current, root):
            continue
        try:
            with os.scandir(current) as scanned_entries:
                entries = list(scanned_entries)
        except OSError:
            continue
        for entry in entries:
            if scanned >= max_scanned:
                truncated = True
                break
            scanned += 1
            try:
                if not show_hidden and _is_hidden(entry):
                    continue
                info = entry.stat(follow_symlinks=False)
                # Links and junctions are neither matched nor descended into.
                if _is_link(info) or not _is_inside(entry.path, root):
                    continue
            except OSError:
                continue
            if stat.S_ISDIR(info.st_mode):
                pending.append(Path(entry.path))
            elif not stat.S_ISREG(info.st_mode):
                continue
            if term not in entry.name.casefold():
                continue
            matches.append({
                "path": _relative_posix(Path(entry.path), root),
                "name": entry.name,
                "kind": "directory" if stat.S_ISDIR(info.st_mode) else "file",
                "size": info.st_size,
                "modified": datetime.fromtimestamp(info.st_mtime, tz=timezone.utc).isoformat(),
            })
            if len(matches) >= limit:
                truncated = True
                break

    matches.sort(key=lambda match: (match["kind"] != "directory", match["path"].casefold()))
    return {
        "path": _relative_posix(directory, root),
        "query": (query or "").strip(),
        "entries": matches,
        "truncated": truncated,
        "scanned": scanned,
    }


def attachment_disposition(name: str) -> str:
    """Build a download header that never lets a browser render the body."""
    fallback = _UNSAFE_DOWNLOAD_NAME_RE.sub("_", name) or "download"
    return f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{quote(name, safe='')}"


def read_workspace_file(
    raw_path: str | None,
    *,
    scope: WorkspaceScope,
    max_bytes: int = MAX_DOWNLOAD_BYTES,
) -> tuple[str, bytes]:
    """Return the file name and bytes for a download inside the workspace root."""
    root = workspace_root(scope)
    resolved = _resolve_within_root(raw_path, root, strict=True, forbid_links=True)
    if resolved.is_dir():
        raise WorkspaceFilesError(404, "file not found")
    try:
        fd = _open_in_directory(
            resolved.parent,
            resolved.name,
            os.O_RDONLY | getattr(os, "O_BINARY", 0),
        )
    except FileNotFoundError as exc:
        raise WorkspaceFilesError(404, "file not found") from exc
    except PermissionError as exc:
        raise WorkspaceFilesError(403, "file is not readable") from exc
    except OSError as exc:
        raise WorkspaceFilesError(404, "file is unavailable") from exc
    try:
        # The handle is fixed now, so a link swapped in after the check cannot
        # change what is read: it can only make the request fail here.
        real = _opened_real_path(fd, resolved, root)
        if real is None or os.path.normcase(real) != os.path.normcase(os.fspath(resolved)):
            raise WorkspaceFilesError(403, "path is outside the current workspace")
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise WorkspaceFilesError(404, "file not found")
        if info.st_size > max_bytes:
            raise WorkspaceFilesError(413, f"file exceeds the {max_bytes:,} byte download limit")
        with os.fdopen(fd, "rb", closefd=False) as handle:
            body = handle.read(max_bytes + 1)
        if len(body) > max_bytes:
            raise WorkspaceFilesError(413, f"file exceeds the {max_bytes:,} byte download limit")
    finally:
        os.close(fd)
    return resolved.name, body


def sanitize_upload_name(raw_name: str | None) -> str:
    """Reduce a client file name to a single safe path component."""
    name = (raw_name or "").strip()
    name = _SEPARATORS_RE.split(name)[-1] if name else ""
    # A drive prefix is refused, not stripped: stripping it would store the file
    # under a name the client never asked for and hide device names such as C:NUL.
    if ntpath.splitdrive(name)[0]:
        raise WorkspaceFilesError(400, "invalid file name")
    if (
        not name
        or name in {".", ".."}
        or "\0" in name
        or name != name.strip(". ")
        or any(character in name for character in '<>:"|?*')
    ):
        raise WorkspaceFilesError(400, "invalid file name")
    # Win32 matches a device name before the first dot, so aux.js is AUX too.
    if os.name == "nt" and name.partition(".")[0].upper() in _WINDOWS_RESERVED_NAMES:
        raise WorkspaceFilesError(400, "invalid file name")
    return name


def resolve_upload_target(
    raw_directory: str | None,
    raw_name: str | None,
    *,
    scope: WorkspaceScope,
) -> Path:
    """Resolve a new file path inside the workspace, refusing any existing target."""
    root = workspace_root(scope)
    directory = _resolve_within_root(raw_directory, root, strict=True)
    if not directory.is_dir():
        raise WorkspaceFilesError(404, "directory not found")
    if _has_hidden_segment(directory, root):
        raise WorkspaceFilesError(403, "uploads into hidden folders are not allowed")
    name = sanitize_upload_name(raw_name)
    target = directory / name
    if not _is_inside(target.parent, root):
        raise WorkspaceFilesError(403, "path is outside the current workspace")
    if os.path.lexists(target):
        raise WorkspaceFilesError(409, "a file with this name already exists")
    return target


def _open_new_upload_file(
    directory: str | None,
    name: str | None,
    *,
    scope: WorkspaceScope,
) -> tuple[Path, int]:
    """Create the upload target and confirm the handle is still inside the root."""
    root = workspace_root(scope)
    target = resolve_upload_target(directory, name, scope=scope)
    flags = (
        os.O_WRONLY
        | os.O_CREAT
        | os.O_EXCL
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_BINARY", 0)
    )
    try:
        fd = _open_in_directory(target.parent, target.name, flags, 0o644)
    except FileExistsError as exc:
        raise WorkspaceFilesError(409, "a file with this name already exists") from exc
    except PermissionError as exc:
        raise WorkspaceFilesError(403, "folder is not writable") from exc
    except OSError as exc:
        raise WorkspaceFilesError(400, "upload target is unavailable") from exc
    real = _opened_real_path(fd, target, root)
    if real is None or _has_hidden_segment(Path(real).parent, root):
        os.close(fd)
        # The verified real path names the file that was just created.
        (Path(real) if real is not None else target).unlink(missing_ok=True)
        raise WorkspaceFilesError(
            403,
            "uploads into hidden folders are not allowed"
            if real is not None
            else "path is outside the current workspace",
        )
    return target, fd


async def store_workspace_upload(
    chunks: AsyncIterable[bytes],
    *,
    scope: WorkspaceScope,
    directory: str | None,
    name: str | None,
    size: int,
    max_bytes: int,
) -> dict[str, Any]:
    """Write one streamed upload without ever overwriting or following a link."""
    if size <= 0:
        raise WorkspaceFilesError(400, "empty files cannot be uploaded")
    if size > max_bytes:
        raise WorkspaceFilesError(413, f"file exceeds the {max_bytes:,} byte upload limit")
    root = workspace_root(scope)
    target, fd = await asyncio.to_thread(_open_new_upload_file, directory, name, scope=scope)
    stored = False
    try:
        with os.fdopen(fd, "wb") as output:
            received = 0
            async for chunk in chunks:
                received += len(chunk)
                if received > size:
                    raise WorkspaceFilesError(400, "upload exceeds the declared size")
                await asyncio.to_thread(output.write, chunk)
            if received != size:
                raise WorkspaceFilesError(400, "incomplete upload body")
            await asyncio.to_thread(output.flush)
        stored = True
    finally:
        if not stored:
            await asyncio.to_thread(target.unlink, missing_ok=True)
    return {"name": target.name, "path": _relative_posix(target, root), "size": size}
