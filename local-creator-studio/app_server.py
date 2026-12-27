"""Loopback-only API for local speech and persistent video generation jobs."""

from __future__ import annotations

import json
import base64
import datetime
import io

try:
    import audioop
except ImportError:
    raise SystemExit("Use Python 3.12 for the built-in audio converter.") from None
import hashlib
import secrets
import time
from contextlib import closing, contextmanager
from http.cookies import SimpleCookie, CookieError
from collections import OrderedDict, deque
from urllib.request import HTTPRedirectHandler, build_opener
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
import uuid
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit
from urllib.error import HTTPError, URLError
from urllib.request import Request
import webbrowser
import threading

from providers import PROVIDERS, get_provider


ROOT = Path(__file__).resolve().parent
TTS_SCRIPT = ROOT / "tts.ps1"
HOST = "127.0.0.1"
PORT = 8765
MAX_BODY = 96_000
GEMINI_MODEL = "gemini-3.8-flash"
PUBLIC_ORIGIN = os.environ.get("STUDIO_PUBLIC_ORIGIN", "").rstrip("/")
if PUBLIC_ORIGIN and not re.fullmatch(
    r"https://[a-z0-9.-]+(?::[0-9]{1,5})?", PUBLIC_ORIGIN
):
    raise SystemExit("STUDIO_PUBLIC_ORIGIN must be one HTTPS origin without a path.")
DEFAULT_KEY = "" if PUBLIC_ORIGIN else os.environ.get("GEMINI_API_KEY", "")
MAX_UPLOAD = 128 * 1024**2
MAX_STORAGE = 8 * 1024**3
MAX_AUDIO = 1024**3
WORK = threading.BoundedSemaphore(3)
UPLOADS = threading.BoundedSemaphore(2)
VOICE_LOCK = threading.Lock()
VOICE_CACHE = (0, [])
SESSION_LOCK = threading.Lock()
SESSIONS = OrderedDict()


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


google_open = build_opener(NoRedirect()).open


def read_provider(response, limit):
    raw = response.read(limit + 1)
    if len(raw) > limit:
        raise RuntimeError("Gemini returned too much data. Try a shorter passage.")
    try:
        return json.loads(raw)
    except (ValueError, RecursionError) as exc:
        raise RuntimeError("Gemini returned an unreadable response.") from exc


class StudioServer(ThreadingHTTPServer):
    request_queue_size = 64
    allow_reuse_address = False

    def __init__(self, *args):
        self.slots = threading.BoundedSemaphore(24)
        super().__init__(*args)

    def process_request(self, request, client_address):
        request.settimeout(20)
        if not self.slots.acquire(blocking=False):
            try:
                request.sendall(
                    b"HTTP/1.0 503 Busy\r\nRetry-After: 3\r\nContent-Length: 0\r\n\r\n"
                )
            finally:
                self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


def windows_voices():
    global VOICE_CACHE
    with VOICE_LOCK:
        if VOICE_CACHE[0] <= time.monotonic():
            result = powershell("-List", timeout=15)
            if result.returncode:
                raise RuntimeError("Windows voices are unavailable.")
            voices = json.loads(result.stdout.strip() or "[]")
            if not isinstance(voices, list):
                raise RuntimeError("Windows returned an unexpected voice list.")
            VOICE_CACHE = (time.monotonic() + 300, [str(v) for v in voices])
        return VOICE_CACHE[1]


DATA_DIR = ROOT / "data"
RESULTS_DIR = DATA_DIR / "results"
DATABASE = DATA_DIR / "generations.sqlite3"
DATABASE_LOCK = threading.RLock()


def initialize_db():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(DATABASE, timeout=10)
    connection.row_factory = sqlite3.Row
    connection.execute("""CREATE TABLE IF NOT EXISTS generations (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        provider TEXT NOT NULL,
        settings TEXT NOT NULL,
        status TEXT NOT NULL,
        progress INTEGER NOT NULL DEFAULT 0,
        message TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        result_path TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )""")
    if "owner" not in {
        row[1] for row in connection.execute("PRAGMA table_info(generations)")
    }:
        connection.execute(
            "ALTER TABLE generations ADD COLUMN owner TEXT NOT NULL DEFAULT 'local'"
        )
    connection.execute(
        "CREATE INDEX IF NOT EXISTS owner_history ON generations(owner, created_at DESC)"
    )
    connection.execute(
        "UPDATE generations SET status='failed', error='Render interrupted by server restart.' WHERE status IN ('queued','processing')"
    )
    connection.commit()
    connection.close()


@contextmanager
def generation_db():
    with closing(sqlite3.connect(DATABASE, timeout=5)) as db, db:
        db.row_factory = sqlite3.Row
        yield db


