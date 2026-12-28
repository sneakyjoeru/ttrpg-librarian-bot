#!/usr/bin/env python3
"""ig-vm-service.py - HTTP front door to the Android VM's Instagram extractor (ig-fetch.py).

POST /fetch   {"url": "https://www.instagram.com/reel/<code>/", "guild_id": "<discord guild id>"}
              -> 200 + media bytes   (headers: X-Kind: image|video, X-Filename, Content-Type)
              -> 4xx/5xx + JSON {"error": "..."}   (503 account-blocked / vm-down, 429 busy / rate-limited)
GET  /health  -> {"ok": true, "vm": "device|down", "busy": bool, "account": "OK|PENDING|BLOCKED|LOGGED_OUT|UNKNOWN"}
GET  /queue   -> {"running": {shortcode,since,waiters}|null, "waiting": [{shortcode,position,since,waiters}],
                  "cache": {"dir": ..., "minutes": ...}}

Media responses carry X-Shortcode and X-Cache: hit|miss. A fresh verified copy in the
extractor's reuse cache (~/android-vm/media/dlcache, IG_DL_CACHE_MINUTES, default 10) is
served immediately without the lock, the queue or the phone. Duplicate requests for a
queued/running shortcode share one extraction and receive the same bytes.

Security (all enforced here, independently of the bot):
  * Authorization: Bearer <IG_VM_TOKEN> on every request (constant-time compare)
  * guild_id must be in IG_VM_ALLOWED_GUILDS (the Discord servers you allow); anything else -> 403, nothing runs
  * url must be an instagram.com reel/p/tv link (strict regex); no shell is ever involved
  * binds only to IG_VM_BIND (the docker bridge gateway), never 0.0.0.0
  * one extraction at a time (the VM has one screen); at most 3 jobs waiting
  * nothing is run while the Instagram account is flagged BLOCKED / LOGGED_OUT / PENDING (ig_state.py)
  * video responses are identity-checked before the bot posts them: the extractor's
    source filename media id must decode to the request's shortcode (owner, 2026-12-29)
Config: env file (KEY=VALUE lines) given as argv[1], default ~/android-vm/ig-vm-service.env
"""
import hmac, json, os, re, subprocess, sys, tempfile, threading, time, shutil
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOME = os.path.expanduser("~/android-vm")
sys.path.insert(0, HOME)
import ig_state

ENVF = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HOME, "ig-vm-service.env")
LOG = os.path.join(HOME, "ig-vm-service.log")
URL_RE = re.compile(r"^https?://(?:www\.)?instagram\.com/(?:reel|reels|p|tv)/[A-Za-z0-9_-]{5,40}/?(?:\?[^\s#]*)?$")
MAX_BYTES = 100 * 1024 * 1024
JOB_TIMEOUT = 300      # includes the randomized pacing wait (<=125 s) and the human-like dwell after the result
MAX_WAITING = 3
CACHE_DIR = os.path.join(HOME, "media", "dlcache")


def load_env(path):
    cfg = {}
    for line in open(path):
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            cfg[k.strip()] = v.strip()
    return cfg


CFG = load_env(ENVF)
TOKEN = CFG["IG_VM_TOKEN"]
ALLOWED = {g.strip() for g in CFG.get("IG_VM_ALLOWED_GUILDS", "").split(",") if g.strip()}
BIND = CFG.get("IG_VM_BIND", "127.0.0.1")
PORT = int(CFG.get("IG_VM_PORT", "8911"))
ADB_SERIAL = CFG.get("IG_ADB_SERIAL", "127.0.0.1:5555")   # P30 Pro phone: IG_ADB_SERIAL=<adb-serial>
ROOT_MODE = CFG.get("IG_ROOT_MODE", "adb")                 # su on the phone (Magisk), adb on the VM
if not TOKEN or len(TOKEN) < 24 or not ALLOWED:
    sys.exit("refusing to start: need IG_VM_TOKEN (>=24 chars) and IG_VM_ALLOWED_GUILDS")
CACHE_SECONDS = int(CFG.get("IG_DL_CACHE_MINUTES") or os.environ.get("IG_DL_CACHE_MINUTES") or "10") * 60

LOCK = threading.Lock()                 # single-screen lock: one extraction on the phone at a time
STATE_LOCK = threading.Lock()
COND = threading.Condition(STATE_LOCK)
RUNNING = None                          # Job currently holding the phone
WAITING = []                            # FIFO queue of Job objects awaiting the phone
JOBS = {}                               # shortcode -> Job (queued or running)


