from __future__ import annotations

import asyncio
import heapq
import ntpath
import os
import re
import stat
from collections.abc import AsyncIterable
from contextlib import suppress
from datetime import datetime, timezone
from hashlib import sha256
from pathlib import Path
from typing import Any, TypedDict
from urllib.parse import quote

from pydantic import ValidationError

from nanobot.config_base import Base
from nanobot.security.workspace_access import WorkspaceScope
from nanobot.security.workspace_policy import WorkspaceBoundaryError, resolve_allowed_path

MAX_LISTED_ENTRIES = 500
MAX_PATH_LENGTH = 4096
# The editor loads a whole file into the page and sends it back in one body.
MAX_EDIT_BYTES = 1024 * 1024
# Deleted entries are moved here and are only removed by emptying it by hand.
TRASH_DIRNAME = ".trash"
# Non-printable ASCII control bytes, excluding \t, \n, \v, \f and \r.
_TEXT_CONTROL_RE = re.compile(rb"[\x00-\x08\x0e-\x1a\x1c-\x1f\x7f]")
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


class WorkspaceFilesActionsConfig(Base):
    """Optional Files panel actions; every switch stays off until it is turned on."""

    create_folders: bool = False
    rename_move: bool = False
    edit_text: bool = False
    overwrite_uploads: bool = False
    delete: bool = False


def workspace_files_actions(config: object) -> WorkspaceFilesActionsConfig:
    """Read the switches from a loaded gateway config, all off when unreadable."""
    section = getattr(getattr(config, "channels", None), "websocket", None)
    if isinstance(section, dict):
        raw = section.get("filesActions", section.get("files_actions"))
    else:
        raw = getattr(section, "files_actions", None)
    if raw is None:
        return WorkspaceFilesActionsConfig()
    try:
        return WorkspaceFilesActionsConfig.model_validate(raw)
    except ValidationError:
        return WorkspaceFilesActionsConfig()


def require_files_action(actions: WorkspaceFilesActionsConfig, name: str) -> None:
    """Refuse a request for an action the gateway configuration turns off."""
    if not getattr(actions, name):
        raise WorkspaceFilesError(403, f"{name.replace('_', ' ')} is not enabled")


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


def _entry_identity(path: Path) -> tuple[int, int] | None:
    """Return the device and inode that name one entry, without following a link.

    A rename keeps both, so comparing the identity before and after a move
    shows what was actually moved; a path that was swapped for a link in
    between answers with nothing or with another object.
    """
    try:
        info = os.lstat(path)
    except OSError:
        return None
    return (info.st_dev, info.st_ino)


