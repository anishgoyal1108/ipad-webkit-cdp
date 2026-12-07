#!/usr/bin/env python3
"""Copy a file over USB into an app's Documents folder on an iPad or iPhone, or list what is there.

It uses house_arrest's documents view (VendDocuments), so the app must have file sharing enabled
(UIFileSharingEnabled). The default is Firefox, whose downloads live in Documents/Downloads and show in
Firefox > Downloads and in Files > On My iPad > Firefox > Downloads.

Run it with the Python that has pymobiledevice3, for a pipx install:

    ~/.local/share/pipx/venvs/pymobiledevice3/bin/python -I ipad-push.py list
    ~/.local/share/pipx/venvs/pymobiledevice3/bin/python -I ipad-push.py push <local-file>

push refuses to overwrite a file of the same name and compares sizes afterwards. Listings print only the
names that match --match, so a log of a run does not carry the names of everything else in the folder.
"""
import argparse
import asyncio
import fnmatch
import os
import posixpath
import sys


async def ls(ha, path, pattern):
    try:
        names = await ha.listdir(path)
    except Exception as e:
        print(f"{path}: cannot list ({type(e).__name__}: {e})")
        return
    print(f"{path}: {len(names)} entries (only names matching {pattern!r} are printed)")
    for n in sorted(names):
        if n in (".", "..") or not fnmatch.fnmatchcase(n, pattern):
            continue
        try:
            st = await ha.stat(posixpath.join(path, n))
            print(f"  {n}  {st.get('st_ifmt')}  {st.get('st_size')} bytes")
        except Exception as e:
            print(f"  {n}  (stat failed: {type(e).__name__})")


async def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("mode", nargs="?", default="list", choices=["list", "push"])
    ap.add_argument("file", nargs="?", help="push: the local file to copy")
    ap.add_argument("--bundle", default="org.mozilla.ios.Firefox", help="bundle id of the app (default: %(default)s)")
    ap.add_argument("--dir", default="/Documents/Downloads", help="folder inside the app's container (default: %(default)s)")
    ap.add_argument("--match", metavar="GLOB", help="which names a listing prints (default: every name for list, the pushed file's name for push)")
    a = ap.parse_args()
    if a.mode == "push" and not a.file:
        ap.error("push needs a local file")
    pattern = a.match or (os.path.basename(a.file) if a.mode == "push" else "*")

    from pymobiledevice3.lockdown import create_using_usbmux
    from pymobiledevice3.services.house_arrest import HouseArrestService

    lockdown = await create_using_usbmux(autopair=False)
    ha = await HouseArrestService.create(lockdown, a.bundle, documents_only=True)
    try:
        await ls(ha, "/Documents", pattern)
        await ls(ha, a.dir, pattern)
        if a.mode == "push":
            local = a.file
            remote = posixpath.join(a.dir, os.path.basename(local))
            if not await ha.isdir(a.dir):
                print(f"{a.dir} does not exist: refusing (for Firefox, open its Downloads once or download any file, then retry)")
                return 2
            if await ha.exists(remote):
                print(f"{remote} exists: refusing to overwrite")
                return 2
            size = os.path.getsize(local)
            print(f"pushing {os.path.basename(local)} ({size} bytes) -> {remote}")
            await ha.push(local, remote, progress_bar=False)
            st = await ha.stat(remote)
            ok = int(st.get("st_size", -1)) == size
            print(f"on device: {remote} {st.get('st_size')} bytes; size matches: {ok}")
            await ls(ha, a.dir, pattern)
            return 0 if ok else 1
        return 0
    finally:
        await ha.close()


sys.exit(asyncio.run(main()))
