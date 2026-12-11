from __future__ import annotations

import asyncio
import base64
import json
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote, urlencode

import pytest
from websockets.datastructures import Headers
from websockets.http11 import Request

from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.security.workspace_access import default_workspace_scope
from nanobot.session.manager import SessionManager
from nanobot.webui import document_preview
from nanobot.webui.document_preview import document_preview_payload
from nanobot.webui.file_preview import WebUIFilePreviewError
from nanobot.webui.gateway_services import build_gateway_services

PDF_BYTES = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< >>\n%%EOF\n"
SESSION_KEY = "websocket:browser"


@pytest.fixture
async def gateway(tmp_path, monkeypatch):
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path / "data")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    sessions = SessionManager(workspace, sessions_root=tmp_path / "sessions")
    services = build_gateway_services(
        config=WebSocketConfig(), bus=MessageBus(), session_manager=sessions,
        static_dist_path=None, workspace_path=workspace,
        default_restrict_to_workspace=True,
        runtime_model_name=lambda: "test-model", runtime_surface="gateway",
        runtime_capabilities_overrides=None, config_path=tmp_path / "config.json",
        channel_runtime_status=lambda: {},
    )
    token = services.tokens.issue_api_token(60)
    connection = SimpleNamespace(remote_address=("127.0.0.1", 12345))
    session = sessions.get_or_create(SESSION_KEY)
    session.add_message("user", "hello")
    sessions.save(session)

    async def get(path, *, authenticated=True):
        headers = Headers({"Authorization": f"Bearer {token}"}) if authenticated else Headers()
        return await services.http.dispatch(connection, Request(path, headers))

    try:
        yield workspace, get
    finally:
        await sessions.state.aclose()


def _preview_path(path: str) -> str:
    return f"/api/sessions/{quote(SESSION_KEY, safe='')}/document-preview?{urlencode({'path': path})}"


class _FakeProcess:
    def __init__(self, returncode: int = 0, *, hang: bool = False, produce=None) -> None:
        self.returncode = returncode
        self._hang = hang
        self._produce = produce
        self.killed = False

    async def communicate(self):
        if self._produce is not None:
            self._produce()
        if self._hang:
            await asyncio.sleep(3600)
        return (b"", b"")

    def kill(self) -> None:
        self.killed = True
        self.returncode = -9

    async def wait(self) -> int:
        return self.returncode


def _soffice_factory(*, returncode: int = 0, hang: bool = False, pdf: bytes = PDF_BYTES):
    async def factory(*command, **kwargs):
        outdir = Path(command[command.index("--outdir") + 1])
        source = Path(command[-1])

        def produce() -> None:
            (outdir / f"{source.stem}.pdf").write_bytes(pdf)

        return _FakeProcess(returncode, hang=hang, produce=produce if returncode == 0 else None)

    return factory


async def test_document_preview_requires_auth_and_guarded_path(gateway, tmp_path):
    workspace, get = gateway
    (workspace / "report.pdf").write_bytes(PDF_BYTES)

    assert (await get(_preview_path("report.pdf"), authenticated=False)).status_code == 401

    outside = tmp_path / "outside.pdf"
    outside.write_bytes(PDF_BYTES)
    assert (await get(_preview_path(str(outside)))).status_code == 403
    assert (await get(_preview_path("missing.pdf"))).status_code == 404

    (workspace / "notes.txt").write_text("plain text", encoding="utf-8")
    assert (await get(_preview_path("notes.txt"))).status_code == 415


async def test_pdf_passthrough_and_size_limit(gateway, monkeypatch):
    workspace, get = gateway
    (workspace / "report.pdf").write_bytes(PDF_BYTES)

    response = await get(_preview_path("report.pdf"))
    assert response.status_code == 200
    body = json.loads(response.body)
    assert body["kind"] == "pdf"
    assert body["mime_type"] == "application/pdf"
    assert base64.b64decode(body["data_url"].split(",", 1)[1]) == PDF_BYTES
    assert body["download_url"].startswith("/api/media/")

    monkeypatch.setattr(document_preview, "MAX_DOCUMENT_PREVIEW_BYTES", 8)
    too_large = await get(_preview_path("report.pdf"))
    assert too_large.status_code == 413
    assert json.loads(too_large.body)["download_url"].startswith("/api/media/")


