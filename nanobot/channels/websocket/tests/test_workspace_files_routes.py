import json
import os
import subprocess
import time
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock
from urllib.parse import quote

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
from websockets.datastructures import Headers
from websockets.http11 import Request

from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.config.loader import get_config_path
from nanobot.webui.gateway_services import GatewayServices, build_gateway_services
from nanobot.webui.workspace_files import (
    MAX_DOWNLOAD_BYTES,
    MAX_EDIT_BYTES,
    MAX_SEARCH_RESULTS,
    workspace_files_search,
)

_KEY = "websocket:files"
_ENC = quote(_KEY, safe="")
_AUTH = Headers([("Authorization", "Bearer tok")])
_UPLOAD_HEADERS = {"Authorization": "Bearer tok"}
_UPLOAD_PATH = f"/api/sessions/{_ENC}/files/upload"
_ACTIONS_OFF = {
    "createFolders": False,
    "renameMove": False,
    "editText": False,
    "overwriteUploads": False,
    "delete": False,
}
_ACTIONS_ON = dict.fromkeys(_ACTIONS_OFF, True)


@pytest.fixture(autouse=True)
def _isolate_runtime_data(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path / "data")
    monkeypatch.setattr("nanobot.config.loader._current_config_path", tmp_path / "config.json")


def _gateway(
    workspace: Path,
    *,
    restrict: bool = False,
    actions: dict[str, bool] | None = None,
) -> GatewayServices:
    if actions is not None:
        # The routes read the saved gateway config on every request.
        get_config_path().write_text(
            json.dumps({"channels": {"websocket": {"filesActions": actions}}}),
            encoding="utf-8",
        )
    config = WebSocketConfig.model_validate({
        "enabled": True, "allowFrom": ["*"], "host": "127.0.0.1", "port": 29900,
        "path": "/ws", "websocketRequiresToken": False,
    })
    gateway = build_gateway_services(
        config=config,
        bus=MagicMock(),
        session_manager=None,
        static_dist_path=None,
        workspace_path=workspace,
        default_restrict_to_workspace=restrict,
        runtime_model_name=None,
        runtime_surface="browser",
        runtime_capabilities_overrides=None,
    )
    gateway.tokens.api_tokens["tok"] = time.monotonic() + 300.0
    return gateway


def _listing(gateway: GatewayServices, query: str = "", *, authorized: bool = True) -> Any:
    return gateway.http._handle_workspace_files(
        Request(f"/api/sessions/{_ENC}/files?{query}", _AUTH if authorized else Headers()),
        _ENC,
    )


def _search(gateway: GatewayServices, query: str, *, authorized: bool = True) -> Any:
    return gateway.http._handle_workspace_files_search(
        Request(f"/api/sessions/{_ENC}/files/search?{query}", _AUTH if authorized else Headers()),
        _ENC,
    )


def _download(gateway: GatewayServices, query: str, *, authorized: bool = True) -> Any:
    return gateway.http._handle_workspace_file_download(
        Request(f"/api/sessions/{_ENC}/files/download?{query}", _AUTH if authorized else Headers()),
        _ENC,
    )


def _content(gateway: GatewayServices, query: str, *, authorized: bool = True) -> Any:
    return gateway.http._handle_workspace_file_content(
        Request(f"/api/sessions/{_ENC}/files/content?{query}", _AUTH if authorized else Headers()),
        _ENC,
    )


def _payload(response: Any) -> dict[str, Any]:
    return json.loads(response.body.decode("utf-8"))


async def _post(
    client: TestClient, action: str, body: dict[str, Any], *, authorized: bool = True,
) -> Any:
    return await client.post(
        f"/api/sessions/{_ENC}/files/{action}",
        json=body,
        headers=_UPLOAD_HEADERS if authorized else {},
    )


async def _upload_client(gateway: GatewayServices) -> TestClient:
    app = web.Application()
    app.router.add_route("*", "/{tail:.*}", gateway.files.handle)
    client = TestClient(TestServer(app))
    await client.start_server()
    return client


def _workspace(tmp_path: Path) -> Path:
    workspace = tmp_path / "workspace"
    (workspace / "sub").mkdir(parents=True)
    (workspace / "sub" / "inner.txt").write_bytes(b"inner\n")
    (workspace / "notes.md").write_bytes(b"# notes\n")
    (workspace / ".secret").write_bytes(b"hidden\n")
    (workspace / "page.html").write_bytes(b"<script>alert(1)</script>")
    (workspace / "shape.svg").write_bytes(b"<svg xmlns='http://www.w3.org/2000/svg'/>")
    (workspace / "crlf.txt").write_bytes(b"first\r\nsecond\r\n")
    return workspace


def _link_directory(link: Path, target: Path) -> None:
    try:
        link.symlink_to(target, target_is_directory=True)
        return
    except (OSError, NotImplementedError) as exc:
        if os.name != "nt":
            pytest.skip(f"links are unavailable: {exc}")
    # Windows junctions need no elevated privileges, unlike directory symlinks.
    result = subprocess.run(
        ["cmd", "/c", "mklink", "/J", str(link), str(target)],
        capture_output=True, check=False,
    )
    if result.returncode != 0:  # pragma: no cover - host without link support
        pytest.skip("directory links are unavailable")


def _swap_directory_on_open(
    monkeypatch: pytest.MonkeyPatch, victim: Path, outside: Path,
) -> Path:
    """Replace *victim* with a link to *outside* just before it is first opened.

    This is the check-then-open race in one deterministic step: the request has
    already validated its path when the folder it points into is swapped.
    """
    real_open = os.open
    moved = victim.with_name(f"{victim.name}.original")
    swapped = False

    def swapping_open(path: Any, flags: int, mode: int = 0o777, *, dir_fd: int | None = None) -> int:
        nonlocal swapped
        if not swapped and dir_fd is None and Path(path).is_relative_to(victim):
            swapped = True
            os.rename(victim, moved)
            _link_directory(victim, outside)
        return real_open(path, flags, mode, dir_fd=dir_fd)

    monkeypatch.setattr(os, "open", swapping_open)
    return moved


