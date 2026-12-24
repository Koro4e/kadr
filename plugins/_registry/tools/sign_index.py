#!/usr/bin/env python3
"""Sign a KADR registry index / revocation document with an Ed25519 key (task-55).

Usage:
  python plugins/_registry/tools/sign_index.py --kind index      --input unsigned-index.json --output index.example.json --key-id kadr-registry-2026
  python plugins/_registry/tools/sign_index.py --kind revocation --input unsigned-rev.json   --output revocation.example.json --key-id kadr-registry-revocation-2026

Key source: env KADR_SIGNING_KEY_B64 (raw 32-byte Ed25519 seed, base64) or --key-file <json {private_key}>.
The committed examples were produced with THROWAWAY test keys that are deliberately
not distributed (the public halves are in ../keys/keyring.json with status "test-example").
For production, generate the key offline, store it in the release secret store, never in git.

IMPORTANT: sign only canonical bytes via kadr_signing.signing_payload(); re-check with verify_index.py.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import kadr_signing as ks  # noqa: E402


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--kind", choices=["index", "revocation"], required=True)
    ap.add_argument("--input", required=True, help="unsigned JSON (no signature member, or it will be replaced)")
    ap.add_argument("--output", required=True)
    ap.add_argument("--key-id", required=True)
    ap.add_argument("--key-file", help="JSON file {private_key: base64}; prefer env KADR_SIGNING_KEY_B64")
    args = ap.parse_args()

    if args.key_file:
        key_b64 = json.loads(Path(args.key_file).read_text(encoding="utf-8"))["private_key"]
    else:
        key_b64 = os.environ.get("KADR_SIGNING_KEY_B64", "")
    if not key_b64:
        print("ERROR: no signing key (set KADR_SIGNING_KEY_B64 or --key-file)")
        return 2
    raw = base64.b64decode(key_b64)
    if len(raw) != 32:
        print("ERROR: Ed25519 private key must be 32 raw bytes, base64-encoded")
        return 2

    doc = json.loads(Path(args.input).read_text(encoding="utf-8"))
    doc.pop("signature", None)
    signed = ks.sign_document(args.kind, doc, key_b64, args.key_id)
    out = Path(args.output)
    out.write_text(json.dumps(signed, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"signed {args.kind} -> {out} (key_id={args.key_id})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