def generation_payload(row: sqlite3.Row) -> dict[str, object]:
    return {
        "id": row["id"],
        "mode": row["mode"],
        "title": row["title"],
        "prompt": row["prompt"],
        "provider": row["provider"],
        "settings": json.loads(row["settings"]),
        "status": row["status"],
        "progress": row["progress"],
        "message": row["message"],
        "error": row["error"],
        "hasResult": bool(row["result_path"]),
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def create_generation(owner, request: dict[str, object]) -> dict[str, object]:
    mode, prompt = request.get("mode"), request.get("prompt", "")
    if mode not in ("text", "image"):
        raise ValueError("Choose Text to Video or Image to Video.")
    if not isinstance(prompt, str) or len(prompt) > 16_000:
        raise ValueError("Prompt must be 16,000 characters or shorter.")
    if mode == "text" and not prompt.strip():
        raise ValueError("Enter a prompt before generating a video.")
    provider = get_provider(request.get("provider", "local"))
    if not provider.supports(mode):
        raise ValueError("The selected provider does not support this generation mode.")
    settings = request.get("settings", {})
    if not isinstance(settings, dict) or len(json.dumps(settings)) > 4096:
        raise ValueError("Generation settings must be an object.")
    if any(not isinstance(v, (str, int, float, bool)) for v in settings.values()):
        raise ValueError("Settings must contain simple values.")
    title = request.get("title", "")
    if not isinstance(title, str):
        title = ""
    title = (
        title.strip()
        or (prompt.strip().splitlines()[0][:64] if prompt.strip() else "Image story")
    )[:80]
    now = datetime.datetime.now(datetime.timezone.utc).isoformat()
    job_id = str(uuid.uuid4())
    with DATABASE_LOCK, generation_db() as connection:
        if connection.execute(
            "SELECT 1 FROM generations LIMIT 1 OFFSET 19999"
        ).fetchone():
            raise ValueError(
                "Studio history full. Archive the data folder before restarting."
            )
        connection.execute(
            "INSERT INTO generations (owner, id, mode, title, prompt, provider, settings, status, progress, message, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                owner,
                job_id,
                mode,
                title,
                prompt.strip(),
                provider.provider_id,
                json.dumps(settings, ensure_ascii=False),
                "queued",
                0,
                f"Waiting for {provider.display_name.lower()}.",
                now,
                now,
            ),
        )
        row = connection.execute(
            "SELECT * FROM generations WHERE id = ? AND owner = ?", (job_id, owner)
        ).fetchone()
    return generation_payload(row)


def update_generation(
    owner,
    job_id: str,
    status: str,
    progress: int,
    message: str = "",
    error: str = "",
    result_path: str = "",
) -> dict[str, object] | None:
    if status not in ("queued", "processing", "succeeded", "failed"):
        raise ValueError("Generation status is invalid.")
    if status == "succeeded" and not result_path:
        raise ValueError("Upload a result to finish the job.")
    if type(progress) is not int or progress < 0 or progress > 100:
        raise ValueError("Progress must be between 0 and 100.")
    now = datetime.datetime.now(datetime.timezone.utc).isoformat()
    with DATABASE_LOCK, generation_db() as connection:
        cursor = connection.execute(
            "UPDATE generations SET status = ?, progress = ?, message = ?, error = ?, result_path = CASE WHEN ? = '' THEN result_path ELSE ? END, updated_at = ? WHERE id = ? AND owner = ? AND (progress <= ? OR ? = 'failed') AND status NOT IN ('succeeded', 'failed')",
            (
                status,
                progress,
                str(message)[:240],
                str(error)[:800],
                result_path,
                result_path,
                now,
                job_id,
                owner,
                progress,
                status,
            ),
        )
        if cursor.rowcount == 0:
            row = connection.execute(
                "SELECT * FROM generations WHERE id = ? AND owner = ?", (job_id, owner)
            ).fetchone()
            return generation_payload(row) if row else None
        row = connection.execute(
            "SELECT * FROM generations WHERE id = ? AND owner = ?", (job_id, owner)
        ).fetchone()
    return generation_payload(row)


def fetch_generation(owner, job_id: str) -> sqlite3.Row | None:
    with DATABASE_LOCK, generation_db() as connection:
        return connection.execute(
            "SELECT * FROM generations WHERE id = ? AND owner = ?", (job_id, owner)
        ).fetchone()


def read_json(
    handler: BaseHTTPRequestHandler, max_length: int = MAX_BODY
) -> dict[str, object]:
    length = int(handler.headers.get("Content-Length", "0"))
    if length < 2 or length > max_length:
        raise ValueError("Request is empty or too large.")
    raw = handler.rfile.read(length)
    if len(raw) != length:
        raise ValueError("Incomplete request.")
    value = json.loads(raw.decode("utf-8"))
    if not isinstance(value, dict):
        raise ValueError("Request must be a JSON object.")
    json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
    return value


