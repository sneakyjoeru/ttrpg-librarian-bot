#!/usr/bin/env python3
"""ig-download.py <url> [outdir] - rootless extractor via the piko patched Instagram's own downloader.

Flow: deep link -> reel/post opens -> "More" -> "Download options" -> "Download current media"
      -> the app saves the original file (with audio) to /sdcard/Download/<user>_<mediaid>.<ext>
      -> acceptance (2026-12-29, reel DgxiQ5YiuHi): VIDEO posts accept only a new file
         whose embedded media id equals the shortcode's id (the app names video
         downloads <user>_<container_mediaid>); mismatched files are deleted and the
         session cold-retries. PHOTO posts keep the first-stable-new-file rule because
         the app names them <user>_<item_mediaid> (the item's own id, measured on
         carousel Dg0OZHriKbX, 2026-12-27). A stranger's media is never posted.
      -> pull it here, delete it from the phone, print "RESULT <path> <bytes>".
Reuse/trash policy (owner, 2026-12-15): a verified download is reused for 10 minutes (the
same link re-sent inside the window needs no new app session); cache copies older than the
window are deleted. The phone keeps nothing from a download session: the app's copy is
deleted after the pull, mismatched/leftover files produced during the session are removed
when the session ends.
Exit codes: 0 ok | 4 nothing captured (keyguard / post unreachable) | 5 download failed
              (incl. identity-mismatch: the app never produced a file for this post)
Env: IG_ADB_SERIAL (default: first non-VM device), IG_DL_WAIT (s, default 45),
     IG_DL_CACHE_MINUTES (reuse window, default 10)
"""
import os, random, re, shutil, subprocess, sys, time

ADB = ["/usr/bin/adb"]
VM_SERIAL = "127.0.0.1:5555"
SERIAL = os.environ.get("IG_ADB_SERIAL", "")
WAIT = int(os.environ.get("IG_DL_WAIT", "45"))
XIP = "/data/local/tmp/igui.xml"
DL_DIR = "/sdcard/Download"
LOG = os.path.expanduser("~/android-vm/downloaded.log")
CACHE_DIR = os.path.expanduser("~/android-vm/media/dlcache")
OUT_DIR = os.path.expanduser("~/android-vm/media/out")
CACHE_SECONDS = int(os.environ.get("IG_DL_CACHE_MINUTES", "10")) * 60
MAX_ATTEMPTS = 3
TOTAL_BUDGET = 250          # the service kills the job at 300 s; leave margin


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


AL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"


def media_id(code):
    """Instagram media id as the APP encodes it: the 11-char shortcode decoded as a
    66-bit base64 number (every char a full 6-bit group). This is the id the app puts
    in its download names (<user>_<mediaid>.<ext>) and in the ExoPlayer cache keys -
    identical to ig-fetch.py's media_id(). NOTE: the standard base64url 8-byte decode
    (what the public API "id" field uses) is a DIFFERENT number ~4x smaller - measured
    2026-12-15 on reel Dg-cAzWtloy: app filename 4052799915124218418 vs standard
    decode 1013199978781054604. Identity checks against download filenames must use
    the app's encoding."""
    code = code[:11] if len(code) > 11 else code
    n = 0
    for c in code:
        n = n * 64 + AL.index(c)
    return n


def file_media_id(name):
    """media id embedded in a download name <user>_<mediaid>[ (n)].<ext>; None when absent"""
    m = re.search(r"_(\d{10,25})(?: \(\d+\))?\.[A-Za-z0-9]+$", name)
    return int(m.group(1)) if m else None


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


def sweep_old(d, seconds=None):
    """delete files in d older than the reuse window; returns the removed names"""
    seconds = CACHE_SECONDS if seconds is None else seconds
    now, removed = time.time(), []
    try:
        for n in os.listdir(d):
            p = os.path.join(d, n)
            try:
                if os.path.isfile(p) and now - os.path.getmtime(p) > seconds:
                    os.remove(p)
                    removed.append(n)
            except OSError:
                pass
    except OSError:
        pass
    return removed


def cache_lookup(code, outdir):
    """a verified download of this code from the reuse window: copy it out, no app session"""
    now = time.time()
    try:
        names = os.listdir(CACHE_DIR)
    except OSError:
        return None
    for n in sorted(names):
        p = os.path.join(CACHE_DIR, n)
        if not n.startswith(code + ".") or not os.path.isfile(p):
            continue
        if now - os.path.getmtime(p) < CACHE_SECONDS:
            dest = os.path.join(outdir, os.path.basename(p))
            shutil.copy(p, dest)
            return dest
    return None