class Job:
    """One extraction keyed by Instagram shortcode; duplicate requests attach as waiters."""
    __slots__ = ("shortcode", "since", "running_since", "waiters", "done", "result")

    def __init__(self, shortcode):
        self.shortcode = shortcode
        self.since = time.time()
        self.running_since = None
        self.waiters = 1
        self.done = threading.Event()
        self.result = None


def log(msg):
    with open(LOG, "a") as f:
        f.write("%s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%S%z"), msg))


def vm_state():
    try:
        if ROOT_MODE != "su":
            subprocess.run(["/usr/bin/adb", "connect", ADB_SERIAL], capture_output=True, text=True, timeout=10)
        r = subprocess.run(["/usr/bin/adb", "-s", ADB_SERIAL, "get-state"], capture_output=True, text=True, timeout=10)
        return r.stdout.strip() or "down"
    except Exception:
        return "down"


def shortcode(url):
    m = re.search(r"/(?:reel|reels|p|tv)/([A-Za-z0-9_-]+)", url)
    return m.group(1) if m else url.strip("/ ")


_DL_AL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"


def app_media_id(code):
    """Instagram media id as the app encodes it (shortcode as 6-bit base64 groups) -
    identical to ig-download.py's media_id(); used by the pre-post identity check."""
    code = code[:11] if len(code) > 11 else code
    n = 0
    for c in code:
        n = n * 64 + _DL_AL.index(c)
    return n


def file_media_id(name):
    """media id embedded in a download name <user>_<mediaid>[ (n)].<ext>; None when absent"""
    m = re.search(r"_(\d{10,25})(?: \(\d+\))?\.[A-Za-z0-9]+$", name)
    return int(m.group(1)) if m else None


def cache_lookup(sc):
    """fresh verified copy of this shortcode from the extractor's reuse cache -> (kind, filename, data) or None"""
    now = time.time()
    try:
        names = sorted(os.listdir(CACHE_DIR))
    except OSError:
        return None
    for n in names:
        if not n.startswith(sc + "."):
            continue
        p = os.path.join(CACHE_DIR, n)
        try:
            if not os.path.isfile(p) or now - os.path.getmtime(p) >= CACHE_SECONDS:
                continue
            if os.path.getsize(p) > MAX_BYTES:
                continue
            data = open(p, "rb").read()
        except OSError:
            continue
        kind = "video" if n.lower().endswith(".mp4") else "image"
        return kind, n, data
    return None