def gemini_generate(api_key: str, prompt: str) -> dict[str, object]:
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_MODEL}:generateContent"
    payload = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {"responseMimeType": "application/json"},
    }
    request = Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
        method="POST",
    )
    try:
        with google_open(request, timeout=45) as response:
            result = read_provider(response, 512_000)
    except HTTPError as exc:
        raise RuntimeError(
            f"Gemini returned HTTP {exc.code}. Check your key, model access and quota."
        ) from exc
    except (URLError, TimeoutError) as exc:
        raise RuntimeError(
            "Could not reach Gemini. Check your internet connection."
        ) from exc
    try:
        text = result["candidates"][0]["content"]["parts"][0]["text"]
        parsed = json.loads(text)
    except (KeyError, IndexError, TypeError, ValueError) as exc:
        raise RuntimeError(
            "Gemini returned an unexpected response. Try again."
        ) from exc
    if not isinstance(parsed, dict):
        raise RuntimeError("Gemini returned an unexpected response. Try again.")
    return parsed


def gemini_speech(api_key: str, text: str, voice: str, rate: int) -> bytes:
    if voice not in {
        "Zephyr",
        "Puck",
        "Charon",
        "Kore",
        "Fenrir",
        "Leda",
        "Orus",
        "Aoede",
        "Callirrhoe",
        "Autonoe",
        "Enceladus",
        "Iapetus",
        "Umbriel",
        "Algieba",
        "Despina",
        "Erinome",
        "Algenib",
        "Rasalgethi",
        "Laomedeia",
        "Achernar",
        "Alnilam",
        "Schedar",
        "Gacrux",
        "Pulcherrima",
        "Achird",
        "Zubenelgenubi",
        "Vindemiatrix",
        "Sadachbia",
        "Sadaltager",
        "Sulafat",
    }:
        raise ValueError("Choose one of the available Gemini voices.")
    pace = "slower" if rate < -1 else "faster" if rate > 1 else "natural pace"
    payload = {
        "model": "gemini-3.8-flash-tts",
        "input": [
            {
                "type": "user_input",
                "content": [
                    {
                        "type": "text",
                        "text": text,
                        "annotations": [
                            {
                                "type": "speech_metadata",
                                "style": f"Warm, clear narration at a {pace}. Read the transcript verbatim.",
                            }
                        ],
                    }
                ],
            }
        ],
        "response_format": {"type": "audio"},
        "generation_config": {"speech_config": [{"voice": voice}]},
    }
    request = Request(
        "https://generativelanguage.googleapis.com/v1beta/interactions",
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
        method="POST",
    )
    try:
        with google_open(request, timeout=90) as response:
            result = read_provider(response, 48 * 1024**2)
    except HTTPError as exc:
        raise RuntimeError(
            f"Gemini returned HTTP {exc.code}. Check your key, model access and quota."
        ) from exc
    except (URLError, TimeoutError) as exc:
        raise RuntimeError(
            "Could not reach Gemini voice generation. Check your internet connection."
        ) from exc
    try:
        for step in reversed(result.get("steps", [])):
            for content in step.get("content", []):
                if content.get("type") == "audio" and content.get("data"):
                    audio = base64.b64decode(content["data"], validate=True)
                    if audio[:4] != b"RIFF":
                        raise ValueError(
                            "Gemini returned audio in an unexpected format."
                        )
                    return audio
    except (AttributeError, TypeError, ValueError) as exc:
        raise RuntimeError(
            "Gemini returned an invalid audio response. Try again."
        ) from exc
    raise RuntimeError("Gemini did not return audio. Try a shorter script.")


def split_narration(text: str, max_chars: int = 2800) -> list[str]:
    """Split long narration into speech-sized passages, keeping sentence boundaries where possible."""
    sentences = re.split(r"(?<=[.!?।])\s+", text.strip())
    chunks: list[str] = []
    current = ""
    for sentence in sentences:
        sentence = sentence.strip()
        while len(sentence) > max_chars:
            if current:
                chunks.append(current)
                current = ""
            split_at = sentence.rfind(" ", 0, max_chars + 1)
            if split_at < 1:
                split_at = max_chars
            chunks.append(sentence[:split_at].strip())
            sentence = sentence[split_at:].strip()
        if not sentence:
            continue
        if current and len(current) + 1 + len(sentence) > max_chars:
            chunks.append(current)
            current = sentence
        else:
            current = f"{current} {sentence}".strip()
    if current:
        chunks.append(current)
    return chunks