async def test_office_conversion_success_and_cache_hit(gateway, monkeypatch):
    workspace, get = gateway
    (workspace / "report.docx").write_bytes(b"PK\x03\x04office")
    monkeypatch.setattr(document_preview, "_find_soffice", lambda: "/usr/bin/soffice")
    calls = {"count": 0}

    async def counting_factory(*command, **kwargs):
        calls["count"] += 1
        return await _soffice_factory()(*command, **kwargs)

    monkeypatch.setattr(asyncio, "create_subprocess_exec", counting_factory)

    first = await get(_preview_path("report.docx"))
    assert first.status_code == 200
    body = json.loads(first.body)
    assert body["kind"] == "pdf"
    assert base64.b64decode(body["data_url"].split(",", 1)[1]) == PDF_BYTES
    assert calls["count"] == 1

    # A second read of the unchanged file is served from the cache, not reconverted.
    async def fail_factory(*command, **kwargs):
        raise AssertionError("cache hit must not spawn LibreOffice")

    monkeypatch.setattr(asyncio, "create_subprocess_exec", fail_factory)
    second = await get(_preview_path("report.docx"))
    assert second.status_code == 200
    assert json.loads(second.body)["kind"] == "pdf"
    assert calls["count"] == 1


async def test_office_converter_missing_returns_code_and_download(gateway, monkeypatch):
    workspace, get = gateway
    (workspace / "report.docx").write_bytes(b"PK\x03\x04office")
    monkeypatch.setattr(document_preview, "_find_soffice", lambda: None)

    response = await get(_preview_path("report.docx"))
    assert response.status_code == 501
    body = json.loads(response.body)
    assert body["code"] == "office_converter_missing"
    assert body["download_url"].startswith("/api/media/")


async def test_office_conversion_failure_and_timeout(gateway, monkeypatch):
    workspace, get = gateway
    (workspace / "report.docx").write_bytes(b"PK\x03\x04office")
    monkeypatch.setattr(document_preview, "_find_soffice", lambda: "/usr/bin/soffice")

    monkeypatch.setattr(asyncio, "create_subprocess_exec", _soffice_factory(returncode=1))
    failed = await get(_preview_path("report.docx"))
    assert failed.status_code == 422
    assert json.loads(failed.body)["code"] == "office_conversion_failed"

    monkeypatch.setattr(document_preview, "OFFICE_CONVERT_TIMEOUT_SECONDS", 0.05)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", _soffice_factory(hang=True))
    timed_out = await get(_preview_path("report.docx"))
    assert timed_out.status_code == 504
    assert json.loads(timed_out.body)["code"] == "office_conversion_timeout"


async def test_media_attachment_reference_resolves_through_signature(gateway, monkeypatch):
    workspace, get = gateway
    monkeypatch.setattr(document_preview, "_find_soffice", lambda: "/usr/bin/soffice")
    monkeypatch.setattr(asyncio, "create_subprocess_exec", _soffice_factory())

    # A delivered attachment lives under the media root and is referenced by its signed URL.
    from nanobot.config.paths import get_media_dir

    media = get_media_dir("websocket")
    media.mkdir(parents=True, exist_ok=True)
    attachment = media / "tekst.pdf"
    attachment.write_bytes(PDF_BYTES)
    from nanobot.webui.media_api import sign_media_path

    secret = b"test-secret"
    signed = sign_media_path(attachment, secret=secret, media_dir=lambda channel=None: get_media_dir(channel))
    assert signed is not None

    scope = default_workspace_scope(workspace, restrict_to_workspace=True)
    payload = await document_preview_payload(
        signed, scope=scope,
        resolve_media=lambda ref: _resolve_with_secret(ref, secret),
    )
    assert payload["kind"] == "pdf"
    assert base64.b64decode(payload["data_url"].split(",", 1)[1]) == PDF_BYTES


def _resolve_with_secret(reference: str, secret: bytes) -> Path:
    from nanobot.webui.media_api import resolve_media_reference

    return resolve_media_reference(reference, secret=secret)


async def test_payload_rejects_non_document_and_oversized_office(tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    scope = default_workspace_scope(workspace, restrict_to_workspace=True)
    (workspace / "notes.txt").write_text("text", encoding="utf-8")
    with pytest.raises(WebUIFilePreviewError) as type_err:
        await document_preview_payload("notes.txt", scope=scope)
    assert type_err.value.status == 415

    (workspace / "big.docx").write_bytes(b"PK\x03\x04office")
    monkeypatch.setattr(document_preview, "MAX_DOCUMENT_PREVIEW_BYTES", 2)
    monkeypatch.setattr(document_preview, "_find_soffice", lambda: "/usr/bin/soffice")
    with pytest.raises(WebUIFilePreviewError) as size_err:
        await document_preview_payload("big.docx", scope=scope)
    assert size_err.value.status == 413
