# Deployment and privacy

This app runs as a single Windows process. The default address is 127.0.0.1:8765.
Local mode trusts users on that computer, shares one video library and may use
the operator's GEMINI_API_KEY. Never forward the default mode to the internet.

## Small private team

Use a dedicated Windows account with write access to the studio data and temp
folders. Keep the app behind a trusted HTTPS reverse proxy on the same machine.
Use a dedicated hostname, require authentication at the proxy, and block direct
access to the Python port. Configure the proxy to preserve the external Host and
Origin, buffer uploads, send Content-Length, limit upload size to 128 MiB, rate
limit by authenticated user and IP, and allow sufficient response time for long
speech jobs. Do not cache responses or log request bodies, cookies or credentials.

In the server PowerShell window, set the exact external origin before starting.

```powershell
$env:STUDIO_PUBLIC_ORIGIN = "https://studio.example.org"
python .\app_server.py
```

Replace the example hostname. This mode rejects other hosts, ignores the
operator's Gemini key and uses a Secure, HttpOnly, SameSite=Strict browser cookie.
A browser profile shares one history across its tabs. Losing the cookie or its
30-day expiry loses access to that history. Data remains on disk. Clear browser
data between users on shared devices. The cookie provides separation, not a
login system. This configuration is for trusted users behind access control.

Keys entered in the UI are held in process memory. Sessions expire after one hour
of inactivity on the next request, on eviction or restart. Forget clears the
current browser key. Gemini features send the requested text to Google and
may incur charges. Saved history includes prompts, metadata and rendered videos.
Protect the data folder and backups. Source images stay in the browser.

## Capacity and recovery

One process accepts up to 24 simultaneous connections, three speech/drafting jobs
and two uploads. Heavy requests and new videos share a 30-per-minute session
limit. Back off on 429/503. Never automatically retry a paid request.
The single SQLite library holds up to 20,000 jobs and 8 GiB of video files.
WAV output uses temporary disk space and is limited to 1 GiB per export.
Monitor free disk, memory and CPU. Stop the service before moving the entire
data directory to protected backup storage. Restart to create a fresh library.
A restart marks incomplete browser renders failed.

The built-in HTTP server is not a public internet edge. GitHub Pages alone cannot
run Python, SQLite or Windows speech. Do not expose this service directly or use
multiple worker processes. Report suspected security issues privately to the
repository owner. Omit keys, user scripts, cookies and rendered media.