def synthesize_tts_chunk(api_key, text: str, selected_voice: str, rate: int) -> bytes:
    if selected_voice.startswith("gemini:"):
        if not api_key:
            raise ValueError("Save a Gemini API key to use multilingual Gemini voices.")
        return gemini_speech(api_key, text, selected_voice.split(":", 1)[1], rate)
    try:
        voice_index = (
            int(selected_voice.split(":", 1)[1])
            if selected_voice.startswith("local:")
            else 0
        )
    except (TypeError, ValueError):
        raise ValueError("The selected local voice is invalid.") from None
    if not isinstance(voice_index, int) or voice_index < 0 or voice_index > 64:
        raise ValueError("The selected local voice is invalid.")
    with tempfile.NamedTemporaryFile(
        prefix="local-studio-", suffix=".wav", delete=False
    ) as output:
        wav_path = Path(output.name)
    try:
        result = powershell(
            "-OutputPath",
            str(wav_path),
            input_text=json.dumps(
                {"text": text, "voiceIndex": voice_index, "rate": rate},
                ensure_ascii=False,
            ),
            timeout=180,
        )
        if (
            result.returncode != 0
            or not wav_path.exists()
            or wav_path.stat().st_size < 44
        ):
            message = "Windows speech synthesis did not return audio."
            raise RuntimeError(message[:400])
        return wav_path.read_bytes()
    finally:
        wav_path.unlink(missing_ok=True)


def concatenate_wav(chunks, output):
    """Normalize each provider's WAV section before joining differing sample formats."""
    target_rate = 24_000
    with wave.open(output, "wb") as writer:
        writer.setparams((1, 2, target_rate, 0, "NONE", "not compressed"))
        for audio in chunks:
            with wave.open(io.BytesIO(audio), "rb") as reader:
                params = reader.getparams()
                if params.comptype != "NONE":
                    raise RuntimeError(
                        "A speech section used an unsupported compressed WAV format."
                    )
                if params.nchannels not in (1, 2) or params.sampwidth not in (
                    1,
                    2,
                    3,
                    4,
                ):
                    raise RuntimeError(
                        "A speech section used an unsupported WAV format."
                    )
                if not 8000 <= params.framerate <= 96000 or not params.nframes:
                    raise RuntimeError("Invalid speech sample rate or empty audio.")
                frames = reader.readframes(reader.getnframes())
                if len(frames) != params.nframes * params.nchannels * params.sampwidth:
                    raise RuntimeError("Incomplete speech section. Please retry.")
                if params.sampwidth == 1:
                    # WAV PCM stores 8-bit samples as unsigned; audioop expects signed samples.
                    frames = audioop.bias(frames, 1, -128)
                if params.nchannels == 2:
                    frames = audioop.tomono(frames, params.sampwidth, 0.5, 0.5)
                if params.sampwidth != 2:
                    frames = audioop.lin2lin(frames, params.sampwidth, 2)
                if params.framerate != target_rate:
                    frames, _ = audioop.ratecv(
                        frames, 2, 1, params.framerate, target_rate, None
                    )
                if output.tell() + len(frames) > MAX_AUDIO:
                    raise RuntimeError(
                        "WAV exceeds 1 GiB. Split this script into separate exports."
                    )
                writer.writeframesraw(frames)


def powershell(
    *args: str, input_text: str | None = None, timeout: int = 30
) -> subprocess.CompletedProcess[str]:
    exe = (
        Path(os.environ["SystemRoot"])
        / "System32"
        / "WindowsPowerShell"
        / "v1.0"
        / "powershell.exe"
    )
    if not exe.is_file():
        raise RuntimeError("Windows PowerShell was not found.")
    # Fixed system executable and bundled script. Narration is JSON on stdin only.
    return subprocess.run(  # noqa: S603
        [
            exe,
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-STA",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            str(TTS_SCRIPT),
            *args,
        ],
        input=input_text,
        env={k: v for k, v in os.environ.items() if k.upper() != "GEMINI_API_KEY"},
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        check=False,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )


class Handler(BaseHTTPRequestHandler):
    server_version = "LocalCreatorStudio/1.0"

    def log_message(self, fmt: str, *args: object) -> None:
        pass  # Do not log URLs, tokens or user content.

    def _headers(self, status: int, content_type: str, length: int) -> None:
        self.started = True
        self.send_response(status)
        if self.new_cookie:
            self.send_header("Set-Cookie", self.new_cookie)
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header(
            "Permissions-Policy", "camera=(), microphone=(), geolocation=()"
        )
        nonce = getattr(self, "nonce", "")
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(length))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cache-Control", "no-store")
        self.send_header(
            "Content-Security-Policy",
            f"default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; script-src 'self' 'nonce-{nonce}'; object-src 'none'; form-action 'none'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        )
        self.end_headers()

    def _json(self, status: int, payload: dict[str, object]) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._headers(status, "application/json; charset=utf-8", len(data))
        self.wfile.write(data)

    def do_GET(self):
        self.dispatch(False)

    def do_POST(self):
        self.dispatch(True)

    def dispatch(self, writing):
        self.new_cookie = None
        self.started = False
        try:
            self.route(writing)
        except (ConnectionError, TimeoutError):
            return
        except (
            ValueError,
            RecursionError,
            CookieError,
            wave.Error,
            EOFError,
            audioop.error,
        ):
            if not self.started:
                self._json(400, {"error": "Invalid request or unreadable audio."})
        except Exception as exc:
            print("[studio]", type(exc).__name__)
            if not self.started:
                self._json(
                    503, {"error": "Studio unavailable. Check storage and try again."}
                )

    def route(self, writing):
        host = self.headers.get("Host", "").lower()
        origin = PUBLIC_ORIGIN or "http://" + host
        if PUBLIC_ORIGIN:
            valid = "https://" + host == PUBLIC_ORIGIN
        else:
            valid = host in {
                f"{name}:{self.server.server_port}" for name in ("localhost", HOST)
            }
        if (
            not valid
            or len(self.headers.get_all("Host", [])) != 1
            or self.headers.get("Origin", origin) != origin
            or self.headers.get("Sec-Fetch-Site", "none") not in ("same-origin", "none")
        ):
            self._json(403, {"error": "Open the studio from its configured address."})
            return
        path = urlsplit(self.path).path
        if writing:
            if (
                self.headers.get("Transfer-Encoding")
                or len(self.headers.get_all("Content-Length", [])) != 1
            ):
                self._json(400, {"error": "A single content length is required."})
                return
            mime = "video/webm" if path.endswith("/result") else "application/json"
            if self.headers.get_content_type() != mime:
                self._json(415, {"error": "Unexpected request format."})
                return
        cookie = SimpleCookie(self.headers.get("Cookie", ""))
        name = "__Host-studio" if PUBLIC_ORIGIN else "studio"
        token = cookie[name].value if name in cookie else ""
        if not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
            if path in ("/", "/index.html"):
                token = secrets.token_urlsafe(32)
                self.new_cookie = (
                    f"{name}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000"
                    + ("; Secure" if PUBLIC_ORIGIN else "")
                )
            elif PUBLIC_ORIGIN and path.startswith("/api/"):
                self._json(403, {"error": "Open the studio with cookies enabled."})
                return
        self.session_id = hashlib.sha256(token.encode()).hexdigest()
        self.owner = self.session_id if PUBLIC_ORIGIN else "local"
        heavy = path in (
            "/api/tts",
            "/api/voiceover",
            "/api/gemini/assist",
            "/api/gemini/image-assist",
        )
        now = time.monotonic()
        with SESSION_LOCK:
            while SESSIONS and next(iter(SESSIONS.values()))["last"] < now - 3600:
                SESSIONS.popitem(last=False)
            session = SESSIONS.setdefault(
                self.session_id, {"key": DEFAULT_KEY, "calls": deque(), "last": now}
            )
            session["last"] = now
            SESSIONS.move_to_end(self.session_id)
            if len(SESSIONS) > 1024:
                SESSIONS.popitem(last=False)
            self.session = session
            calls = session["calls"]
            while calls and calls[0] <= now - 60:
                calls.popleft()
            limited = writing and (heavy or path == "/api/generations")
            busy = limited and len(calls) >= 30
            if limited and not busy:
                calls.append(now)
        if busy:
            self._json(429, {"error": "Too many jobs. Try again in a minute."})
            return
        if not writing:
            self.get_route(path)
            return
        gate = WORK if heavy else UPLOADS if path.endswith("/result") else None
        if gate and not gate.acquire(blocking=False):
            self._json(503, {"error": "All workers are busy. Try again shortly."})
            return
        try:
            self.post_route(path, session["key"])
        finally:
            if gate:
                gate.release()

    def get_route(self, path):
        if path == "/favicon.ico":
            self._headers(204, "image/x-icon", 0)
            return
        if path in ("/", "/index.html"):
            data = (ROOT / "index.html").read_bytes()
            self.nonce = secrets.token_urlsafe(24)
            data = data.replace(b"<script>", f'<script nonce="{self.nonce}">'.encode())
            self._headers(200, "text/html; charset=utf-8", len(data))
            self.wfile.write(data)
            return
        if path in {
            "/generation-jobs.js",
            "/image-to-video.js",
            "/voiceover-studio.js",
            "/studio.css",
            "/dm-sans.woff2",
            "/dm-mono.woff2",
            "/lora.woff2",
            "/inter.woff2",
            "/bold.woff2",
        }:
            data = (ROOT / path[1:]).read_bytes()
            mime = {
                ".js": "text/javascript; charset=utf-8",
                ".css": "text/css; charset=utf-8",
                ".woff2": "font/woff2",
            }
            self._headers(200, mime[Path(path).suffix], len(data))
            self.wfile.write(data)
            return
        if path == "/api/providers":
            self._json(
                200,
                {
                    "providers": [
                        {
                            "id": provider.provider_id,
                            "name": provider.display_name,
                            "requiresApiKey": provider.requires_api_key,
                            "modes": [
                                mode
                                for mode in ("text", "image")
                                if provider.supports(mode)
                            ],
                        }
                        for provider in PROVIDERS.values()
                    ]
                },
            )
            return
        if path == "/api/generations":
            with DATABASE_LOCK, generation_db() as connection:
                rows = connection.execute(
                    "SELECT id, mode, title, status, created_at, result_path FROM generations WHERE owner=? ORDER BY created_at DESC LIMIT 50",
                    (self.owner,),
                ).fetchall()
            self._json(
                200,
                {
                    "generations": [
                        {
                            "id": r["id"],
                            "mode": r["mode"],
                            "title": r["title"],
                            "status": r["status"],
                            "createdAt": r["created_at"],
                            "hasResult": bool(r["result_path"]),
                        }
                        for r in rows
                    ]
                },
            )
            return
        generation_match = re.fullmatch(
            r"/api/generations/([0-9a-f-]{36})(?:/(result))?", path
        )
        if generation_match:
            job_id, wants_result = generation_match.groups()
            row = fetch_generation(self.owner, job_id)
            if row is None:
                self._json(404, {"error": "Generation not found."})
                return
            if wants_result:
                result_path = (
                    RESULTS_DIR / f"{job_id}.webm" if row["result_path"] else None
                )
                if (
                    not result_path
                    or result_path.is_symlink()
                    or not result_path.is_file()
                ):
                    self._json(
                        404, {"error": "This generation has no video result yet."}
                    )
                    return
                with result_path.open("rb") as video:
                    self._headers(200, "video/webm", os.fstat(video.fileno()).st_size)
                    shutil.copyfileobj(video, self.wfile, 256 * 1024)
                return
            self._json(200, {"generation": generation_payload(row)})
            return
        if path == "/api/voices":
            try:
                self._json(200, {"voices": windows_voices()})
            except (RuntimeError, ValueError) as exc:
                self._json(503, {"error": str(exc)[:400]})
            return
        if path == "/api/gemini/status":
            self._json(200, {"configured": bool(self.session["key"])})
            return
        self._json(404, {"error": "Not found."})

    def post_route(self, path, api_key):
        if path == "/api/generations":
            try:
                payload = create_generation(self.owner, read_json(self))
                self._json(202, {"generation": payload})
            except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
                self._json(400, {"error": str(exc)[:400]})
            return
        generation_status_match = re.fullmatch(
            r"/api/generations/([0-9a-f-]{36})/status", path
        )
        if generation_status_match:
            try:
                request = read_json(self, 4_000)
                payload = update_generation(
                    self.owner,
                    generation_status_match.group(1),
                    request.get("status", ""),
                    request.get("progress", 0),
                    request.get("message", ""),
                    request.get("error", ""),
                )
                if payload is None:
                    self._json(404, {"error": "Generation not found."})
                else:
                    self._json(200, {"generation": payload})
            except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
                self._json(400, {"error": str(exc)[:400]})
            return
        generation_result_match = re.fullmatch(
            r"/api/generations/([0-9a-f-]{36})/result", path
        )
        if generation_result_match:
            job_id = generation_result_match.group(1)
            row = fetch_generation(self.owner, job_id)
            if row is None:
                self._json(404, {"error": "Generation not found."})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length < 1 or length > MAX_UPLOAD:
                    raise ValueError("The video result is empty or larger than 128 MB.")
                content_type = (
                    self.headers.get("Content-Type", "").split(";", 1)[0].lower()
                )
                if content_type != "video/webm":
                    raise ValueError("Video results must use the WebM format.")
                RESULTS_DIR.mkdir(parents=True, exist_ok=True)
                result_path = RESULTS_DIR / f"{job_id}.webm"
                with tempfile.TemporaryDirectory(dir=RESULTS_DIR) as directory:
                    staged = Path(directory) / "upload"
                    with staged.open("wb") as video:
                        remaining = length
                        while remaining:
                            chunk = self.rfile.read(min(256 * 1024, remaining))
                            if not chunk:
                                raise ValueError("Incomplete upload.")
                            if remaining == length and (
                                not chunk.startswith(b"\x1aE\xdf\xa3")
                                or b"webm" not in chunk[:4096]
                            ):
                                raise ValueError("Expected a WebM recording.")
                            video.write(chunk)
                            remaining -= len(chunk)
                    with DATABASE_LOCK:
                        row = fetch_generation(self.owner, job_id)
                        if (
                            row["status"] in ("succeeded", "failed")
                            or result_path.exists()
                        ):
                            self._json(409, {"error": "This render is already closed."})
                            return
                        if (
                            sum(f.stat().st_size for f in RESULTS_DIR.glob("*.webm"))
                            + length
                            > MAX_STORAGE
                        ):
                            self._json(
                                507,
                                {
                                    "error": "Studio storage full. Archive old videos first."
                                },
                            )
                            return
                        staged.replace(result_path)
                        try:
                            payload = update_generation(
                                self.owner,
                                job_id,
                                "succeeded",
                                100,
                                "Video ready to play and download.",
                                result_path=result_path.name,
                            )
                        except Exception:
                            result_path.unlink(missing_ok=True)
                            raise
                self._json(201, {"generation": payload})
            except ValueError as exc:
                self._json(400, {"error": str(exc)[:400]})
            return
        if path == "/api/gemini/key":
            try:
                request = read_json(self, 2_000)
                key = request.get("apiKey", "")
                if not isinstance(key, str) or not re.fullmatch(
                    r"[!-~]{0,512}", key.strip()
                ):
                    raise ValueError("The API key value is invalid.")
                with SESSION_LOCK:
                    self.session["key"] = key.strip()
                self._json(200, {"configured": bool(self.session["key"])})
            except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
                self._json(400, {"error": str(exc)[:400]})
            return
        if path == "/api/gemini/assist":
            try:
                if not api_key:
                    raise ValueError("Save a Gemini API key first.")
                request = read_json(self)
                scene_prompt = request.get("prompt", "")
                shots = request.get("shots", 3)
                style = request.get("style", "cinematic")
                duration = request.get("duration", 10)
                fps = request.get("fps", 24)
                if (
                    not isinstance(scene_prompt, str)
                    or not scene_prompt.strip()
                    or len(scene_prompt) > 16000
                ):
                    raise ValueError("Enter a scene prompt of 1 to 16,000 characters.")
                if not isinstance(shots, int) or shots not in (1, 3, 4):
                    raise ValueError("Choose a 1, 3, or 4 shot plan.")
                if style not in ("cinematic", "paper", "anime", "minimal"):
                    raise ValueError("The selected visual style is invalid.")
                if not isinstance(duration, int) or duration not in (
                    6,
                    10,
                    15,
                    30,
                    40,
                    45,
                ):
                    raise ValueError("The selected clip duration is invalid.")
                if not isinstance(fps, int) or fps not in (24, 30):
                    raise ValueError("Choose 24 or 30 frames per second.")
                structured = len(
                    re.findall(
                        r"^\s*PART\s+\d+\s*\([^\r\n]*\)\s*:", scene_prompt, re.I | re.M
                    )
                )
                prompt = (
                    "Turn the user's complete brief into a practical short-video storyboard. Return JSON only with exactly these keys: "
                    f"scenes (array of exactly {shots} descriptions, one per requested part when the brief has PART headings; each scene is 1-2 concise sentences describing the visible action, setting, and camera), "
                    "and narration (the full spoken voice-over/dialogue script). Preserve all named characters, their identifying appearance, scene order, important actions, and the requested language. "
                    "Keep recurring character designs identical across scenes. Preserve supplied dialogue and moral in the requested language; if timing is tight, shorten narration while retaining the story's key dialogue and ending. "
                    "For Hindi, use natural Devanagari and do not transliterate. Never put camera/style instructions or stage directions into the spoken narration. Do not add markdown. "
                    f"Detected PART sections: {structured}. Visual style: {style}. Total target duration: {duration} seconds at {fps} fps. "
                    f"User brief: {scene_prompt.strip()}"
                )
                result = gemini_generate(api_key, prompt)
                scenes = result.get("scenes")
                narration = result.get("narration")
                if (
                    not isinstance(scenes, list)
                    or len(scenes) != shots
                    or not all(
                        isinstance(scene, str) and scene.strip() for scene in scenes
                    )
                    or not isinstance(narration, str)
                    or not narration.strip()
                ):
                    raise RuntimeError(
                        "Gemini's response did not include the requested scenes and narration. Try again."
                    )
                self._json(
                    200,
                    {
                        "scenes": [scene.strip()[:400] for scene in scenes],
                        "narration": narration.strip()[:4000],
                    },
                )
            except (
                UnicodeDecodeError,
                json.JSONDecodeError,
                ValueError,
                RuntimeError,
            ) as exc:
                self._json(400, {"error": str(exc)[:400]})
            return
        if path == "/api/gemini/image-assist":
            try:
                if not api_key:
                    raise ValueError("Save a Gemini API key first.")
                request = read_json(self, 16_000)
                scenes = request.get("scenes")
                language = request.get("language", "auto")
                if not isinstance(scenes, list) or not scenes or len(scenes) > 20:
                    raise ValueError(
                        "Add 1 to 20 image scenes before drafting with Gemini."
                    )
                if language not in ("auto", "Hindi", "English"):
                    raise ValueError(
                        "Choose Hindi, English, or automatic narration language."
                    )
                clean_scenes = []
                for scene in scenes:
                    if not isinstance(scene, dict):
                        raise ValueError("The image scene information is invalid.")
                    name = scene.get("name", "")
                    caption = scene.get("caption", "")
                    if (
                        not isinstance(name, str)
                        or len(name) > 200
                        or not isinstance(caption, str)
                        or len(caption) > 160
                    ):
                        raise ValueError(
                            "Each filename must be under 200 characters and caption under 160 characters."
                        )
                    clean_scenes.append({"filename": name, "user_caption": caption})
                prompt = (
                    "Create video captions and one narration script for a user-provided ordered image sequence. "
                    "Return JSON only with exactly these keys: captions (array with exactly one short caption per input scene, "
                    "preserving the scene order; use an empty string only if a scene has no useful caption) and narration "
                    "(a natural voice-over script, maximum 4000 characters, flowing across all scenes). "
                    "You have NOT received the image pixels: use only filenames and user captions as clues, do not claim visual facts "
                    "that are not in that text, and do not put stage directions in narration. Use natural Devanagari Hindi when the "
                    "requested language is Hindi. Requested narration language: "
                    + language
                    + ". Input scenes: "
                    + json.dumps(clean_scenes, ensure_ascii=False)
                )
                result = gemini_generate(api_key, prompt)
                captions = result.get("captions")
                narration = result.get("narration")
                if (
                    not isinstance(captions, list)
                    or len(captions) != len(clean_scenes)
                    or not all(
                        isinstance(caption, str) and len(caption) <= 160
                        for caption in captions
                    )
                    or not isinstance(narration, str)
                    or not narration.strip()
                ):
                    raise RuntimeError(
                        "Gemini did not return one caption per image and a narration script. Try again."
                    )
                self._json(
                    200,
                    {
                        "captions": [caption.strip() for caption in captions],
                        "narration": narration.strip()[:4000],
                    },
                )
            except (
                UnicodeDecodeError,
                json.JSONDecodeError,
                ValueError,
                RuntimeError,
            ) as exc:
                self._json(400, {"error": str(exc)[:400]})
            return
        if path not in ("/api/voiceover", "/api/tts"):
            self._json(404, {"error": "Not found."})
            return
        try:
            long_form = path == "/api/voiceover"
            request = read_json(self, 4_100_000 if long_form else MAX_BODY)
            text = request.get("text", "")
            maximum = 1_000_000 if long_form else 4000
            if not isinstance(text, str) or not text.strip() or len(text) > maximum:
                raise ValueError(f"Enter narration of 1 to {maximum:,} characters.")
            voice = request.get("voice", f"local:{request.get('voiceIndex', 0)}")
            if not isinstance(voice, str) or not re.fullmatch(
                r"(local:[0-9]{1,2}|gemini:[A-Za-z]{1,40})", voice
            ):
                raise ValueError("Choose a valid narration voice.")
            rate = request.get("rate", 0)
            if type(rate) is not int or not -3 <= rate <= 4:
                raise ValueError("Speaking pace must be between -3 and 4.")
            passages = split_narration(text) if long_form else [text.strip()]

            def sections():
                for passage in passages:
                    if voice.startswith("gemini:") and self.session["key"] != api_key:
                        raise ValueError("Key changed during generation. Please retry.")
                    yield synthesize_tts_chunk(api_key, passage, voice, rate)

            with tempfile.TemporaryFile() as output:
                concatenate_wav(sections(), output)
                size = output.tell()
                output.seek(0)
                self._headers(200, "audio/wav", size)
                shutil.copyfileobj(output, self.wfile, 256 * 1024)
        except (ValueError, RuntimeError) as exc:
            self._json(400, {"error": str(exc)[:400]})
        except subprocess.TimeoutExpired:
            self._json(
                504, {"error": "Windows speech took too long. Try a shorter passage."}
            )


def main() -> None:
    if os.name != "nt":
        raise SystemExit("Local Creator Studio voice-over requires Windows SAPI.")
    server = StudioServer((HOST, PORT), Handler)
    initialize_db()
    print(f"Local Creator Studio is running at http://{HOST}:{PORT}")
    print(
        f"Proxy origin: {PUBLIC_ORIGIN}"
        if PUBLIC_ORIGIN
        else "Only this computer can connect. Press Ctrl+C here to stop."
    )
    if not PUBLIC_ORIGIN:
        threading.Timer(0.8, lambda: webbrowser.open(f"http://{HOST}:{PORT}")).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping Local Creator Studio.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
