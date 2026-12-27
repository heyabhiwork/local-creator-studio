# Local Creator Studio

A private, no-key video creator for text prompts and uploaded images. Its built-in local provider turns text into animated motion-graphics scenes or animates still images with camera movement, then exports a WebM video. Video rendering and generation history stay on this computer.

## Run it

1. Open PowerShell in this folder.
2. Run `./run-local.ps1`.
3. The studio opens at `http://127.0.0.1:8765`. Keep the PowerShell window open while using it; press Ctrl+C there to stop the server.

Do not open `index.html` by double-clicking it. Voice synthesis and generation history use the local API, so use the page opened by the launcher. Python **3.12** (for the bundled audioop module), Windows PowerShell, an installed Windows speech voice, and current Chrome or Edge are required. The app uses Python's standard library and Windows speech; it downloads no packages or model weights.

## Create a video

- **Text to Video:** Enter a prompt, choose a visual style, shot count, duration, aspect ratio, resolution, camera motion, and frame rate. A narration script is optional. When supplied, speech uses the chosen Windows or Gemini voice.
- **Image to Video:** Drop or browse for up to 20 JPG, PNG, or WEBP images (10 MB each). Reorder them, set a duration and caption for each, add an optional motion prompt and narration, and select aspect ratio, resolution, and camera motion.
- **Voiceover Only:** Write or paste narration, make basic text edits, choose a Windows or Gemini voice, adjust the speaking pace, preview the result, and download one WAV file. Long scripts are split into sections and combined; there is no video duration setting.
- **Preview and download:** Completed WebM files play in the result player and remain in the local generations gallery. The app stores job metadata in SQLite and video files under `data/results/`.

Text visuals are locally drawn animation, not AI-generated footage. Image mode uses a local pan, zoom, and drift effect on each uploaded still. Core generation needs no account, key, model subscription, or credits. Optional Gemini scene/caption drafting and Gemini TTS use the current browser's key setting. The key stays in server memory and the selected prompt, filenames/captions, or narration script are sent to Google for those features. Long-form narration accepts up to 1,000,000 characters per generation request and may take a while to synthesize; Gemini usage remains subject to Google's limits and billing. The local provider is registered through `providers.py`; hosted video model adapters can implement the same provider interface if a user later configures a service and its key.

## Local API

- `GET /api/providers` lists configured providers.
- `POST /api/generations` creates a queued job.
- `GET /api/generations` lists recent jobs.
- `GET /api/generations/{id}` reads status and progress.
- `POST /api/generations/{id}/status` updates the local renderer's state.
- `POST /api/generations/{id}/result` saves a WebM result.
- `GET /api/generations/{id}/result` plays or downloads the saved video.

The server binds only to `127.0.0.1`. Uploaded source images are processed by the browser and are not sent to a hosted service. Generated WebM files and generation metadata remain in this project folder until removed manually.


## Sharing and limits

See [SECURITY.md](SECURITY.md) before serving anyone else. The default launch
is for local use. An optional HTTPS proxy mode isolates video history by browser
and requires an authenticated reverse proxy. Keys entered in the editor are
shared by tabs in one browser profile and expire after an hour of inactivity.
The local environment variable GEMINI_API_KEY is ignored in proxy mode.
Maximum upload size is 128 MiB. WAV exports are limited to 1 GiB. The image
editor accepts up to 32 megapixels per image and 96 megapixels total.

## Reproduce the checks

Use Windows, Python 3.12, installed SAPI voices and Google Chrome. Tests use
a temporary database and media folder, bind a random loopback port, and never
call Gemini. Run from this directory. Playwright and Ruff are development tools
only.

```powershell
python -m unittest -v test_studio
python -m pip install playwright==1.66.1 ruff==0.17.8
python browser_check.py
python -m ruff check . --select E9,F,B,S
```

The load test runs 10 simultaneous clients performing 210 total HTTP requests.
The browser check covers audio playback metadata, video recording, history and
editor widths. Run separate capacity checks on the actual hosting machine before
inviting users. Use a private test key for any manual provider verification.
