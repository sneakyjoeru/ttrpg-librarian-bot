#!/usr/bin/env python3
"""ig-capture.py <reel-url-or-shortcode> [outdir] - rootless capture path for the P30 Pro.

Opens the post with a normal deep link like a person, records the screen with scrcpy
(MediaCodec, no root needed) and delivers the played media:
  * moving picture -> <shortcode>.mp4 (cropped, H.264)
  * still frame     -> <shortcode>.jpg (the frame itself)
Prints "RESULT <path> <bytes>" like ig-fetch.py so ig-vm-service.py can serve it.

Exit codes: 0 ok | 4 nothing captured (keyguard / post not reachable) | 5 decode problem
Env:
  IG_ADB_SERIAL      adb serial of the phone (default: first device that is not the VM 127.0.0.1:5555)
  IG_CAPTURE_SECONDS recording length, default 20
  IG_MAX_SIZE        scrcpy max size (longest side), default 2340
  IG_REC_BITRATE     scrcpy bitrate, default 25M
  IG_CAPTURE_CROP    optional ffmpeg crop filter, e.g. "crop=1080:1920:0:210"
  IG_KEEP_SCREEN=1   leave the phone screen on after the session
"""
import os, random, re, subprocess, sys, tempfile, time
from PIL import Image, ImageChops

ADB = ["/usr/bin/adb"]
VM_SERIAL = "127.0.0.1:5555"
SERIAL = os.environ.get("IG_ADB_SERIAL", "")
SECONDS = int(os.environ.get("IG_CAPTURE_SECONDS", "20"))
MAX_SIZE = os.environ.get("IG_MAX_SIZE", "2340")
BITRATE = os.environ.get("IG_REC_BITRATE", "25M")
CROP = os.environ.get("IG_CAPTURE_CROP", "crop=1080:1920:0:210")
KEEP_SCREEN = os.environ.get("IG_KEEP_SCREEN", "") == "1"


def sh(*a, timeout=120):
    try:
        return subprocess.run(list(a), capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(a, 124, "", "timeout")


def adb(*a, timeout=120):
    return sh(*ADB, "-s", SERIAL, *a, timeout=timeout)


def shortcode_from(arg):
    m = re.search(r"/(?:reel|reels|p|tv)/([A-Za-z0-9_-]+)", arg)
    return m.group(1) if m else arg.strip("/ ")


def kind_from(arg):
    m = re.search(r"/(reel|reels|p|tv)/", arg)
    k = m.group(1) if m else "reel"
    return "reel" if k == "reels" else k


def pick_serial():
    global SERIAL
    if SERIAL:
        if ":" in SERIAL:
            sh(*ADB, "connect", SERIAL)
        return SERIAL
    out = sh(*ADB, "devices").stdout.splitlines()
    for line in out[1:]:
        parts = line.split()
        if len(parts) >= 2 and parts[1] == "device" and parts[0] != VM_SERIAL:
            SERIAL = parts[0]
            return SERIAL
    return ""


def display_state():
    out = adb("shell", "dumpsys display").stdout
    m = re.search(r"mState=(\w+)", out)
    return m.group(1) if m else ""


def focus():
    return adb("shell", "dumpsys window | grep -m1 mCurrentFocus").stdout.strip()


def unlocked():
    f = focus()
    return "mCurrentFocus=null" not in f and f != ""


def wake():
    if display_state() == "OFF":
        adb("shell", "input keyevent 26")
        time.sleep(1.5)
    if not unlocked():                      # swipe up once (keyguard bouncer) - no pattern entry without root
        adb("shell", "input swipe 540 2000 540 700 250")
        time.sleep(1.2)
    return unlocked()


def leave_app():
    adb("shell", "am force-stop com.instagram.android")
    if not KEEP_SCREEN:
        adb("shell", "am start -a android.intent.action.MAIN -c android.intent.category.HOME")
        adb("shell", "settings put system screen_off_timeout 3000")
        time.sleep(5)
        adb("shell", "settings put system screen_off_timeout 300000")


def record(path):
    cmd = ["/usr/bin/scrcpy", "-s", SERIAL, "-N", "--no-window", "-r", path,
           "--time-limit", str(SECONDS), "--max-size", MAX_SIZE, "-b", BITRATE]
    r = sh(*cmd, timeout=SECONDS + 40)
    return os.path.exists(path) and os.path.getsize(path) > 10000


def frames(video, work):
    outs = []
    for tag, frac in (("a", 0.2), ("b", 0.8)):
        p = os.path.join(work, "f_%s.png" % tag)
        sh("ffmpeg", "-y", "-v", "error", "-ss", str(frac * SECONDS), "-i", video, "-frames:v", "1", p)
        if os.path.exists(p):
            outs.append(p)
    return outs


def is_still(fa, fb):
    try:
        a = Image.open(fa).convert("L").resize((160, 160))
        b = Image.open(fb).convert("L").resize((160, 160))
        diff = ImageChops.difference(a, b)
        hist = diff.histogram()
        mean = sum(i * n for i, n in enumerate(hist)) / float(sum(hist))
        return mean < 2.0
    except Exception:
        return False


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(2)
    code = shortcode_from(sys.argv[1])
    outdir = os.path.expanduser(sys.argv[2] if len(sys.argv) > 2 else "~/android-vm/media/out")
    os.makedirs(outdir, exist_ok=True)
    if not pick_serial():
        print("ERROR: no phone on adb"); sys.exit(4)
    if not wake():
        print("ERROR: keyguard locked - unlock the phone (pattern cannot be injected without root)"); sys.exit(4)
    url = "https://instagram.com/%s/%s/" % (kind_from(sys.argv[1]), code)
    time.sleep(random.uniform(2, 6))
    adb("shell", "am start -a android.intent.action.VIEW -d %s -p com.instagram.android" % url)
    t0 = time.time()
    while time.time() - t0 < 30:
        if "com.instagram.android" in focus():
            break
        time.sleep(2)
    time.sleep(6)
    work = tempfile.mkdtemp(prefix="igcap_")
    rec = os.path.join(work, "rec.mp4")
    if not record(rec):
        leave_app()
        print("ERROR: scrcpy recording failed")
        sys.exit(5)
    fs = frames(rec, work)
    still = len(fs) == 2 and is_still(fs[0], fs[1])
    if still:
        dest = os.path.join(outdir, code + ".jpg")
        sh("ffmpeg", "-y", "-v", "error", "-i", fs[1], "-vf", CROP, "-q:v", "2", dest)
        if not os.path.exists(dest):
            dest = os.path.join(outdir, code + ".png")
            sh("ffmpeg", "-y", "-v", "error", "-i", fs[1], "-vf", CROP, dest)
    else:
        dest = os.path.join(outdir, code + ".mp4")
        sh("ffmpeg", "-y", "-v", "error", "-i", rec, "-vf", CROP,
           "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
           "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", dest)
    leave_app()
    if not os.path.exists(dest):
        print("ERROR: could not decode capture"); sys.exit(5)
    print("CAPTURE %s still=%s" % (code, still))
    print("RESULT %s %d bytes" % (dest, os.path.getsize(dest)))


if __name__ == "__main__":
    main()