def phone_rm(name):
    adb("shell", "rm -f '%s/%s'" % (DL_DIR, name.replace("'", "'\\''")))


def leave_phone_clean():
    """phone rules: end on the home screen with the screen off, no app left running"""
    adb("shell", "am force-stop com.instagram.android")
    adb("shell", "am start -a android.intent.action.MAIN -c android.intent.category.HOME")
    if os.environ.get("IG_KEEP_SCREEN", "") != "1":
        adb("shell", "settings put system screen_off_timeout 3000")
        time.sleep(5)
        adb("shell", "settings put system screen_off_timeout 300000")


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(2)
    code = shortcode_from(sys.argv[1])
    outdir = os.path.expanduser(sys.argv[2] if len(sys.argv) > 2 else "~/android-vm/media/out")
    os.makedirs(outdir, exist_ok=True)
    os.makedirs(CACHE_DIR, exist_ok=True)
    # reuse window: stale cache/output copies are trash now; a fresh verified copy of the
    # same post is served without touching the phone/adb at all (checked before pick_serial/wake)
    swept = sweep_old(CACHE_DIR) + sweep_old(OUT_DIR)
    if swept:
        print("swept %d stale file(s) older than %d min: %s" % (len(swept), CACHE_SECONDS // 60, ", ".join(swept[:5])))
    hit = cache_lookup(code, outdir)
    if hit:
        print("CACHE_HIT %s" % code)
        print("%s: served from %d-minute cache" % (code, CACHE_SECONDS // 60))
        print("RESULT %s %d bytes" % (hit, os.path.getsize(hit)))
        return

    if not pick_serial():
        print("ERROR: no phone on adb")
        sys.exit(4)
    if not wake():
        print("ERROR: keyguard locked - unlock the phone")
        sys.exit(4)

    url = "https://instagram.com/%s/%s/" % (kind_from(sys.argv[1]), code)
    mid = media_id(code)
    print("%s: target media id %d" % (code, mid))
    strict = kind_from(sys.argv[1]) in ("reel", "tv")   # video posts: the filename carries the container id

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

    def dl_size(path):
        return int(adb("shell", "stat -c %%s '%s' 2>/dev/null" % path.replace("'", "'\\''")).stdout.strip() or 0)

    initial = set(listing())          # everything on the phone before this session
    rejected = set()                  # files the app produced for a DIFFERENT post (deleted from the phone)
    deadline = time.time() + TOTAL_BUDGET
    name = None
    for attempt in range(1, MAX_ATTEMPTS + 1):
        if time.time() > deadline:
            break
        before = initial | rejected
        if attempt > 1:
            # a stuck post UI ignores a second deep link: cold-start the app between attempts
            adb("shell", "am force-stop com.instagram.android")
            time.sleep(random.uniform(2, 5))
            if not wake():
                print("ERROR: keyguard locked - unlock the phone")
                sys.exit(4)
        adb("shell", "am start -a android.intent.action.VIEW -d %s -p com.instagram.android" % url)
        t0 = time.time()
        while time.time() - t0 < 30:
            if "com.instagram.android" in focus():
                break
            time.sleep(2)
        time.sleep(6)
        # photo posts expose a direct "Download" action; reels hide it behind More -> Download options
        x = ui()
        tap_ok = True
        if not exists(x, "Download options"):
            d = center(x, "Download")
            if d:
                adb("shell", "input tap %d %d" % d)
                time.sleep(2.5)
                x = ui()
        if not exists(x, "Download options"):
            if not tap_text("More", what="post UI not found"):
                tap_ok = False
        if tap_ok and not tap_text("Download options", what="patched app missing download"):
            tap_ok = False
        if tap_ok and not tap_text("Download current media", what="download action failed"):
            tap_ok = False
        if not tap_ok:
            print("%s: attempt %d: post UI not reachable" % (code, attempt))
            time.sleep(random.uniform(3, 8))
            continue
        time.sleep(1.5)
        # Accept the first NEW file the app produces after the download tap.
        # 2026-12-15 (reel Dg-cAzWtloy): "newest new file wins" picked a stranger's
        # reel (the app had auto-advanced to another post) and the bot posted it as
        # the link's content - so files the app produces for a DIFFERENT post are
        # deleted and never selected. 2026-12-27 (photo carousel Dg0OZHriKbX): the
        # app names video downloads <user>_<container_mediaid> (the id the shortcode
        # decodes to) but photo downloads <user>_<item_mediaid> (the item's own id,
        # never the container's) - an id-equality check alone rejected every photo
        # post. The tap acts on the deep-linked post, so the first stable new file
        # IS this post's media whichever id it carries; an id match is a preference.
        name, last, stable = None, -1, 0
        t0 = time.time()
        while time.time() - t0 < WAIT and time.time() < deadline:
            cur = listing()
            rej_before = len(rejected)
            cand = None
            if strict:
                # 2026-12-29 (reel DgxiQ5YiuHi): the app auto-advanced to a stranger's
                # reel; its file stabilised first and the first-new-file fallback
                # accepted it before the id sweep ever ran. Video filenames carry the
                # container id, so sweep mismatches FIRST and accept only id matches.
                for n in cur:
                    if n in before or n in rejected:
                        continue
                    fid = file_media_id(n)
                    if fid != mid:
                        phone_rm(n)
                        rejected.add(n)
                        print("%s: attempt %d: rejecting %s (media id %s != %d)" % (code, attempt, n, fid, mid))
                for n in cur:
                    if n in before or n in rejected:
                        continue
                    if file_media_id(n) == mid:
                        cand = n
                        break
                if cand is None and len(rejected) > rej_before:
                    print("%s: attempt %d: app downloaded a different post; cold-retry" % (code, attempt))
                    break
            else:
                # Prefer a file whose embedded media id IS this post's (video posts);
                # photo posts carry the item's own id, so fall back to the first new file.
                for n in cur:                      # listing() is newest-first
                    if n in before or n in rejected:
                        continue
                    if file_media_id(n) == mid:
                        cand = n
                        break
                if cand is None:
                    for n in cur:
                        if n in before or n in rejected:
                            continue
                        cand = n
                        break
            if cand:
                size = dl_size("%s/%s" % (DL_DIR, cand))
                if size > 10000:
                    if cand == name and size == last:
                        stable += 1
                        if stable >= 3:        # 6 s without growth: the app finished writing
                            name = cand
                            break
                    else:
                        name, last, stable = cand, size, 0
            if not strict:
                # Files the app produced for a different post (auto-advance) are
                # session trash: delete them so a stranger's media never reaches Discord.
                for n in cur:
                    if n in before or n in rejected:
                        continue
                    if n == cand:
                        continue
                    fid = file_media_id(n)
                    if fid is not None and fid != mid:
                        phone_rm(n)
                        rejected.add(n)
                        print("%s: attempt %d: rejecting %s (media id %d != %d)" % (code, attempt, n, fid, mid))
            time.sleep(2)
        if name:
            break
        print("%s: attempt %d: no new download file appeared" % (code, attempt))
        time.sleep(random.uniform(3, 8))

    if not name:
        # session trash: everything the app session produced that we did not select goes
        for n in listing():
            if n not in initial:
                phone_rm(n)
                print("%s: removing leftover %s" % (code, n))
        leave_phone_clean()
        print("ERROR: the app never produced a download file for post %s (media id %d); refusing to post a stranger's media" % (code, mid))
        sys.exit(5)

    if strict and file_media_id(name) != mid:
        print("ERROR: accepted %s whose media id %s != %d; refusing" % (name, file_media_id(name), mid))
        leave_phone_clean()
        sys.exit(5)

    src = "%s/%s" % (DL_DIR, name)
    ext = os.path.splitext(name)[1].lower() or ".mp4"
    dest = os.path.join(outdir, code + ext)
    adb("pull", src, dest)
    if not os.path.exists(dest) or os.path.getsize(dest) < 10000:
        print("ERROR: pull failed")
        sys.exit(5)
    # keep the phone clean: remove the app's copy, remember what we touched, and sweep
    # every other file this session produced (unknown-named duplicates included)
    phone_rm(name)
    for n in listing():
        if n not in initial and n not in rejected:
            phone_rm(n)
            print("%s: removing leftover %s" % (code, n))
    with open(LOG, "a") as f:
        f.write("%s %s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%S"), src, os.path.getsize(dest)))
    # local reuse cache: keep the verified file for the window, then it is trash too
    try:
        shutil.copy(dest, os.path.join(CACHE_DIR, os.path.basename(dest)))
    except OSError as e:
        print("cache copy failed: %s" % e)
    sweep_old(CACHE_DIR)
    sweep_old(OUT_DIR)
    leave_phone_clean()
    print("DOWNLOAD %s from %s" % (code, name))
    print("RESULT %s %d bytes" % (dest, os.path.getsize(dest)))


if __name__ == "__main__":
    main()
