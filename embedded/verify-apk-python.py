#!/usr/bin/env python3
"""Verify every requirements-embedded.txt pin ships inside a built APK.

Usage: python3 embedded/verify-apk-python.py [path-to-apk]
Exits non-zero and names every missing package or metadata-only package.
Run after every assembleRelease — a partially-synced Chaquopy pip env once
shipped an APK whose fastapi existed only as dist-info, and an edit once
deleted pins from requirements-embedded.txt entirely (2026-10-05).
"""
import io
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
APK = Path(sys.argv[1] if len(sys.argv) > 1 else ROOT / "app/android/app/build/outputs/apk/release/app-release.apk")

def norm(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()

pins: dict[str, str] = {}
req = (ROOT / "app/python-runtime/requirements-embedded.txt").read_text()
for line in req.splitlines():
    line = line.split("#")[0].strip()
    # Pins may carry PEP 508 extras (e.g. pyjwt[crypto]==2.13.0): key on the
    # project name so a syntactically valid pin never escapes this verifier.
    m = re.match(r"^([A-Za-z0-9_.-]+)(?:\[[A-Za-z0-9_.,-]+\])?==([0-9][A-Za-z0-9.*+!-]*)$", line)
    if m:
        pins[norm(m.group(1))] = m.group(2)

z = zipfile.ZipFile(APK)
all_names: list[str] = []
for imy in ["requirements-common.imy", "requirements-arm64-v8a.imy", "app.imy"]:
    try:
        inner = zipfile.ZipFile(io.BytesIO(z.read("assets/chaquopy/" + imy)))
        all_names += inner.namelist()
    except KeyError:
        pass

found: dict[str, str] = {}
for n in all_names:
    m = re.match(r"^([A-Za-z0-9_.-]+)-([0-9][^/]*)\.dist-info/?$", n)
    if m:
        found[norm(m.group(1))] = m.group(2)

missing: list[str] = []
for dist, ver in sorted(pins.items()):
    got = found.get(dist)
    if got is None:
        alias = {"ruamel-yaml": "ruamel"}.get(dist)
        got = found.get(alias) if alias else None
    if got is None:
        missing.append(f"{dist}=={ver} — ABSENT")
    elif got not in (ver, "module-only") and not got.startswith(ver):
        missing.append(f"{dist}=={ver} — FOUND {got}")

# Metadata has lied before: require importable module dirs for the load-bearing set.
module_check = {
    "fastapi": "fastapi/", "uvicorn": "uvicorn/", "openai": "openai/",
    "pydantic": "pydantic/", "pyyaml": "yaml/", "ruamel-yaml": "ruamel/",
    "psutil": "psutil/", "jiter": "jiter/", "starlette": "starlette/",
    "tenacity": "tenacity/", "jinja2": "jinja2/", "httpx": "httpx/",
    "websockets": "websockets/", "anyio": "anyio/",
    "mcp": "mcp/", "pyjwt": "jwt/",
}
for dist, prefix in module_check.items():
    if dist in pins and not any(n.startswith(prefix) for n in all_names):
        missing.append(f"{dist} — module files absent (metadata-only): {prefix}")

# The MCP Browse catalog ships as data files in the hermes-src source set —
# same .imy zips as the modules — so one bundled manifest must be present or
# Connectors → Browse goes back to answering [] (BUG-118). Pick the probe
# entry from the vendored catalog itself (airtable is expected to exist).
catalog_dir = ROOT / "app/hermes-src/optional-mcps"
catalog_entry = "airtable" if (catalog_dir / "airtable/manifest.yaml").is_file() else next(
    (d.name for d in sorted(catalog_dir.iterdir())
     if d.is_dir() and (d / "manifest.yaml").is_file()), None)
if catalog_entry is None:
    missing.append("optional-mcps — no bundled catalog manifest under app/hermes-src/optional-mcps/")
elif not any(n.endswith(f"optional-mcps/{catalog_entry}/manifest.yaml") for n in all_names):
    missing.append(
        f"optional-mcps — bundled catalog manifest absent: optional-mcps/{catalog_entry}/manifest.yaml")

print(f"{len(pins)} pins checked against {APK.name}")
if missing:
    for m in missing:
        print("✗", m)
    sys.exit(1)
print("ALL PYTHON DEPENDENCIES PRESENT (pins + module files)")
