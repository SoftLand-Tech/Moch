#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ASSETS_DIR="$ROOT/app/android/app/src/main/assets"
OUT="$ASSETS_DIR/moch-hermes-runtime.tgz"
rm -f "$ASSETS_DIR/moch-hermes-runtime.tar.gz"
STAGING="$(mktemp -d)"
trap 'rm -rf "$STAGING"' EXIT

mkdir -p "$ASSETS_DIR" "$STAGING/moch" "$STAGING/hermes-src"

cp "$ROOT/app/python-runtime/requirements-guest.txt" "$STAGING/requirements-guest.txt"
rsync -a \
  --exclude='__pycache__' \
  --exclude='*.pyc' \
  --exclude='*.pyo' \
  "$ROOT/app/python-runtime/moch/" "$STAGING/moch/"

rsync -a \
  --exclude='__pycache__' \
  --exclude='*.pyc' \
  --exclude='*.pyo' \
  --exclude='tests' \
  "$ROOT/app/hermes-src/" "$STAGING/hermes-src/"

tar -C "$STAGING" -czf "$OUT" requirements-guest.txt moch hermes-src
ls -lh "$OUT"
