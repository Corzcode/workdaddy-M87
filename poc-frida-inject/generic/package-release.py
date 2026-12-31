#!/usr/bin/env python3
"""Package built WorkDaddy-Frida binary with one-click scripts into a zip.

Used by CI (and usable locally):
  python generic/package-release.py --platform windows --arch x64 --output-dir release-poc
  python generic/package-release.py --platform linux --arch x64 --output-dir release-poc
  python generic/package-release.py --platform macos --arch arm64 --output-dir release-poc
"""

import argparse
import os
import stat
import sys
import zipfile
from datetime import datetime

POC_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

WINDOWS_FILES = [
    "Start-WorkDaddy-Frida.cmd",
    "Start-WorkDaddy-Frida.ps1",
    "Stop-WorkDaddy-Frida.cmd",
    "Stop-WorkDaddy-Frida.ps1",
]

UNIX_FILES = [
    "Start-WorkDaddy-Frida.sh",
    "Start-WorkDaddy-Frida.command",
    "Stop-WorkDaddy-Frida.sh",
    "Stop-WorkDaddy-Frida.command",
]


def add_file(zf, src, arcname, mode_override=None):
    if not os.path.isfile(src):
        raise SystemExit("missing required file: %s" % src)
    st = os.stat(src)
    mode = st.st_mode
    if mode_override is not None:
        mode = mode_override
    info = zipfile.ZipInfo(arcname, date_time=datetime.now().timetuple()[:6])
    info.create_system = 3  # Unix, so permissions survive on macOS/Linux
    info.external_attr = (mode & 0xFFFF) << 16
    info.compress_type = zipfile.ZIP_DEFLATED
    with open(src, "rb") as f:
        data = f.read()
    zf.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=6)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--platform", required=True, choices=["windows", "linux", "macos"])
    ap.add_argument("--arch", default="x64", choices=["x64", "arm64"])
    ap.add_argument("--output-dir", default=os.path.join(POC_DIR, "release-poc"))
    args = ap.parse_args()

    platform_name = args.platform
    exe_rel = os.path.join("generic", "dist", "WorkDaddy-Frida.exe" if platform_name == "windows" else "WorkDaddy-Frida")
    exe_src = os.path.join(POC_DIR, exe_rel)
    if not os.path.isfile(exe_src):
        raise SystemExit("missing built binary: %s (run generic/build-exe first)" % exe_src)
    exe_size = os.path.getsize(exe_src)
    if exe_size < 20 * 1024 * 1024:
        raise SystemExit("built binary looks too small (%d bytes): %s" % (exe_size, exe_src))

    os.makedirs(args.output_dir, exist_ok=True)
    zip_name = "WorkDaddy-Frida-%s-%s.zip" % (platform_name, args.arch)
    zip_path = os.path.join(args.output_dir, zip_name)
    if os.path.exists(zip_path):
        os.remove(zip_path)

    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        # Binary
        add_file(zf, exe_src, exe_rel.replace(os.sep, "/"),
                 mode_override=0o755 if platform_name != "windows" else 0o644)
        # One-click start / stop scripts
        scripts = WINDOWS_FILES if platform_name == "windows" else UNIX_FILES
        for name in scripts:
            src = os.path.join(POC_DIR, name)
            if platform_name == "windows":
                # cmd / ps1 are ASCII/UTF-8 BOM text, no exec bit needed
                add_file(zf, src, name, mode_override=0o644)
            else:
                add_file(zf, src, name, mode_override=0o755)
        # Docs
        add_file(zf, os.path.join(POC_DIR, "generic", "README.md"), "README.md", mode_override=0o644)
        notes = os.path.join(POC_DIR, "INJECT-NOTES.md")
        if os.path.isfile(notes):
            add_file(zf, notes, "INJECT-NOTES.md", mode_override=0o644)

    print("packaged: %s (%d bytes)" % (zip_path, os.path.getsize(zip_path)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