def test_listing_requires_authentication_and_reports_entries(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    gateway = _gateway(workspace)

    assert _listing(gateway, authorized=False).status_code == 401

    response = _listing(gateway, "")
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    payload = _payload(response)
    assert "root" not in payload
    assert payload["path"] == ""
    assert payload["parent"] is None
    assert payload["truncated"] is False
    assert payload["can_upload"] is True
    names = [entry["name"] for entry in payload["entries"]]
    assert names == ["sub", "crlf.txt", "notes.md", "page.html", "shape.svg"]
    directory = payload["entries"][0]
    assert directory["kind"] == "directory"
    file_entry = payload["entries"][2]
    assert file_entry["kind"] == "file"
    assert file_entry["size"] == len(b"# notes\n")
    assert file_entry["modified"].endswith("+00:00")

    nested = _payload(_listing(gateway, "path=sub"))
    assert nested["path"] == "sub"
    assert nested["parent"] == ""
    assert [entry["name"] for entry in nested["entries"]] == ["inner.txt"]


def test_listing_hides_dotfiles_until_toggled(tmp_path: Path) -> None:
    gateway = _gateway(_workspace(tmp_path))
    hidden_names = [entry["name"] for entry in _payload(_listing(gateway, ""))["entries"]]
    assert ".secret" not in hidden_names
    shown = _payload(_listing(gateway, "hidden=1"))
    assert ".secret" in [entry["name"] for entry in shown["entries"]]


def test_listing_caps_large_directories(tmp_path: Path) -> None:
    workspace = tmp_path / "many"
    workspace.mkdir()
    for index in range(505):
        (workspace / f"file-{index:04d}.txt").write_bytes(b"x")
    payload = _payload(_listing(_gateway(workspace), ""))
    assert len(payload["entries"]) == 500
    assert payload["truncated"] is True


@pytest.mark.parametrize("raw", [
    "..",
    "../outside",
    "sub/../../outside",
    "/etc/passwd",
    "C:\\Windows",
    "C:/Windows",
    "\\\\server\\share",
    "~",
])
def test_listing_rejects_paths_outside_the_workspace(tmp_path: Path, raw: str) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_bytes(b"secret\n")
    gateway = _gateway(_workspace(tmp_path))
    response = _listing(gateway, f"path={quote(raw, safe='')}")
    assert response.status_code == 403


def test_listing_rejects_nul_bytes_and_missing_folders(tmp_path: Path) -> None:
    gateway = _gateway(_workspace(tmp_path))
    assert _listing(gateway, "path=sub%00x").status_code == 400
    assert _listing(gateway, "path=missing").status_code == 404
    assert _listing(gateway, "path=notes.md").status_code == 404


def test_link_outside_the_root_is_neither_listed_nor_downloadable(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_bytes(b"secret\n")
    _link_directory(workspace / "escape", outside)

    gateway = _gateway(workspace)
    names = [entry["name"] for entry in _payload(_listing(gateway, "hidden=1"))["entries"]]
    assert "escape" not in names
    assert _download(gateway, "path=escape/secret.txt").status_code == 403
    assert _listing(gateway, "path=escape").status_code == 403

    file_link = workspace / "escape.txt"
    try:
        file_link.symlink_to(outside / "secret.txt")
    except (OSError, NotImplementedError):  # pragma: no cover - host without link support
        return
    names = [entry["name"] for entry in _payload(_listing(gateway, "hidden=1"))["entries"]]
    assert "escape.txt" not in names
    assert _download(gateway, "path=escape.txt").status_code == 403


def test_links_inside_the_workspace_are_neither_listed_nor_downloadable(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    (workspace / "sub" / "target.txt").write_bytes(b"target\n")
    _link_directory(workspace / "alias-dir", workspace / "sub")
    file_link: Path | None = workspace / "alias.txt"
    try:
        file_link.symlink_to(workspace / "sub" / "target.txt")
    except (OSError, NotImplementedError):  # pragma: no cover - host without link support
        file_link = None
    gateway = _gateway(workspace)

    names = [entry["name"] for entry in _payload(_listing(gateway, "hidden=1"))["entries"]]
    assert "alias-dir" not in names
    assert _listing(gateway, "path=alias-dir").status_code == 403
    assert _download(gateway, "path=alias-dir/target.txt").status_code == 403
    if file_link is not None:
        assert "alias.txt" not in names
        assert _download(gateway, "path=alias.txt").status_code == 403
    # The file itself is untouched and still served.
    assert _download(gateway, "path=sub/target.txt").status_code == 200


def test_listing_reports_uploads_unavailable_inside_hidden_folders(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    (workspace / ".git" / "hooks").mkdir(parents=True)
    gateway = _gateway(workspace)

    assert _payload(_listing(gateway, ""))["can_upload"] is True
    assert _payload(_listing(gateway, "path=sub"))["can_upload"] is True
    assert _payload(_listing(gateway, "path=.git"))["can_upload"] is False
    assert _payload(_listing(gateway, "path=.git/hooks"))["can_upload"] is False


def test_download_sends_attachment_headers(tmp_path: Path) -> None:
    gateway = _gateway(_workspace(tmp_path))
    assert _download(gateway, "path=notes.md", authorized=False).status_code == 401

    response = _download(gateway, "path=notes.md")
    assert response.status_code == 200
    assert response.body == b"# notes\n"
    assert response.headers["Content-Disposition"] == (
        'attachment; filename="notes.md"; filename*=UTF-8\'\'notes.md'
    )
    assert response.headers["Content-Type"] == "application/octet-stream"
    assert response.headers["X-Content-Type-Options"] == "nosniff"
    assert response.headers["Cache-Control"] == "no-store"

    # Bytes reach the browser exactly as stored, line endings included.
    assert _download(gateway, "path=crlf.txt").body == b"first\r\nsecond\r\n"

    for name in ("page.html", "shape.svg"):
        markup = _download(gateway, f"path={name}")
        assert markup.status_code == 200
        assert markup.headers["Content-Disposition"].startswith("attachment;")
        assert markup.headers["Content-Type"] == "application/octet-stream"

    assert _download(gateway, "path=missing.txt").status_code == 404
    assert _download(gateway, "path=sub").status_code == 404
    assert _download(gateway, f"path={quote('../outside/secret.txt', safe='')}").status_code == 403


def test_download_accepts_the_token_query_parameter(tmp_path: Path) -> None:
    gateway = _gateway(_workspace(tmp_path))
    response = _download(gateway, "path=notes.md&token=tok", authorized=False)
    assert response.status_code == 200
    assert response.body == b"# notes\n"
    assert _download(gateway, "path=notes.md&token=wrong", authorized=False).status_code == 401


def test_download_refuses_a_file_above_the_size_cap(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    with (workspace / "big.bin").open("wb") as handle:
        handle.truncate(MAX_DOWNLOAD_BYTES + 1)
    gateway = _gateway(workspace)

    response = _download(gateway, "path=big.bin")
    assert response.status_code == 413
    assert b"download limit" in bytes(response.body)
    assert _download(gateway, "path=notes.md").status_code == 200


def test_download_refuses_a_folder_swapped_for_a_link_before_the_open(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = _workspace(tmp_path)
    (workspace / "sub" / "deeper").mkdir()
    (workspace / "sub" / "deeper" / "inner.txt").write_bytes(b"workspace copy\n")
    outside = tmp_path / "outside"
    (outside / "deeper").mkdir(parents=True)
    (outside / "deeper" / "inner.txt").write_bytes(b"outside secret\n")
    gateway = _gateway(workspace)
    moved = _swap_directory_on_open(monkeypatch, workspace / "sub", outside)

    response = _download(gateway, "path=sub/deeper/inner.txt")
    assert response.status_code == 403
    assert b"outside secret" not in bytes(response.body)
    assert (moved / "deeper" / "inner.txt").read_bytes() == b"workspace copy\n"


@pytest.mark.asyncio
async def test_upload_stores_a_file_and_refuses_to_overwrite(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    gateway = _gateway(workspace)
    client = await _upload_client(gateway)
    try:
        response = await client.post(
            f"{_UPLOAD_PATH}?path=sub",
            data=b"uploaded body",
            headers={**_UPLOAD_HEADERS, "X-File-Name": "new.txt"},
        )
        assert response.status == 201
        assert await response.json() == {"name": "new.txt", "path": "sub/new.txt", "size": 13}
        assert (workspace / "sub" / "new.txt").read_bytes() == b"uploaded body"

        conflict = await client.post(
            f"{_UPLOAD_PATH}?path=sub",
            data=b"second body",
            headers={**_UPLOAD_HEADERS, "X-File-Name": "new.txt"},
        )
        assert conflict.status == 409
        assert (await conflict.json())["error"] == "a file with this name already exists"
        assert (workspace / "sub" / "new.txt").read_bytes() == b"uploaded body"
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_upload_requires_authentication_and_a_known_session(tmp_path: Path) -> None:
    gateway = _gateway(_workspace(tmp_path))
    client = await _upload_client(gateway)
    try:
        anonymous = await client.post(
            _UPLOAD_PATH, data=b"x", headers={"X-File-Name": "anon.txt"},
        )
        assert anonymous.status == 401
        assert (await anonymous.json())["error"] == "unauthorized"
        for path in (
            "/api/sessions/telegram%3A1/files/upload",
            f"/api/sessions/{quote(_KEY, safe='').replace('%3A', '%253A')}/files/upload",
        ):
            other = await client.post(
                path, data=b"x", headers={**_UPLOAD_HEADERS, "X-File-Name": "anon.txt"},
            )
            assert other.status == 404, path
            assert (await other.json())["error"] == "session not found"
        assert not any(path.name == "anon.txt" for path in tmp_path.rglob("*"))
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_upload_is_allowed_in_a_restricted_workspace(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    gateway = _gateway(workspace, restrict=True)
    assert gateway.workspaces.scope_for_session_key(_KEY).restrict_to_workspace is True
    client = await _upload_client(gateway)
    try:
        response = await client.post(
            _UPLOAD_PATH, data=b"x",
            headers={**_UPLOAD_HEADERS, "X-File-Name": "allowed.txt"},
        )
        assert response.status == 201
        assert (workspace / "allowed.txt").read_bytes() == b"x"
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_upload_refuses_hidden_folders(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    (workspace / ".git" / "hooks").mkdir(parents=True)
    _link_directory(workspace / "alias", workspace / ".git" / "hooks")
    gateway = _gateway(workspace)
    client = await _upload_client(gateway)
    try:
        for directory in (".git", ".git/hooks", "alias"):
            response = await client.post(
                f"{_UPLOAD_PATH}?path={quote(directory, safe='')}",
                data=b"x",
                headers={**_UPLOAD_HEADERS, "X-File-Name": "pre-commit"},
            )
            assert response.status == 403, directory
            assert (await response.json())["error"] == (
                "uploads into hidden folders are not allowed"
            )
        assert not list((workspace / ".git").rglob("pre-commit"))

        visible = await client.post(
            f"{_UPLOAD_PATH}?path=sub",
            data=b"x",
            headers={**_UPLOAD_HEADERS, "X-File-Name": "visible.txt"},
        )
        assert visible.status == 201
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_upload_rejects_unsafe_names_and_directories(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    gateway = _gateway(workspace)
    client = await _upload_client(gateway)
    try:
        for name, directory, status in (
            ("..", "", 400),
            ("plain.txt", "../outside", 403),
            ("plain.txt", "missing", 404),
            # A drive prefix is refused, never stripped into another file name.
            ("C:x", "", 400),
            ("C:NUL", "", 400),
        ):
            response = await client.post(
                f"{_UPLOAD_PATH}?path={quote(directory, safe='')}",
                data=b"x",
                headers={**_UPLOAD_HEADERS, "X-File-Name": name},
            )
            assert response.status == status, (name, directory)
        assert not (outside / "plain.txt").exists()

        # A name carrying path separators is reduced to its last component.
        for name, stored in (("../escape.txt", "escape.txt"), ("nested/child.txt", "child.txt")):
            response = await client.post(
                _UPLOAD_PATH, data=b"x",
                headers={**_UPLOAD_HEADERS, "X-File-Name": name},
            )
            assert response.status == 201, name
            assert (await response.json())["name"] == stored
            assert (workspace / stored).read_bytes() == b"x"
        assert not (tmp_path / "escape.txt").exists()
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_upload_rejects_an_oversized_body(tmp_path: Path) -> None:
    gateway = _gateway(_workspace(tmp_path))
    client = await _upload_client(gateway)
    try:
        response = await client.post(
            _UPLOAD_PATH,
            data=b"x" * (gateway.files.limits.max_file_bytes + 1),
            headers={**_UPLOAD_HEADERS, "X-File-Name": "big.bin"},
        )
        assert response.status == 413
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_upload_accepts_expect_100_continue(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    gateway = _gateway(workspace)
    client = await _upload_client(gateway)
    try:
        response = await client.post(
            _UPLOAD_PATH,
            data=b"continued body",
            headers={
                **_UPLOAD_HEADERS,
                "X-File-Name": "expect.txt",
                "Expect": "100-continue",
            },
        )
        assert response.status == 201
        assert (workspace / "expect.txt").read_bytes() == b"continued body"
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_upload_refuses_a_folder_swapped_for_a_link_before_the_open(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = _workspace(tmp_path)
    (workspace / "sub" / "deeper").mkdir()
    outside = tmp_path / "outside"
    (outside / "deeper").mkdir(parents=True)
    gateway = _gateway(workspace)
    client = await _upload_client(gateway)
    try:
        moved = _swap_directory_on_open(monkeypatch, workspace / "sub", outside)
        response = await client.post(
            f"{_UPLOAD_PATH}?path=sub/deeper",
            data=b"planted",
            headers={**_UPLOAD_HEADERS, "X-File-Name": "hook.txt"},
        )
        assert response.status == 403
        assert not (outside / "deeper" / "hook.txt").exists()
        assert not (moved / "deeper" / "hook.txt").exists()
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_upload_refuses_a_folder_swapped_for_a_hidden_link_before_the_open(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = _workspace(tmp_path)
    (workspace / ".git" / "hooks" / "deeper").mkdir(parents=True)
    (workspace / "sub" / "deeper").mkdir()
    gateway = _gateway(workspace)
    client = await _upload_client(gateway)
    try:
        moved = _swap_directory_on_open(monkeypatch, workspace / "sub", workspace / ".git" / "hooks")
        response = await client.post(
            f"{_UPLOAD_PATH}?path=sub/deeper",
            data=b"planted",
            headers={**_UPLOAD_HEADERS, "X-File-Name": "pre-commit"},
        )
        assert response.status == 403
        assert (await response.json())["error"] == "uploads into hidden folders are not allowed"
        assert not (workspace / ".git" / "hooks" / "deeper" / "pre-commit").exists()
        assert not (moved / "deeper" / "pre-commit").exists()
    finally:
        await client.close()


def test_search_walks_subfolders_and_reports_workspace_paths(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    (workspace / "sub" / "deeper").mkdir()
    (workspace / "sub" / "deeper" / "inner-notes.txt").write_bytes(b"deep\n")
    gateway = _gateway(workspace)

    assert _search(gateway, "q=inner", authorized=False).status_code == 401

    response = _search(gateway, "q=INNER")
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    payload = _payload(response)
    assert payload["path"] == ""
    assert payload["query"] == "INNER"
    assert payload["truncated"] is False
    assert [entry["path"] for entry in payload["entries"]] == ["sub/deeper/inner-notes.txt", "sub/inner.txt"]
    match = payload["entries"][0]
    assert match["name"] == "inner-notes.txt"
    assert match["kind"] == "file"
    assert match["size"] == len(b"deep\n")
    assert match["modified"].endswith("+00:00")

    # The search starts at the folder that is open, never above it.
    scoped = _payload(_search(gateway, "q=inner&path=sub"))
    assert scoped["path"] == "sub"
    assert [entry["path"] for entry in scoped["entries"]] == ["sub/deeper/inner-notes.txt", "sub/inner.txt"]

    # A folder name matches too, so a result can be opened in the panel.
    folders = _payload(_search(gateway, "q=sub"))
    assert [(entry["path"], entry["kind"]) for entry in folders["entries"]] == [("sub", "directory")]

    assert _search(gateway, "q=").status_code == 400
    assert _search(gateway, "").status_code == 400
    assert _search(gateway, f"q={'x' * 201}").status_code == 400
    assert _search(gateway, "q=inner&path=missing").status_code == 404
    assert _search(gateway, "q=inner&path=notes.md").status_code == 404


@pytest.mark.parametrize("raw", ["..", "../outside", "sub/../../outside", "/etc", "C:\\Windows", "~"])
def test_search_rejects_paths_outside_the_workspace(tmp_path: Path, raw: str) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_bytes(b"secret\n")
    gateway = _gateway(_workspace(tmp_path))
    response = _search(gateway, f"q=secret&path={quote(raw, safe='')}")
    assert response.status_code == 403


def test_search_never_crosses_a_link_out_of_the_workspace(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "leaked.txt").write_bytes(b"leaked\n")
    _link_directory(workspace / "escape", outside)
    _link_directory(workspace / "sub" / "alias", outside)
    gateway = _gateway(workspace)

    payload = _payload(_search(gateway, "q=leaked&hidden=1"))
    assert payload["entries"] == []
    assert _search(gateway, "q=leaked&path=escape").status_code == 403


def test_search_skips_links_inside_the_workspace(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    (workspace / "sub" / "target.txt").write_bytes(b"target\n")
    _link_directory(workspace / "alias-dir", workspace / "sub")
    gateway = _gateway(workspace)

    payload = _payload(_search(gateway, "q=target&hidden=1"))
    assert [entry["path"] for entry in payload["entries"]] == ["sub/target.txt"]
    assert "alias-dir" not in [entry["path"] for entry in payload["entries"]]


def test_search_hides_dotfiles_until_toggled(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    (workspace / ".git" / "hooks").mkdir(parents=True)
    (workspace / ".git" / "hooks" / "notes-hook").write_bytes(b"hook\n")
    (workspace / "sub" / ".inner-notes").write_bytes(b"hidden\n")
    gateway = _gateway(workspace)

    visible = _payload(_search(gateway, "q=notes"))
    assert [entry["path"] for entry in visible["entries"]] == ["notes.md"]

    shown = _payload(_search(gateway, "q=notes&hidden=1"))
    assert [entry["path"] for entry in shown["entries"]] == [
        ".git/hooks/notes-hook", "notes.md", "sub/.inner-notes",
    ]


def test_search_caps_matches_and_reports_truncation(tmp_path: Path) -> None:
    workspace = tmp_path / "many"
    (workspace / "deep").mkdir(parents=True)
    for index in range(MAX_SEARCH_RESULTS + 25):
        (workspace / "deep" / f"match-{index:04d}.txt").write_bytes(b"x")
    gateway = _gateway(workspace)

    payload = _payload(_search(gateway, "q=match"))
    assert len(payload["entries"]) == MAX_SEARCH_RESULTS
    assert payload["truncated"] is True
    assert payload["scanned"] <= 20_000

    nothing = _payload(_search(gateway, "q=absent"))
    assert nothing["entries"] == []
    assert nothing["truncated"] is False


def test_search_stops_walking_at_the_scanned_entry_cap(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    for index in range(40):
        (workspace / f"filler-{index:03d}.txt").write_bytes(b"x")
    scope = _gateway(workspace).workspaces.scope_for_session_key(_KEY)

    payload = workspace_files_search("", scope=scope, query="inner", max_scanned=10)
    assert payload["scanned"] == 10
    assert payload["truncated"] is True
    assert payload["entries"] == []


@pytest.mark.skipif(os.name != "nt", reason="device names and streams are Windows-only")
@pytest.mark.asyncio
async def test_windows_device_names_and_streams_are_refused(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    gateway = _gateway(workspace)
    client = await _upload_client(gateway)
    try:
        for name in ("NUL", "con", "aux.js", "COM1.txt", "lpt9", "prn.tar.gz"):
            response = await client.post(
                _UPLOAD_PATH, data=b"x", headers={**_UPLOAD_HEADERS, "X-File-Name": name},
            )
            assert response.status == 400, name
            assert (await response.json())["error"] == "invalid file name"
        assert not any(path.name.lower() == "aux.js" for path in workspace.rglob("*"))

        assert _listing(gateway, "path=notes.md%3Ahidden").status_code == 400
        assert _listing(gateway, "path=sub%3Astream").status_code == 400
        assert _download(gateway, "path=notes.md%3Ahidden").status_code == 400
    finally:
        await client.close()


def test_listing_reports_the_enabled_actions(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    assert _payload(_listing(_gateway(workspace), ""))["actions"] == _ACTIONS_OFF
    enabled = _payload(_listing(_gateway(workspace, actions={"delete": True}), ""))
    assert enabled["actions"] == {**_ACTIONS_OFF, "delete": True}


@pytest.mark.asyncio
async def test_every_action_is_refused_until_it_is_enabled(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    gateway = _gateway(workspace)
    client = await _upload_client(gateway)
    try:
        assert (await _post(client, "mkdir", {"path": "", "name": "new"}, authorized=False)).status == 401
        assert (await _post(client, "mkdir", {"path": "", "name": "new"})).status == 403
        assert (await _post(client, "move", {"path": "notes.md", "target": "renamed.md"})).status == 403
        assert (await _post(client, "delete", {"path": "notes.md"})).status == 403
        assert (await _post(client, "content", {"path": "notes.md", "content": "x", "version": "v"})).status == 403
        overwrite = await client.post(
            f"{_UPLOAD_PATH}?overwrite=1", data=b"x",
            headers={**_UPLOAD_HEADERS, "X-File-Name": "notes.md"},
        )
        assert overwrite.status == 403
        assert _content(gateway, "path=notes.md").status_code == 403
        assert _content(gateway, "path=notes.md", authorized=False).status_code == 401
        assert (workspace / "notes.md").read_bytes() == b"# notes\n"
        assert not (workspace / "new").exists()
        assert not (workspace / ".trash").exists()
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_enabled_actions_create_rename_move_and_trash(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    (workspace / ".git" / "hooks").mkdir(parents=True)
    (workspace / ".git" / "hooks" / "pre-commit").write_bytes(b"hook\n")
    gateway = _gateway(workspace, actions={"createFolders": True, "renameMove": True, "delete": True})
    client = await _upload_client(gateway)
    try:
        created = await _post(client, "mkdir", {"path": "sub", "name": "docs"})
        assert created.status == 200
        assert await created.json() == {"name": "docs", "path": "sub/docs"}
        assert (workspace / "sub" / "docs").is_dir()
        # A name is sanitised like an upload name, and an existing target is refused.
        assert (await _post(client, "mkdir", {"path": "", "name": ".."})).status == 400
        assert (await _post(client, "mkdir", {"path": "", "name": "notes.md"})).status == 409
        assert (await _post(client, "mkdir", {"path": ".git", "name": "new"})).status == 403
        assert (await _post(client, "mkdir", {"path": "missing", "name": "new"})).status == 404

        moved = await _post(client, "move", {"path": "sub/inner.txt", "target": "sub/docs/renamed.txt"})
        assert moved.status == 200
        assert await moved.json() == {"path": "sub/docs/renamed.txt"}
        assert (workspace / "sub" / "docs" / "renamed.txt").read_bytes() == b"inner\n"
        assert (await _post(client, "move", {"path": "notes.md", "target": "sub/docs/renamed.txt"})).status == 409
        assert (await _post(client, "move", {"path": "notes.md", "target": ".git/notes.md"})).status == 403
        assert (await _post(client, "move", {"path": ".git/hooks/pre-commit", "target": "pre-commit"})).status == 403
        assert (await _post(client, "move", {"path": "", "target": "elsewhere"})).status == 403
        assert (await _post(client, "move", {"path": "sub", "target": "sub/docs/sub"})).status == 400

        deleted = await _post(client, "delete", {"path": "sub/docs"})
        assert deleted.status == 200
        trash = (await deleted.json())["trash"]
        assert trash.startswith(".trash/") and trash.endswith("/sub/docs")
        assert (workspace / trash / "renamed.txt").read_bytes() == b"inner\n"
        assert not (workspace / "sub" / "docs").exists()
        assert (workspace / "notes.md").read_bytes() == b"# notes\n"
        # The root and everything in the trash are never deleted.
        assert (await _post(client, "delete", {"path": ""})).status == 403
        assert (await _post(client, "delete", {"path": ".trash"})).status == 403
        assert (await _post(client, "delete", {"path": trash})).status == 403
        assert (await _post(client, "delete", {"path": "missing.txt"})).status == 404
    finally:
        await client.close()


@pytest.mark.parametrize("raw", [
    "..",
    "../outside",
    "sub/../../outside",
    "/etc/passwd",
    "C:\\Windows",
    "\\\\server\\share",
    "~",
])
@pytest.mark.asyncio
async def test_actions_reject_paths_outside_the_workspace(tmp_path: Path, raw: str) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_bytes(b"secret\n")
    workspace = _workspace(tmp_path)
    client = await _upload_client(_gateway(workspace, actions=_ACTIONS_ON))
    try:
        for action, body in (
            ("move", {"path": raw, "target": "moved.txt"}),
            ("move", {"path": "notes.md", "target": raw}),
            ("delete", {"path": raw}),
            ("content", {"path": raw, "content": "x", "version": "v"}),
        ):
            assert (await _post(client, action, body)).status == 403, (action, body)
        assert (workspace / "notes.md").read_bytes() == b"# notes\n"
        assert (outside / "secret.txt").read_bytes() == b"secret\n"
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_actions_never_cross_a_link(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_bytes(b"secret\n")
    _link_directory(workspace / "escape", outside)
    _link_directory(workspace / "alias", workspace / "sub")
    file_link = workspace / "escape.txt"
    try:
        file_link.symlink_to(outside / "secret.txt")
    except (OSError, NotImplementedError):  # pragma: no cover - host without link support
        file_link = None
    gateway = _gateway(workspace, actions=_ACTIONS_ON)
    client = await _upload_client(gateway)
    try:
        attempts = [
            ("move", {"path": "escape/secret.txt", "target": "stolen.txt"}),
            ("move", {"path": "notes.md", "target": "escape/notes.md"}),
            ("move", {"path": "alias/inner.txt", "target": "inner.txt"}),
            ("delete", {"path": "escape/secret.txt"}),
            ("delete", {"path": "alias"}),
            ("content", {"path": "escape/secret.txt", "content": "x", "version": "v"}),
            ("mkdir", {"path": "escape", "name": "new"}),
        ]
        if file_link is not None:
            attempts.append(("content", {"path": "escape.txt", "content": "x", "version": "v"}))
            attempts.append(("delete", {"path": "escape.txt"}))
        for action, body in attempts:
            assert (await _post(client, action, body)).status == 403, (action, body)
        assert _content(gateway, "path=escape/secret.txt").status_code == 403
        assert (outside / "secret.txt").read_bytes() == b"secret\n"
        assert (workspace / "notes.md").read_bytes() == b"# notes\n"
        assert (workspace / "sub" / "inner.txt").exists()
        assert not (workspace / ".trash").exists()
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_edit_saves_the_opened_version_and_refuses_a_conflict(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    gateway = _gateway(workspace, actions={"editText": True})
    opened = _payload(_content(gateway, "path=notes.md"))
    assert opened["path"] == "notes.md"
    assert opened["content"] == "# notes\n"
    assert opened["size"] == len(b"# notes\n")
    client = await _upload_client(gateway)
    try:
        saved = await _post(
            client, "content", {"path": "notes.md", "content": "# edited\n", "version": opened["version"]},
        )
        assert saved.status == 200
        assert (workspace / "notes.md").read_bytes() == b"# edited\n"

        # The file changed since it was opened: the stale version is refused.
        (workspace / "notes.md").write_bytes(b"# changed elsewhere\n")
        conflict = await _post(
            client, "content", {"path": "notes.md", "content": "# late\n", "version": opened["version"]},
        )
        assert conflict.status == 409
        assert (await conflict.json())["error"] == "the file changed since it was opened"
        assert (workspace / "notes.md").read_bytes() == b"# changed elsewhere\n"

        assert (await _post(client, "content", {"path": "notes.md", "content": "x"})).status == 400
        assert (await _post(client, "content", {"path": "sub", "content": "x", "version": "v"})).status == 404
        # The same content saved again is accepted with the current version.
        again = _payload(_content(gateway, "path=notes.md"))
        unchanged = await _post(
            client, "content",
            {"path": "notes.md", "content": "# changed elsewhere\n", "version": again["version"]},
        )
        assert unchanged.status == 200
    finally:
        await client.close()


def test_edit_refuses_binary_and_oversized_files(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    (workspace / "blob.bin").write_bytes(b"\x00\x01\x02")
    (workspace / "latin.txt").write_bytes(b"caf\xe9\n")
    with (workspace / "big.txt").open("wb") as handle:
        handle.truncate(MAX_EDIT_BYTES + 1)
    gateway = _gateway(workspace, actions={"editText": True})

    assert _content(gateway, "path=blob.bin").status_code == 415
    assert _content(gateway, "path=latin.txt").status_code == 415
    assert _content(gateway, "path=big.txt").status_code == 413
    assert _content(gateway, "path=sub").status_code == 404
    assert _content(gateway, "path=missing.txt").status_code == 404
    assert _content(gateway, "path=crlf.txt").status_code == 200


@pytest.mark.asyncio
async def test_overwrite_needs_the_flag_and_replaces_only_a_file(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    client = await _upload_client(_gateway(workspace, actions={"overwriteUploads": True}))
    headers = {**_UPLOAD_HEADERS, "X-File-Name": "notes.md"}
    try:
        refused = await client.post(_UPLOAD_PATH, data=b"replacement", headers=headers)
        assert refused.status == 409
        assert (workspace / "notes.md").read_bytes() == b"# notes\n"

        replaced = await client.post(f"{_UPLOAD_PATH}?overwrite=1", data=b"replacement", headers=headers)
        assert replaced.status == 201
        assert await replaced.json() == {"name": "notes.md", "path": "notes.md", "size": 11}
        assert (workspace / "notes.md").read_bytes() == b"replacement"
        assert not list(workspace.glob(".upload-*.tmp"))

        folder = await client.post(
            f"{_UPLOAD_PATH}?overwrite=1", data=b"x",
            headers={**_UPLOAD_HEADERS, "X-File-Name": "sub"},
        )
        assert folder.status == 409
        assert (workspace / "sub").is_dir()
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_overwrite_never_follows_a_link(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_bytes(b"secret\n")
    file_link = workspace / "escape.txt"
    try:
        file_link.symlink_to(outside / "secret.txt")
    except (OSError, NotImplementedError):  # pragma: no cover - host without link support
        pytest.skip("file links are unavailable")
    client = await _upload_client(_gateway(workspace, actions={"overwriteUploads": True}))
    try:
        response = await client.post(
            f"{_UPLOAD_PATH}?overwrite=1", data=b"replacement",
            headers={**_UPLOAD_HEADERS, "X-File-Name": "escape.txt"},
        )
        assert response.status == 403
        assert (outside / "secret.txt").read_bytes() == b"secret\n"
    finally:
        await client.close()


def _swap_during_call(
    monkeypatch: pytest.MonkeyPatch,
    victim: Path,
    outside: Path,
    call: str,
    *,
    mirror: bool = False,
) -> Path:
    """Run one filesystem call with *victim* replaced by a link to *outside*.

    The real folder is back in place when the call returns, so a lookup of the
    same path afterwards sees the innocent folder again: the state that a
    check made after the mutation has to recognise as an escape.
    """
    real_call = getattr(os, call)
    real_rename = os.rename
    moved = victim.with_name(f"{victim.name}.original")

    def patched(*args: Any, **kwargs: Any) -> Any:
        real_rename(victim, moved)
        _link_directory(victim, outside)
        try:
            if mirror:
                # The caller keeps the link target in step with the real tree.
                Path(args[1]).parent.mkdir(parents=True, exist_ok=True)
            return real_call(*args, **kwargs)
        finally:
            try:
                os.unlink(victim)
            except OSError:
                os.rmdir(victim)
            real_rename(moved, victim)

    monkeypatch.setattr(os, call, patched)
    return moved


@pytest.mark.asyncio
async def test_edit_refuses_hidden_files_and_folders(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    (workspace / ".git" / "hooks").mkdir(parents=True)
    (workspace / ".git" / "config").write_bytes(b"[core]\n")
    (workspace / ".git" / "hooks" / "pre-commit").write_bytes(b"hook\n")
    gateway = _gateway(workspace, actions={"editText": True})
    client = await _upload_client(gateway)
    try:
        for path in (".git/config", ".git/hooks/pre-commit", ".secret"):
            assert _content(gateway, f"path={path}").status_code == 403, path
            response = await _post(client, "content", {"path": path, "content": "x", "version": "v"})
            assert response.status == 403, path
        assert (workspace / ".git" / "config").read_bytes() == b"[core]\n"
        assert (workspace / ".git" / "hooks" / "pre-commit").read_bytes() == b"hook\n"
        assert (workspace / ".secret").read_bytes() == b"hidden\n"
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_move_never_takes_a_hidden_entry_out_of_its_place(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    (workspace / ".git" / "hooks").mkdir(parents=True)
    (workspace / ".git" / "hooks" / "pre-commit").write_bytes(b"hook\n")
    (workspace / ".trash" / "20260101T000000000000Z").mkdir(parents=True)
    (workspace / ".trash" / "20260101T000000000000Z" / "old.txt").write_bytes(b"old\n")
    client = await _upload_client(_gateway(workspace, actions=_ACTIONS_ON))
    try:
        for source, target in (
            (".trash", "trash"),
            (".git", "git"),
            (".secret", "secret.txt"),
            (".git/hooks/pre-commit", "pre-commit"),
            ("notes.md", ".trash/notes.md"),
            ("notes.md", ".git/notes.md"),
        ):
            response = await _post(client, "move", {"path": source, "target": target})
            assert response.status == 403, (source, target)
        # A hidden target name is refused as an invalid name before it is used.
        hidden_name = await _post(client, "move", {"path": "notes.md", "target": ".hidden-notes"})
        assert hidden_name.status == 400
        assert (workspace / ".git").is_dir()
        assert (workspace / ".trash").is_dir()
        assert (workspace / ".git" / "hooks" / "pre-commit").read_bytes() == b"hook\n"
        assert (workspace / ".trash" / "20260101T000000000000Z" / "old.txt").read_bytes() == b"old\n"
        assert (workspace / ".secret").read_bytes() == b"hidden\n"
        assert (workspace / "notes.md").read_bytes() == b"# notes\n"
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_actions_refuse_a_folder_swapped_for_a_link_around_the_call(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = _workspace(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    client = await _upload_client(_gateway(workspace, actions=_ACTIONS_ON))
    try:
        # A rename that runs through a link leaves nothing at the target path.
        _swap_during_call(monkeypatch, workspace / "sub", outside, "rename")
        moved = await _post(client, "move", {"path": "notes.md", "target": "sub/renamed.md"})
        assert moved.status == 403
        assert not (workspace / "sub" / "renamed.md").exists()
        monkeypatch.undo()

        # A folder created through a link is not at the path that was asked for.
        _swap_during_call(monkeypatch, workspace / "sub", outside, "mkdir")
        created = await _post(client, "mkdir", {"path": "sub", "name": "docs"})
        assert created.status == 403
        assert not (workspace / "sub" / "docs").exists()
        monkeypatch.undo()

        # A deletion that ran through a link is not in the trash it reports.
        _swap_during_call(monkeypatch, workspace / ".trash", outside, "rename", mirror=True)
        deleted = await _post(client, "delete", {"path": "notes.md"})
        assert deleted.status == 403
        assert not list((workspace / ".trash").rglob("notes.md"))
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_edit_replaces_the_file_only_when_the_whole_save_succeeds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = _workspace(tmp_path)
    gateway = _gateway(workspace, actions={"editText": True})
    opened = _payload(_content(gateway, "path=notes.md"))
    before = os.stat(workspace / "notes.md")
    client = await _upload_client(gateway)
    try:
        # A failure while the new text is written leaves the file as it was.
        real_fsync = os.fsync

        def failing_fsync(fd: int) -> None:
            raise OSError("no space left on device")

        monkeypatch.setattr(os, "fsync", failing_fsync)
        failed = await _post(
            client, "content",
            {"path": "notes.md", "content": "# edited\n", "version": opened["version"]},
        )
        assert failed.status == 400
        assert (workspace / "notes.md").read_bytes() == b"# notes\n"
        assert not list(workspace.glob(".edit-*.tmp"))
        monkeypatch.setattr(os, "fsync", real_fsync)

        # A save that completes replaces the file instead of rewriting it in place.
        saved = await _post(
            client, "content",
            {"path": "notes.md", "content": "# edited\n", "version": opened["version"]},
        )
        assert saved.status == 200
        assert (workspace / "notes.md").read_bytes() == b"# edited\n"
        assert not list(workspace.glob(".edit-*.tmp"))
        after = os.stat(workspace / "notes.md")
        if before.st_ino:
            assert (after.st_dev, after.st_ino) != (before.st_dev, before.st_ino)
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_edit_rechecks_the_version_before_it_replaces_the_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = _workspace(tmp_path)
    gateway = _gateway(workspace, actions={"editText": True})
    opened = _payload(_content(gateway, "path=notes.md"))
    client = await _upload_client(gateway)
    try:
        real_fsync = os.fsync

        def racing_fsync(fd: int) -> None:
            real_fsync(fd)
            # Another writer saves the file while this save is still in flight.
            (workspace / "notes.md").write_bytes(b"# saved elsewhere\n")

        monkeypatch.setattr(os, "fsync", racing_fsync)
        response = await _post(
            client, "content",
            {"path": "notes.md", "content": "# mine\n", "version": opened["version"]},
        )
        assert response.status == 409
        assert (workspace / "notes.md").read_bytes() == b"# saved elsewhere\n"
        assert not list(workspace.glob(".edit-*.tmp"))
    finally:
        await client.close()


@pytest.mark.skipif(os.name != "nt", reason="case-insensitive paths are Windows-only")
@pytest.mark.asyncio
async def test_delete_refuses_the_trash_whatever_its_case(tmp_path: Path) -> None:
    workspace = _workspace(tmp_path)
    bucket = workspace / ".trash" / "20260101T000000000000Z"
    bucket.mkdir(parents=True)
    (bucket / "notes.md").write_bytes(b"# notes\n")
    client = await _upload_client(_gateway(workspace, actions=_ACTIONS_ON))
    try:
        for path in (".TRASH", ".Trash", ".TRASH/20260101T000000000000Z/notes.md"):
            response = await _post(client, "delete", {"path": path})
            assert response.status == 403, path
        assert (bucket / "notes.md").read_bytes() == b"# notes\n"
    finally:
        await client.close()
