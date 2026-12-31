#!/usr/bin/env python3
"""Package WorkDaddy-Frida (single-file launcher + bundled WorkDaddy v5.2.0.21).

The zip is self-contained: unpacking it gives one-click Start/Stop scripts,
generic/dist/WorkDaddy-Frida[.exe], and workdaddy-cn-5.2.0.21/ next to them so
Start-WorkDaddy-Frida finds the original runtime automatically.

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
REPO_DIR = os.path.dirname(POC_DIR)
REPO_SCRIPTS = os.path.join(REPO_DIR, "scripts")
WD_DIR_NAME = "workdaddy-cn-5.2.0.21"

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


def add_symlink(zf, link_target, arcname):
    info = zipfile.ZipInfo(arcname, date_time=datetime.now().timetuple()[:6])
    info.create_system = 3
    info.external_attr = ((stat.S_IFLNK | 0o777) & 0xFFFF) << 16
    info.compress_type = zipfile.ZIP_DEFLATED
    zf.writestr(info, link_target, compress_type=zipfile.ZIP_DEFLATED)


def require_file(base, rel, label):
    path = os.path.join(base, *rel.split("/"))
    if not os.path.isfile(path):
        raise SystemExit("bundled WorkDaddy runtime is incomplete (%s): missing %s" % (label, path))
    return path


def validate_workdaddy(workdaddy_dir, platform_name):
    if not os.path.isdir(workdaddy_dir):
        raise SystemExit(
            "missing WorkDaddy v5.2.0.21 runtime directory: %s\n"
            "CI should download/extract the original package into %s before packaging."
            % (workdaddy_dir, os.path.join(POC_DIR, WD_DIR_NAME))
        )
    if platform_name == "macos":
        app = "WorkDaddy.app/Contents/Resources"
        require_file(workdaddy_dir, app + "/scripts/daemon.js", platform_name)
        require_file(workdaddy_dir, app + "/scripts/inject.js", platform_name)
        require_file(workdaddy_dir, app + "/scripts/profiles.js", platform_name)
        require_file(workdaddy_dir, app + "/scripts/runtime/node-arm64/node", platform_name)
        require_file(workdaddy_dir, app + "/scripts/runtime/node-x64/node", platform_name)
    elif platform_name == "windows":
        require_file(workdaddy_dir, "WorkDaddyLauncher.exe", platform_name)
        require_file(workdaddy_dir, "scripts/daemon.js", platform_name)
        require_file(workdaddy_dir, "scripts/inject.js", platform_name)
        require_file(workdaddy_dir, "scripts/profiles.js", platform_name)
        require_file(workdaddy_dir, "scripts/runtime/node/node.exe", platform_name)
    else:
        require_file(workdaddy_dir, "scripts/daemon.js", platform_name)
        require_file(workdaddy_dir, "scripts/inject.js", platform_name)
        require_file(workdaddy_dir, "scripts/profiles.js", platform_name)
        require_file(workdaddy_dir, "scripts/runtime/node/node", platform_name)


def add_workdaddy_tree(zf, workdaddy_dir, arc_prefix):
    file_count = 0
    overlaid = []
    for root, dirs, files in os.walk(workdaddy_dir):
        dirs[:] = sorted(d for d in dirs if d not in (".git", "WorkDaddyFridaRuntime"))
        for name in sorted(files):
            full = os.path.join(root, name)
            rel = os.path.relpath(full, workdaddy_dir).replace(os.sep, "/")
            arcname = arc_prefix + "/" + rel
            st = os.lstat(full)
            if os.path.islink(full):
                add_symlink(zf, os.readlink(full), arcname)
                file_count += 1
                continue

            source = full
            parts = rel.split("/")
            # Overlay the fork's latest top-level scripts/*.js (e.g. the session
            # open fix for WorkBuddy 5.14.2) onto the upstream v5.2.0.21 package.
            if len(parts) >= 2 and parts[-2] == "scripts" and name.endswith(".js"):
                repo_src = os.path.join(REPO_SCRIPTS, name)
                if os.path.isfile(repo_src):
                    try:
                        with open(full, "rb") as a, open(repo_src, "rb") as b:
                            same = a.read() == b.read()
                    except OSError:
                        same = False
                    if not same:
                        overlaid.append(rel)
                    source = repo_src

            add_file(zf, source, arcname, mode_override=st.st_mode)
            file_count += 1
    return file_count, overlaid


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--platform", required=True, choices=["windows", "linux", "macos"])
    ap.add_argument("--arch", default="x64", choices=["x64", "arm64"])
    ap.add_argument("--output-dir", default=os.path.join(POC_DIR, "release-poc"))
    ap.add_argument("--workdaddy-dir", default=os.path.join(POC_DIR, WD_DIR_NAME))
    args = ap.parse_args()

    platform_name = args.platform
    exe_rel = os.path.join("generic", "dist", "WorkDaddy-Frida.exe" if platform_name == "windows" else "WorkDaddy-Frida")
    exe_src = os.path.join(POC_DIR, exe_rel)
    if not os.path.isfile(exe_src):
        raise SystemExit("missing built binary: %s (run generic/build-exe first)" % exe_src)
    exe_size = os.path.getsize(exe_src)
    if exe_size < 20 * 1024 * 1024:
        raise SystemExit("built binary looks too small (%d bytes): %s" % (exe_size, exe_src))

    workdaddy_dir = os.path.abspath(args.workdaddy_dir)
    validate_workdaddy(workdaddy_dir, platform_name)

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
        # Bundled original WorkDaddy v5.2.0.21 runtime at the location expected
        # by Start-WorkDaddy-Frida scripts (<pocDir>/workdaddy-cn-5.2.0.21)
        wd_files, overlaid = add_workdaddy_tree(zf, workdaddy_dir, WD_DIR_NAME)
        # Docs
        add_file(zf, os.path.join(POC_DIR, "generic", "README.md"), "README.md", mode_override=0o644)
        notes = os.path.join(POC_DIR, "INJECT-NOTES.md")
        if os.path.isfile(notes):
            add_file(zf, notes, "INJECT-NOTES.md", mode_override=0o644)

    print("packaged: %s (%d bytes)" % (zip_path, os.path.getsize(zip_path)))
    print("bundled WorkDaddy runtime: %d files%s" % (
        wd_files,
        (" (overlaid fork scripts: %s)" % ", ".join(overlaid)) if overlaid else "",
    ))
    return 0


if __name__ == "__main__":
    sys.exit(main())
