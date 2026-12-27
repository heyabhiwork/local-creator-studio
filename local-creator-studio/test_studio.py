"""Offline regression and load checks. Use an isolated temporary library."""

import concurrent.futures
import http.client
import io
import json
import os
import tempfile
import threading
import time
import unittest
import wave
from pathlib import Path
from unittest.mock import patch
from contextlib import contextmanager
import app_server as app


@contextmanager
def studio():
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        with patch.multiple(
            app,
            DATA_DIR=root,
            RESULTS_DIR=root / "results",
            DATABASE=root / "test.sqlite3",
            DEFAULT_KEY="",
            PUBLIC_ORIGIN="",
            SESSIONS=app.OrderedDict(),
            VOICE_CACHE=(0, []),
        ):
            with app.StudioServer((app.HOST, 0), app.Handler) as server:
                app.initialize_db()
                thread = threading.Thread(
                    target=server.serve_forever, args=(0.05,), daemon=True
                )
                thread.start()
                try:
                    yield server.server_port
                finally:
                    server.shutdown()
                    thread.join()


def wav(rate, channels, length):
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setparams((channels, 2, rate, 0, "NONE", ""))
        w.writeframes(bytes(length * channels * 2))
    return out.getvalue()


class StudioTests(unittest.TestCase):
    def setUp(self):
        server = studio()
        self.port = server.__enter__()
        self.addCleanup(server.__exit__, None, None, None)

    def request(self, path, data=None, code=200, **headers):
        conn = http.client.HTTPConnection(app.HOST, self.port, timeout=25)
        try:
            if data is not None and not isinstance(data, bytes):
                data = json.dumps(data, ensure_ascii=False).encode()
                headers.setdefault("Content-Type", "application/json")
            conn.request("GET" if data is None else "POST", path, data, headers)
            response = conn.getresponse()
            body = response.read()
            self.assertEqual(response.status, code, (path, body[:120]))
            return (
                json.loads(body)
                if "application/json" in response.getheader("Content-Type")
                else body
            ), dict(response.getheaders())
        finally:
            conn.close()

    def job(self, **headers):
        body, _ = self.request(
            "/api/generations",
            {"mode": "text", "prompt": "नमस्ते " * 2000},
            202,
            **headers,
        )
        return "/api/generations/" + body["generation"]["id"]

    def test_page(self):
        body, headers = self.request("/")
        self.assertIn(b"<script nonce=", body)
        self.assertNotIn(
            "script-src 'self' 'unsafe-inline'", headers["Content-Security-Policy"]
        )
        for file in [
            "generation-jobs.js",
            "image-to-video.js",
            "voiceover-studio.js",
            "studio.css",
            "bold.woff2",
        ]:
            self.request("/" + file)
        for file in ["app_server.py", "data/generations.sqlite3", ".env", "tts.ps1"]:
            self.request("/" + file, code=404)

    def test_requests(self):
        self.request("/api/gemini/key", {}, 403, Origin="https://example.org")
        self.request("/", code=403, Host="example.org")
        self.request("/api/generations", b"{}", 415)
        self.request("/api/generations", {"mode": "text", "prompt": "x" * 100000}, 400)
        self.request("/api/gemini/key", {"apiKey": "invalid\nkey"}, 400)
        self.request("/api/voiceover", {"text": "hi", "voice": "invalid"}, 400)
        self.request("/api/tts", {"text": "hi", "voice": "gemini:Kore"}, 400)
        self.request(
            "/api/generations", {"mode": "text", "prompt": "x", "provider": []}, 400
        )
        self.request("/api/tts", b"{", 400, **{"Content-Type": "application/json"})

    def test_isolation(self):
        with patch.object(app, "PUBLIC_ORIGIN", "https://studio.example"):

            def session():
                header = {"Host": "studio.example"}
                cookie = self.request("/", **header)[1]["Set-Cookie"]
                self.assertIn("Secure", cookie)
                header["Cookie"] = cookie.split(";")[0]
                return header

            a, b = session(), session()
            self.request("/api/gemini/key", {"apiKey": "test-only"}, **a)
            self.assertTrue(self.request("/api/gemini/status", **a)[0]["configured"])
            self.assertFalse(self.request("/api/gemini/status", **b)[0]["configured"])
            path = self.job(**a)
            self.request(path, code=404, **b)
            self.request(path + "/result", code=404, **b)
            self.request(
                path + "/status", {"status": "failed", "progress": 0}, 404, **b
            )
            self.assertFalse(self.request("/api/generations", **b)[0]["generations"])
            self.request("/api/generations", code=403, Host="studio.example")

    def test_upload(self):
        path = self.job()
        headers = {"Content-Type": "video/webm"}
        self.request(path + "/status", {"status": "succeeded", "progress": 100}, 400)
        self.request(path + "/result", b"bad", 400, **headers)
        data = b"\x1aE\xdf\xa3webm" + bytes(300000)
        with patch.object(app, "MAX_STORAGE", 1024):
            self.request(path + "/result", data, 507, **headers)
        self.request(path + "/result", data, 201, **headers)
        self.request(path + "/result", data + b"new", 409, **headers)
        self.assertEqual(self.request(path + "/result")[0], data)
        self.assertEqual(
            self.request(path + "/status", {"status": "failed", "progress": 0})[0][
                "generation"
            ]["status"],
            "succeeded",
        )

    def test_voiceover(self):
        self.request("/api/gemini/key", {"apiKey": "test-only"})
        script = "This is a short sentence. " * 240
        with patch.object(
            app,
            "gemini_speech",
            side_effect=[wav(16000, 2, 1600), wav(24000, 1, 4800), wav(24000, 1, 2400)],
        ) as speech:
            body, _ = self.request(
                "/api/voiceover", {"text": script, "voice": "gemini:Kore"}
            )
            self.assertEqual(speech.call_count, 3)
            self.assertEqual(
                " ".join(c.args[1] for c in speech.call_args_list), script.strip()
            )
            with wave.open(io.BytesIO(body)) as w:
                self.assertAlmostEqual(w.getnframes(), 9600, delta=2)
                self.assertEqual((w.getnchannels(), w.getframerate()), (1, 24000))

    @unittest.skipUnless(os.name == "nt", "Windows SAPI")
    def test_sapi(self):
        self.assertTrue(self.request("/api/voices")[0]["voices"])
        body, _ = self.request(
            "/api/tts", {"text": "Studio voice check.", "voice": "local:0"}
        )
        self.assertTrue(body.startswith(b"RIFF") and len(body) > 1000)

    def test_busy(self):
        gate = threading.BoundedSemaphore(1)
        with patch.object(app, "WORK", gate), gate:
            self.request("/api/tts", {"text": "Hello"}, 503)
            self.request("/api/providers")
        with patch.object(app, "synthesize_tts_chunk", return_value=b"damaged"):
            self.request("/api/voiceover", {"text": "Hello"}, 400)

    @unittest.skipUnless(os.name == "nt", "Windows SAPI")
    def test_parallel_speech(self):
        def speak(i):
            body, _ = self.request("/api/voiceover", {"text": f"Studio check number {i}."})
            with wave.open(io.BytesIO(body)) as reader:
                self.assertGreater(reader.getnframes(), 1000)

        with concurrent.futures.ThreadPoolExecutor(3) as pool:
            list(pool.map(speak, range(3)))

    def test_api_key_lifecycle(self):
        first = self.request("/")[1]["Set-Cookie"].split(";")[0]
        second = self.request("/")[1]["Set-Cookie"].split(";")[0]
        key = "/api/gemini/key"
        status = "/api/gemini/status"
        self.request(key, {"apiKey": "test-only"}, Cookie=first)
        self.assertFalse(self.request(status,Cookie=second)[0]["configured"])
        self.request(key, {"apiKey": ""}, Cookie=first)
        self.assertFalse(self.request(status,Cookie=first)[0]["configured"])
        self.request(key, {"apiKey": "test-only"}, Cookie=first)
        with patch.object(app.time,"monotonic",return_value=time.monotonic()+3601):
            self.assertFalse(self.request(status,Cookie=first)[0]["configured"])

    def test_limit_and_recovery(self):
        path = self.job()
        for _ in range(29):
            self.request("/api/tts", {}, 400)
        self.request("/api/tts", {}, 429)
        self.request("/api/providers")
        app.initialize_db()
        self.assertEqual(self.request(path)[0]["generation"]["status"], "failed")

    def test_racing_uploads(self):
        path = self.job()

        def upload(n):
            conn = http.client.HTTPConnection(app.HOST, self.port, timeout=10)
            try:
                conn.request(
                    "POST",
                    path + "/result",
                    b"\x1aE\xdf\xa3webm" + bytes([n]),
                    {"Content-Type": "video/webm"},
                )
                result = conn.getresponse()
                result.read()
                return result.status
            finally:
                conn.close()

        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            self.assertEqual(sorted(pool.map(upload, [1, 2])), [201, 409])

    def test_load(self):
        def client(i):
            cookie = self.request("/")[1]["Set-Cookie"].split(";")[0]
            headers = {"Cookie": cookie}
            for _ in range(4):
                path = self.job(**headers)
                self.request(
                    path + "/status",
                    {"status": "processing", "progress": 15},
                    **headers,
                )
                self.request(path, **headers)
                self.request(
                    path + "/status", {"status": "failed", "progress": 0}, **headers
                )
                self.request("/api/generations", **headers)

        started = time.monotonic()
        with concurrent.futures.ThreadPoolExecutor(10) as pool:
            list(pool.map(client, range(10)))
        print(f"10 clients, 210 requests in {time.monotonic() - started:.2f}s")
        with app.generation_db() as db:
            self.assertEqual(
                db.execute(
                    "SELECT count(*) FROM generations WHERE status='failed'"
                ).fetchone()[0],
                40,
            )


if __name__ == "__main__":
    unittest.main()
