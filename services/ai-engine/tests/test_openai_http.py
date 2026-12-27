"""Calls with different deadlines share connections and keep their own timeout."""

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from langchain_openai.chat_models import _client_utils

from app.config import Settings
from app.llm import JsonModel, ModelFailed


class FakeModel(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    connections = 0
    delay = 0.0

    def setup(self):
        type(self).connections += 1
        super().setup()

    def do_POST(self):
        self.rfile.read(int(self.headers["content-length"]))
        threading.Event().wait(self.delay)
        body = json.dumps({
            "id": "c", "object": "chat.completion", "created": 1, "model": "gpt-4.1-mini",
            "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "{\"ok\": true}"}}],
            "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7},
        }).encode()
        try:
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, *args):
        pass


@pytest.fixture()
def model(monkeypatch):
    server = ThreadingHTTPServer(("127.0.0.1", 0), FakeModel)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    FakeModel.connections, FakeModel.delay = 0, 0.0
    monkeypatch.setenv("OPENAI_API_BASE", f"http://127.0.0.1:{server.server_port}/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "test-only")
    settings = Settings.from_env() if hasattr(Settings, "from_env") else Settings()
    yield JsonModel(settings, "gpt-4.1-mini", max_generations=50, max_cost_usd=1, max_output_tokens=50)
    server.shutdown()
    server.server_close()


def test_calls_with_different_deadlines_reuse_connections(model):
    _client_utils._cached_sync_httpx_client.cache_clear()
    _client_utils._cached_async_httpx_client.cache_clear()
    for i in range(12):
        assert model.complete("system", "user", 5 + i / 7).data == {"ok": True}
    assert FakeModel.connections == 1
    assert _client_utils._cached_sync_httpx_client.cache_info().currsize == 0
    assert _client_utils._cached_async_httpx_client.cache_info().currsize == 0


def test_each_call_keeps_its_own_timeout(model):
    FakeModel.delay = 4
    with pytest.raises(ModelFailed, match="Timeout"):
        model.complete("system", "user", 2.0)