def snapshot_locked():
    return {
        "running": ({"shortcode": RUNNING.shortcode, "since": RUNNING.running_since or RUNNING.since,
                     "waiters": RUNNING.waiters} if RUNNING is not None else None),
        "waiting": [{"shortcode": j.shortcode, "position": i + 1, "since": j.since, "waiters": j.waiters}
                    for i, j in enumerate(WAITING)],
        "cache": {"dir": CACHE_DIR, "minutes": CACHE_SECONDS // 60},
    }


def queue_snapshot():
    with COND:
        return snapshot_locked()


class H(BaseHTTPRequestHandler):
    server_version = "ig-vm/2"

    def log_message(self, fmt, *a):  # silence default stderr logging
        pass

    def _json(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def _auth(self):
        got = self.headers.get("Authorization", "")
        want = "Bearer " + TOKEN
        return hmac.compare_digest(got.encode(), want.encode())

    def _send_media(self, kind, fn, data, sc, cache_state, partial=False, partial_audio=False):
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4" if kind == "video" else ("image/jpeg" if fn.endswith(".jpg") else "image/png"))
        self.send_header("X-Kind", kind)
        self.send_header("X-Filename", fn)
        self.send_header("X-Shortcode", sc)
        self.send_header("X-Cache", cache_state)
        self.send_header("Content-Length", str(len(data)))
        if partial:   # ig-fetch could not complete the DASH video stream: only the first segment(s)
            self.send_header("X-Partial", "1")
        if partial_audio:
            self.send_header("X-Partial-Audio", "1")
        self.end_headers()
        self.wfile.write(data)
        self.wfile.flush()

    def _send_result(self, result, cache_state):
        if result and result[0] == "ok":
            d = result[1]
            return self._send_media(d["kind"], d["filename"], d["data"], d["shortcode"], cache_state,
                                    d.get("partial", False), d.get("partial_audio", False))
        code, obj = (result[1], result[2]) if result else (500, {"error": "internal"})
        return self._json(code, obj)

    def do_GET(self):
        if not self._auth():
            return self._json(401, {"error": "unauthorized"})
        if self.path == "/health":
            st = ig_state.load()
            snap = queue_snapshot()
            return self._json(200, {"ok": True, "vm": vm_state(), "busy": snap["running"] is not None,
                                    "waiting": len(snap["waiting"]), "queue": snap,
                                    "account": st.get("state"), "account_since": st.get("since"), "account_checked": st.get("checked_at")})
        if self.path == "/queue":
            return self._json(200, queue_snapshot())
        self._json(404, {"error": "not-found"})

    def do_POST(self):
        global RUNNING
        if not self._auth():
            return self._json(401, {"error": "unauthorized"})
        if self.path != "/fetch":
            return self._json(404, {"error": "not-found"})
        try:
            n = int(self.headers.get("Content-Length", "0"))
            if n <= 0 or n > 4096:
                return self._json(400, {"error": "bad-body"})
            req = json.loads(self.rfile.read(n))
            url = str(req.get("url", ""))
            guild = str(req.get("guild_id", ""))
        except Exception:
            return self._json(400, {"error": "bad-json"})
        if guild not in ALLOWED:
            log("DENY guild=%s url=%s" % (guild[:24], url[:80]))
            return self._json(403, {"error": "guild-not-allowed"})
        if not URL_RE.match(url):
            return self._json(400, {"error": "bad-url"})
        sc = shortcode(url)
        # reuse cache pre-check: fresh verified copy -> serve without lock/queue/phone
        hit = cache_lookup(sc)
        if hit:
            kind, fn, data = hit
            log("CACHE-HIT guild=%s sc=%s %s bytes=%d" % (guild, sc, fn, len(data)))
            return self._send_media(kind, fn, data, sc, "hit")
        if ig_state.blocked():
            st = ig_state.load()
            log("503 account-blocked state=%s guild=%s" % (st.get("state"), guild))
            return self._json(503, {"error": "account-blocked", "state": st.get("state")})
        if vm_state() != "device":
            log("503 vm-down guild=%s" % guild)
            return self._json(503, {"error": "vm-down"})

        # join an existing shortcode job as a waiter, or take a FIFO queue slot as its leader
        with COND:
            job = JOBS.get(sc)
            if job is not None:
                job.waiters += 1
                leader = False
                busy_snapshot = None
            elif len(WAITING) >= MAX_WAITING:
                busy_snapshot = snapshot_locked()
                job = None
                leader = False
            else:
                job = Job(sc)
                JOBS[sc] = job
                WAITING.append(job)
                leader = True
                busy_snapshot = None
        if busy_snapshot is not None:
            return self._json(429, {"error": "busy", "queue": busy_snapshot})

        if not leader:
            log("JOIN guild=%s sc=%s waiters=%d" % (guild, sc, job.waiters))
            if not job.done.wait(timeout=JOB_TIMEOUT + 120):
                return self._json(504, {"error": "timeout"})
            return self._send_result(job.result, "miss")

        # leader: FIFO turn -> single-screen LOCK -> one extraction -> publish result for all waiters
        deadline = job.since + JOB_TIMEOUT
        got_turn = False
        with COND:
            while time.time() < deadline:
                if RUNNING is None and WAITING and WAITING[0] is job:
                    WAITING.pop(0)
                    RUNNING = job
                    job.running_since = time.time()
                    got_turn = True
                    break
                COND.wait(min(0.5, max(0.01, deadline - time.time())))
            if not got_turn:
                if job in WAITING:
                    WAITING.remove(job)
                JOBS.pop(sc, None)
                job.result = ("err", 429, {"error": "busy"})
                job.done.set()
                COND.notify_all()
        if not got_turn:
            return self._send_result(job.result, "miss")

        out = None
        proc = None
        lock_held = False
        try:
            lock_held = LOCK.acquire(timeout=max(1, deadline - time.time()))
            if not lock_held:
                job.result = ("err", 429, {"error": "busy"})
                job.done.set()
                return self._send_result(job.result, "miss")
            out = tempfile.mkdtemp(prefix="igvm_")
            t0 = time.time()
            proc = subprocess.Popen(["python3", os.path.join(HOME, CFG.get("IG_FETCH_SCRIPT", "ig-fetch.py")), url, out],
                                    env=dict(os.environ, **{k: v for k, v in CFG.items() if k.startswith("IG_")}),
                                    stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, text=True)
            lines, result_seen = [], False
            result = None
            deadline = t0 + JOB_TIMEOUT
            # answer as soon as the RESULT line appears; the extractor then finishes its human-like dwell on its own
            while time.time() < deadline:
                line = proc.stdout.readline()
                if not line:
                    break
                lines.append(line.strip())
                if line.startswith("RESULT"):
                    result_seen = True
                    break
            else:
                proc.kill()
                log("TIMEOUT guild=%s url=%s" % (guild, url[:80]))
                result = ("err", 504, {"error": "timeout"})
            if result is None and not result_seen:
                rc = proc.wait(timeout=30)
                tail = " | ".join(lines[-3:])[:200]
                log("FAIL guild=%s url=%s rc=%s %s" % (guild, url[:80], rc, tail))
                if rc == 7:
                    st = ig_state.load()
                    result = ("err", 503, {"error": "account-blocked", "state": st.get("state"), "detail": tail})
                elif rc == 8:
                    result = ("err", 429, {"error": "rate-limited", "detail": tail})
                else:
                    result = ("err", 502, {"error": "extract-failed", "detail": tail})
            if result is None:
                files = [f for f in os.listdir(out) if f.lower().endswith((".png", ".jpg", ".mp4"))]
                if not files:
                    result = ("err", 502, {"error": "extract-failed", "detail": "no output file"})
                else:
                    fn = files[0]
                    path = os.path.join(out, fn)
                    size = os.path.getsize(path)
                    if size > MAX_BYTES:
                        result = ("err", 413, {"error": "too-large", "size": size})
                    else:
                        kind = "video" if fn.endswith(".mp4") else "image"
                        # Pre-post identity check (owner, 2026-12-29, reel DgxiQ5YiuHi):
                        # the extractor logs "DOWNLOAD <sc> from <phone name>"; for video
                        # posts that name carries the container media id. If it does not
                        # match the shortcode's id the app downloaded a stranger's reel -
                        # fail so the bot never posts it. Photo posts carry the item's
                        # own id, so the check is video-only.
                        if kind == "video":
                            src_name = None
                            for l in lines:
                                if l.startswith("DOWNLOAD ") and " from " in l:
                                    src_name = l.split(" from ", 1)[1].strip()
                            fid = file_media_id(src_name) if src_name else None
                            want = app_media_id(sc)
                            if fid is not None and fid != want:
                                log("IDENTITY-MISMATCH guild=%s sc=%s file=%s id=%s != %s" % (guild, sc, src_name, fid, want))
                                result = ("err", 502, {"error": "identity-mismatch",
                                                       "detail": "%s carries media id %s, shortcode decodes to %s" % (src_name, fid, want)})
                        if result is None:
                            data = open(path, "rb").read()
                            partial = any(l.startswith("PARTIAL ") for l in lines)          # video truncated to its beginning
                            partial_audio = any(l.startswith("PARTIAL_AUDIO") for l in lines)  # full video, audio ends early
                            result = ("ok", {"shortcode": sc, "kind": kind, "filename": fn, "data": data,
                                             "partial": partial, "partial_audio": partial_audio})
            job.result = result
            job.done.set()
            self._send_result(result, "miss")
            if result[0] == "ok":
                d = result[1]
                log("OK guild=%s sc=%s %s kind=%s bytes=%d %.1fs%s" % (guild, sc, d["filename"], d["kind"], len(d["data"]), time.time() - t0,
                    " PARTIAL" if d["partial"] else (" PARTIAL_AUDIO" if d["partial_audio"] else "")))
                try:  # keep the UI lock until the extractor has left the app
                    proc.wait(timeout=90)
                except subprocess.TimeoutExpired:
                    proc.kill()
        except Exception as e:
            log("ERROR guild=%s %r" % (guild, e))
            if not job.done.is_set():
                job.result = ("err", 500, {"error": "internal"})
                job.done.set()
            try:
                self._json(500, {"error": "internal"})
            except Exception:
                pass
        finally:
            if not job.done.is_set():
                job.result = ("err", 500, {"error": "internal"})
                job.done.set()
            if proc and proc.poll() is None:
                proc.kill()
            if out:
                shutil.rmtree(out, ignore_errors=True)
            with COND:
                if lock_held:
                    LOCK.release()
                RUNNING = None
                JOBS.pop(sc, None)
                COND.notify_all()


if __name__ == "__main__":
    log("start bind=%s:%d allowed=%s" % (BIND, PORT, sorted(ALLOWED)))
    ThreadingHTTPServer((BIND, PORT), H).serve_forever()
