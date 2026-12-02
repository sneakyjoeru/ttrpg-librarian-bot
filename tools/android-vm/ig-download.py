#!/usr/bin/env python3
"""ig-download.py <url> [outdir] - rootless extractor via the piko patched Instagram's own downloader.

Flow: deep link -> reel/post opens -> "More" -> "Download options" -> "Download current media"
      -> the app saves the original file (with audio) to /sdcard/Download/<user>_<mediaid>.<ext>
      -> pull it here, delete it from the phone, print "RESULT <path> <bytes>".
Exit codes: 0 ok | 4 nothing captured (keyguard / post unreachable) | 5 download failed
Env: IG_ADB_SERIAL (default: first non-VM device), IG_DL_WAIT (s, default 45)
"""
import os, re, shutil, subprocess, sys, tempfile, time

ADB = ["/usr/bin/adb"]
VM_SERIAL = "127.0.0.1:5555"
SERIAL = os.environ.get("IG_ADB_SERIAL", "")
WAIT = int(os.environ.get("IG_DL_WAIT", "45"))
XIP = "/data/local/tmp/igui.xml"
DL_DIR = "/sdcard/Download"
LOG = os.path.expanduser("~/android-vm/downloaded.log")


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
        p = line.split()
        if len(p) >= 2 and p[1] == "device" and p[0] != VM_SERIAL:
            SERIAL = p[0]
            return SERIAL
    return ""


def focus():
    return adb("shell", "dumpsys window | grep -m1 mCurrentFocus").stdout.strip()


def unlocked():
    f = focus()
    return f != "" and "mCurrentFocus=null" not in f


def wake():
    st = adb("shell", "dumpsys display | grep -m1 mState=").stdout
    if "mState=OFF" in st:
        adb("shell", "input keyevent 26")
        time.sleep(1.5)
    if not unlocked():
        adb("shell", "input swipe 540 2000 540 700 250")
        time.sleep(1.2)
    return unlocked()


def ui():
    adb("shell", "uiautomator dump %s >/dev/null 2>&1" % XIP)
    return adb("shell", "cat %s" % XIP).stdout


def center(xml, *needles):
    """first node whose text/content-desc contains one of the needles -> (x, y) centre or None"""
    for n in needles:
        for m in re.finditer(r'<node[^>]*?(?:text|content-desc)="[^"]*%s[^"]*"[^>]*?bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"' % re.escape(n), xml):
            x1, y1, x2, y2 = map(int, m.groups())
            return (x1 + x2) // 2, (y1 + y2) // 2
    return None


def listing():
    """names in DL_DIR, newest first (line-wise: names may contain spaces)"""
    out = adb("shell", "ls -1t %s 2>/dev/null | head -20" % DL_DIR).stdout
    return [n.strip() for n in out.splitlines() if n.strip()]


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(2)
    code = shortcode_from(sys.argv[1])
    outdir = os.path.expanduser(sys.argv[2] if len(sys.argv) > 2 else "~/android-vm/media/out")
    os.makedirs(outdir, exist_ok=True)
    if not pick_serial():
        print("ERROR: no phone on adb")
        sys.exit(4)
    if not wake():
        print("ERROR: keyguard locked - unlock the phone")
        sys.exit(4)
    before = set(listing())
    url = "https://instagram.com/%s/%s/" % (kind_from(sys.argv[1]), code)
    adb("shell", "am start -a android.intent.action.VIEW -d %s -p com.instagram.android" % url)
    t0 = time.time()
    while time.time() - t0 < 30:
        if "com.instagram.android" in focus():
            break
        time.sleep(2)
    time.sleep(6)
    def tap_text(label, tries=8, what="UI element"):
        """poll the UI until a node whose text/content-desc contains label appears, then tap it"""
        for _ in range(tries):
            c = center(ui(), label)
            if c:
                adb("shell", "input tap %d %d" % c)
                time.sleep(1.5)
                return True
            time.sleep(1.5)
        print("ERROR: %s (%s missing)" % (what, label))
        return False

    def exists(xml, label):
        return any(label in m.group(1) for m in re.finditer(r'<node[^>]*?(?:text|content-desc)="([^"]*)"', xml))

    # photo posts expose a direct "Download" action; reels hide it behind More -> Download options
    x = ui()
    if not exists(x, "Download options"):
        d = center(x, "Download")
        if d:
            adb("shell", "input tap %d %d" % d)
            time.sleep(2.5)
            x = ui()
    if not exists(x, "Download options"):
        if not tap_text("More", what="post UI not found"):
            sys.exit(4)
    if not tap_text("Download options", what="patched app missing download"):
        sys.exit(4)
    if not tap_text("Download current media", what="download action failed"):
        sys.exit(4)
    time.sleep(1.5)
    # wait for the file to appear and stop growing
    name, last, stable = None, -1, 0
    t0 = time.time()
    while time.time() - t0 < WAIT:
        cands = [n for n in listing() if n not in before]
        if cands:
            name = cands[0]
            q = "%s/%s" % (DL_DIR, name)
            size = int(adb("shell", "stat -c %%s '%s' 2>/dev/null" % q.replace("'", "'\\''")).stdout.strip() or 0)
            if size > 10000 and size == last:
                stable += 1
                if stable >= 3:      # 6 s without growth: the app finished writing
                    break
            else:
                stable = 0
            last = size
        time.sleep(2)
    if not name:
        print("ERROR: download did not produce a file")
        sys.exit(5)
    src = "%s/%s" % (DL_DIR, name)
    ext = os.path.splitext(name)[1].lower() or ".mp4"
    dest = os.path.join(outdir, code + ext)
    adb("pull", src, dest)
    if not os.path.exists(dest) or os.path.getsize(dest) < 10000:
        print("ERROR: pull failed")
        sys.exit(5)
    # keep the phone clean: remove the app's copy and remember what we touched
    adb("shell", "rm -f '%s'" % src.replace("'", "'\\''"))
    with open(LOG, "a") as f:
        f.write("%s %s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%S"), src, os.path.getsize(dest)))
    # phone rules: end on the main screen with the screen off, no app left running
    adb("shell", "am force-stop com.instagram.android")
    adb("shell", "am start -a android.intent.action.MAIN -c android.intent.category.HOME")
    if os.environ.get("IG_KEEP_SCREEN", "") != "1":
        adb("shell", "settings put system screen_off_timeout 3000")
        time.sleep(5)
        adb("shell", "settings put system screen_off_timeout 300000")
    print("DOWNLOAD %s from %s" % (code, name))
    print("RESULT %s %d bytes" % (dest, os.path.getsize(dest)))


if __name__ == "__main__":
    main()