def workspace_files_listing(
    raw_path: str | None,
    *,
    scope: WorkspaceScope,
    show_hidden: bool = False,
    limit: int = MAX_LISTED_ENTRIES,
    actions: WorkspaceFilesActionsConfig | None = None,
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
        "actions": (actions or WorkspaceFilesActionsConfig()).model_dump(by_alias=True),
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


def _writable_directory(raw_directory: str | None, root: Path, *, hidden_message: str) -> Path:
    """Resolve a folder that must exist, be visible and hold no link."""
    directory = _resolve_within_root(raw_directory, root, strict=True, forbid_links=True)
    if not directory.is_dir():
        raise WorkspaceFilesError(404, "directory not found")
    if _has_hidden_segment(directory, root):
        raise WorkspaceFilesError(403, hidden_message)
    return directory


def create_workspace_folder(
    raw_directory: str | None,
    raw_name: str | None,
    *,
    scope: WorkspaceScope,
) -> dict[str, Any]:
    """Create one new folder in a visible folder of the workspace."""
    root = workspace_root(scope)
    directory = _writable_directory(
        raw_directory, root, hidden_message="folders cannot be created inside hidden folders",
    )
    name = sanitize_upload_name(raw_name)
    target = directory / name
    if not _is_inside(target.parent, root):
        raise WorkspaceFilesError(403, "path is outside the current workspace")
    if os.path.lexists(target):
        raise WorkspaceFilesError(409, "a folder with this name already exists")
    try:
        os.mkdir(target)
    except FileExistsError as exc:
        raise WorkspaceFilesError(409, "a folder with this name already exists") from exc
    except PermissionError as exc:
        raise WorkspaceFilesError(403, "folder is not writable") from exc
    except OSError as exc:
        raise WorkspaceFilesError(400, "the new folder is unavailable") from exc
    # The folder that was created must still be the one this path names: a
    # folder swapped for a link after the checks answers with nothing here.
    try:
        created = os.lstat(target)
    except OSError:
        created = None
    real = os.path.realpath(target)
    if (
        created is None
        or _is_link(created)
        or not stat.S_ISDIR(created.st_mode)
        or not _is_inside(real, root)
        or _has_hidden_segment(Path(real).parent, root)
    ):
        # A link swapped in after the checks received the folder: take it back.
        with suppress(OSError):
            os.rmdir(real)
        raise WorkspaceFilesError(403, "path is outside the current workspace")
    return {"name": name, "path": _relative_posix(target, root)}


def move_workspace_entry(
    raw_source: str | None,
    raw_target: str | None,
    *,
    scope: WorkspaceScope,
) -> dict[str, Any]:
    """Rename or move one file or folder inside the workspace root."""
    root = workspace_root(scope)
    source = _resolve_within_root(raw_source, root, strict=True, forbid_links=True)
    if source == root:
        raise WorkspaceFilesError(403, "the workspace root cannot be renamed or moved")
    # The entry itself counts: a hidden entry never leaves its place, and
    # nothing inside a hidden folder is taken out of it.
    if _has_hidden_segment(source, root):
        raise WorkspaceFilesError(403, "hidden entries cannot be renamed or moved")
    requested = _resolve_within_root(raw_target, root, strict=False, forbid_links=True)
    name = sanitize_upload_name(requested.name)
    if name != requested.name:
        raise WorkspaceFilesError(400, "invalid file name")
    directory = requested.parent
    if not directory.is_dir():
        raise WorkspaceFilesError(404, "directory not found")
    target = directory / name
    if _has_hidden_segment(target, root):
        raise WorkspaceFilesError(403, "entries cannot be moved into hidden folders")
    if not _is_inside(target.parent, root):
        raise WorkspaceFilesError(403, "path is outside the current workspace")
    if os.path.lexists(target):
        raise WorkspaceFilesError(409, "an entry with this name already exists")
    if source.is_dir() and (target == source or source in target.parents):
        raise WorkspaceFilesError(400, "a folder cannot be moved into itself")
    before = _entry_identity(source)
    if before is None:
        raise WorkspaceFilesError(404, "path not found")
    # POSIX rename replaces an existing target without a word, so the check
    # above is repeated as late as it can be; the window that remains is the
    # same one every rename on this platform has.
    if os.path.lexists(target):
        raise WorkspaceFilesError(409, "an entry with this name already exists")
    try:
        os.rename(source, target)
    except FileExistsError as exc:
        raise WorkspaceFilesError(409, "an entry with this name already exists") from exc
    except PermissionError as exc:
        raise WorkspaceFilesError(403, "the entry is not writable") from exc
    except OSError as exc:
        raise WorkspaceFilesError(400, "the entry cannot be moved") from exc
    real = os.path.realpath(target)
    if (
        # The moved entry must be the one that was at the source: a folder
        # swapped for a link around the rename leaves nothing, or another
        # object, under the target path.
        _entry_identity(target) != before
        or not _is_inside(real, root)
        or _has_hidden_segment(Path(real).parent, root)
        or not _is_inside(os.path.realpath(source), root)
    ):
        # The move ran through a link swapped in after the checks: undo it.
        with suppress(OSError):
            os.rename(target, source)
        raise WorkspaceFilesError(403, "path is outside the current workspace")
    return {"path": _relative_posix(target, root)}


def trash_workspace_entry(raw_path: str | None, *, scope: WorkspaceScope) -> dict[str, Any]:
    """Move one file or folder into .trash/<timestamp>/<original relative path>."""
    root = workspace_root(scope)
    resolved = _resolve_within_root(raw_path, root, strict=True, forbid_links=True)
    if resolved == root:
        raise WorkspaceFilesError(403, "the workspace root cannot be deleted")
    relative = _relative_posix(resolved, root)
    # Windows resolves the folder name without regard to case, so .TRASH is
    # the trash there and nothing inside it may be deleted either.
    folded = relative.casefold() if os.name == "nt" else relative
    if folded == TRASH_DIRNAME or folded.startswith(f"{TRASH_DIRNAME}/"):
        raise WorkspaceFilesError(403, "entries in the trash cannot be deleted")
    trash = root / TRASH_DIRNAME
    try:
        os.mkdir(trash)
    except FileExistsError:
        pass
    except PermissionError as exc:
        raise WorkspaceFilesError(403, "folder is not writable") from exc
    except OSError as exc:
        raise WorkspaceFilesError(400, "the trash folder is unavailable") from exc
    try:
        info = os.lstat(trash)
    except OSError as exc:
        raise WorkspaceFilesError(400, "the trash folder is unavailable") from exc
    if _is_link(info) or not stat.S_ISDIR(info.st_mode):
        raise WorkspaceFilesError(403, "the trash folder is unavailable")
    stamp = datetime.now(tz=timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    bucket = trash / stamp
    for attempt in range(100):
        try:
            os.mkdir(bucket)
            break
        except FileExistsError:
            bucket = trash / f"{stamp}-{attempt + 1}"
        except OSError as exc:
            raise WorkspaceFilesError(400, "the trash folder is unavailable") from exc
    else:  # pragma: no cover - a hundred deletions inside one microsecond
        raise WorkspaceFilesError(500, "the trash folder is unavailable")
    destination = bucket / relative
    before = _entry_identity(resolved)
    if before is None:
        raise WorkspaceFilesError(404, "path not found")
    try:
        destination.parent.mkdir(parents=True, exist_ok=True)
        os.rename(resolved, destination)
    except PermissionError as exc:
        raise WorkspaceFilesError(403, "the entry is not writable") from exc
    except OSError as exc:
        raise WorkspaceFilesError(400, "the entry cannot be deleted") from exc
    real = os.path.realpath(destination)
    if (
        # The entry must be the one that was deleted: a folder swapped for a
        # link around the rename leaves nothing under the destination path.
        _entry_identity(destination) != before
        or not _is_inside(real, root)
        or not Path(real).is_relative_to(os.path.realpath(bucket))
    ):
        # The move ran through a link swapped in after the checks: undo it.
        with suppress(OSError):
            os.rename(destination, resolved)
        raise WorkspaceFilesError(403, "path is outside the current workspace")
    return {"path": relative, "trash": _relative_posix(destination, root)}


def _open_existing_file(resolved: Path, root: Path, flags: int) -> int:
    """Open an existing file without following a link and confirm its handle."""
    try:
        fd = _open_in_directory(resolved.parent, resolved.name, flags)
    except FileNotFoundError as exc:
        raise WorkspaceFilesError(404, "file not found") from exc
    except PermissionError as exc:
        raise WorkspaceFilesError(403, "file is not readable") from exc
    except OSError as exc:
        raise WorkspaceFilesError(404, "file is unavailable") from exc
    # The handle is fixed now, so a link swapped in after the check cannot
    # change what is read or written: it can only make the request fail here.
    real = _opened_real_path(fd, resolved, root)
    if real is None or os.path.normcase(real) != os.path.normcase(os.fspath(resolved)):
        os.close(fd)
        raise WorkspaceFilesError(403, "path is outside the current workspace")
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise WorkspaceFilesError(404, "file not found")
    return fd


def _open_new_text_file(directory: Path, temp: Path, root: Path) -> int:
    """Create the temporary sibling an edited file is written to."""
    flags = (
        os.O_WRONLY
        | os.O_CREAT
        | os.O_EXCL
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_BINARY", 0)
    )
    try:
        fd = _open_in_directory(directory, temp.name, flags, 0o644)
    except FileExistsError as exc:  # pragma: no cover - a random name that exists
        raise WorkspaceFilesError(409, "the file is unavailable") from exc
    except PermissionError as exc:
        raise WorkspaceFilesError(403, "folder is not writable") from exc
    except OSError as exc:
        raise WorkspaceFilesError(400, "the file cannot be saved") from exc
    real = _opened_real_path(fd, temp, root)
    if real is None or _has_hidden_segment(Path(real).parent, root):
        os.close(fd)
        with suppress(OSError):
            temp.unlink()
        raise WorkspaceFilesError(403, "path is outside the current workspace")
    return fd


def _file_version(body: bytes) -> str:
    """Identify the exact bytes a save was based on."""
    return sha256(body).hexdigest()


def read_workspace_text(
    raw_path: str | None,
    *,
    scope: WorkspaceScope,
    max_bytes: int = MAX_EDIT_BYTES,
) -> dict[str, Any]:
    """Return the text and the version of one file for the editor."""
    root = workspace_root(scope)
    resolved = _resolve_within_root(raw_path, root, strict=True, forbid_links=True)
    if _has_hidden_segment(resolved, root):
        raise WorkspaceFilesError(403, "hidden files cannot be edited")
    if resolved.is_dir():
        raise WorkspaceFilesError(404, "file not found")
    fd = _open_existing_file(resolved, root, os.O_RDONLY | getattr(os, "O_BINARY", 0))
    try:
        with os.fdopen(fd, "rb", closefd=False) as handle:
            body = handle.read(max_bytes + 1)
    finally:
        os.close(fd)
    if len(body) > max_bytes:
        raise WorkspaceFilesError(413, f"only files up to {max_bytes:,} bytes can be edited")
    try:
        content = body.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise WorkspaceFilesError(415, "only text files can be edited") from exc
    if _TEXT_CONTROL_RE.search(body):
        raise WorkspaceFilesError(415, "only text files can be edited")
    return {
        "path": _relative_posix(resolved, root),
        "content": content,
        "version": _file_version(body),
        "size": len(body),
    }


def write_workspace_text(
    raw_path: str | None,
    content: object,
    version: object,
    *,
    scope: WorkspaceScope,
    max_bytes: int = MAX_EDIT_BYTES,
) -> dict[str, Any]:
    """Replace one text file, refusing when it changed since it was opened.

    The new text goes to a temporary sibling first and is moved over the file
    only when it is complete and the file still holds the version that was
    opened, so a failed save never leaves a truncated or mixed file behind.
    """
    root = workspace_root(scope)
    resolved = _resolve_within_root(raw_path, root, strict=True, forbid_links=True)
    if _has_hidden_segment(resolved, root):
        raise WorkspaceFilesError(403, "hidden files cannot be edited")
    if resolved.is_dir():
        raise WorkspaceFilesError(404, "file not found")
    if not isinstance(content, str):
        raise WorkspaceFilesError(400, "content must be text")
    if not isinstance(version, str) or not version:
        raise WorkspaceFilesError(400, "a version is required")
    try:
        data = content.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise WorkspaceFilesError(400, "content must be text") from exc
    if len(data) > max_bytes:
        raise WorkspaceFilesError(413, f"only files up to {max_bytes:,} bytes can be edited")

    def read_opened(handle_fd: int) -> bytes:
        os.lseek(handle_fd, 0, os.SEEK_SET)
        with os.fdopen(handle_fd, "rb", closefd=False) as handle:
            return handle.read(max_bytes + 1)

    fd = _open_existing_file(resolved, root, os.O_RDONLY | getattr(os, "O_BINARY", 0))
    temp = resolved.parent / f".edit-{os.urandom(8).hex()}.tmp"
    ready = False
    try:
        current = read_opened(fd)
        if len(current) > max_bytes:
            raise WorkspaceFilesError(413, f"only files up to {max_bytes:,} bytes can be edited")
        if _file_version(current) != version:
            raise WorkspaceFilesError(409, "the file changed since it was opened")
        if current != data:
            temp_fd = _open_new_text_file(resolved.parent, temp, root)
            try:
                written = 0
                while written < len(data):
                    written += os.write(temp_fd, data[written:])
                os.fsync(temp_fd)
            except OSError as exc:
                raise WorkspaceFilesError(400, "the file cannot be saved") from exc
            finally:
                os.close(temp_fd)
            # The version is read again through the handle the file was opened
            # with, right before the replace: a change made while the temporary
            # file was written is still refused.
            if _file_version(read_opened(fd)) != version:
                raise WorkspaceFilesError(409, "the file changed since it was opened")
            real = _opened_real_path(fd, resolved, root)
            if real is None or os.path.normcase(real) != os.path.normcase(os.fspath(resolved)):
                raise WorkspaceFilesError(403, "path is outside the current workspace")
            if not _is_inside(resolved.parent, root) or _has_hidden_segment(resolved, root):
                raise WorkspaceFilesError(403, "path is outside the current workspace")
            ready = True
    finally:
        # Windows refuses to replace a file that is still open here, so the
        # handle is closed once every check on it is done.
        os.close(fd)
        if not ready:
            with suppress(OSError):
                temp.unlink()
    if ready:
        try:
            os.replace(temp, resolved)
        except PermissionError as exc:
            with suppress(OSError):
                temp.unlink()
            raise WorkspaceFilesError(403, "the file is not writable") from exc
        except OSError as exc:
            with suppress(OSError):
                temp.unlink()
            raise WorkspaceFilesError(400, "the file cannot be saved") from exc
    return {
        "path": _relative_posix(resolved, root),
        "version": _file_version(data),
        "size": len(data),
    }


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
    overwrite: bool = False,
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
        if not overwrite:
            raise WorkspaceFilesError(409, "a file with this name already exists")
        info = os.lstat(target)
        if _is_link(info):
            raise WorkspaceFilesError(403, "symbolic links are not supported")
        if not stat.S_ISREG(info.st_mode):
            raise WorkspaceFilesError(409, "a folder with this name already exists")
    return target


def _open_upload_replacement(
    directory: str | None,
    name: str | None,
    *,
    scope: WorkspaceScope,
) -> tuple[Path, Path, int]:
    """Create a temporary sibling that replaces an existing target when complete."""
    root = workspace_root(scope)
    target = resolve_upload_target(directory, name, scope=scope, overwrite=True)
    temp = target.parent / f".upload-{os.urandom(8).hex()}.tmp"
    flags = (
        os.O_WRONLY
        | os.O_CREAT
        | os.O_EXCL
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_BINARY", 0)
    )
    try:
        fd = _open_in_directory(temp.parent, temp.name, flags, 0o644)
    except FileExistsError as exc:  # pragma: no cover - a random name that exists
        raise WorkspaceFilesError(409, "upload target is unavailable") from exc
    except PermissionError as exc:
        raise WorkspaceFilesError(403, "folder is not writable") from exc
    except OSError as exc:
        raise WorkspaceFilesError(400, "upload target is unavailable") from exc
    real = _opened_real_path(fd, temp, root)
    if real is None or _has_hidden_segment(Path(real).parent, root):
        os.close(fd)
        temp.unlink(missing_ok=True)
        raise WorkspaceFilesError(403, "path is outside the current workspace")
    return target, temp, fd


def _replace_upload_target(temp: Path, target: Path, root: Path) -> None:
    """Move a finished upload over its target without following a link."""
    if not _is_inside(target.parent, root) or _has_hidden_segment(target.parent, root):
        raise WorkspaceFilesError(403, "uploads into hidden folders are not allowed")
    try:
        info = os.lstat(target)
    except FileNotFoundError:
        info = None
    except OSError as exc:
        raise WorkspaceFilesError(400, "upload target is unavailable") from exc
    if info is not None and not stat.S_ISREG(info.st_mode):
        raise WorkspaceFilesError(409, "a folder with this name already exists")
    try:
        # A link in the way is replaced itself; its target is never opened.
        os.replace(temp, target)
    except PermissionError as exc:
        raise WorkspaceFilesError(403, "folder is not writable") from exc
    except OSError as exc:
        raise WorkspaceFilesError(400, "upload target is unavailable") from exc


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
    overwrite: bool = False,
) -> dict[str, Any]:
    """Write one streamed upload without ever overwriting or following a link.

    An explicit overwrite writes a temporary sibling first and only moves it
    over the target once the whole body is stored, so a failed upload leaves
    the existing file as it was.
    """
    if size <= 0:
        raise WorkspaceFilesError(400, "empty files cannot be uploaded")
    if size > max_bytes:
        raise WorkspaceFilesError(413, f"file exceeds the {max_bytes:,} byte upload limit")
    root = workspace_root(scope)
    if overwrite:
        target, temp, fd = await asyncio.to_thread(_open_upload_replacement, directory, name, scope=scope)
    else:
        target, fd = await asyncio.to_thread(_open_new_upload_file, directory, name, scope=scope)
        temp = target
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
        if overwrite:
            await asyncio.to_thread(_replace_upload_target, temp, target, root)
        stored = True
    finally:
        if not stored:
            await asyncio.to_thread(temp.unlink, missing_ok=True)
    return {"name": target.name, "path": _relative_posix(target, root), "size": size}
