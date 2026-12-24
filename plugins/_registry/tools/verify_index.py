#!/usr/bin/env python3
"""Verify a signed KADR registry index (or revocation document) — reference verifier (task-55).

Usage:
  python plugins/_registry/tools/verify_index.py --index plugins/_registry/index.example.json
  python plugins/_registry/tools/verify_index.py --revocation plugins/_registry/revocation.example.json
  python plugins/_registry/tools/verify_index.py --index <file> --keyring <keyring.json> --now 2026-12-22T16:00:00Z [--allow-test-keys] [--installed <state.json>]

Checks performed (fail-closed; any error -> exit code 1):
  1. JSON Schema 2020-12 structural validation.
  2. Ed25519 signature over the canonical unsigned body with domain tag (keys/keyring.json).
  3. key_id must exist in the keyring with role matching the document kind and status "active"
     (test keys with status "test-example" only when --allow-test-keys is passed: the committed
     examples use throwaway example keys).
  4. Time window: generated_at <= now <= valid_until (+-300 s clock skew); index validity <= 31 days.
  5. sequence / pin sanity: pinned_version present, not yanked, api_compatible, downloadUrl https.
  6. If a revocation document and an installed-state JSON are given: apply the revocation semantics
     (block_new / quarantine / disable_and_remove / warn) to installed plugins and to keys.

Exit codes: 0 = valid, 1 = verification failed, 2 = usage/IO error.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import sys
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
REGISTRY_DIR = HERE.parent
REPO = REGISTRY_DIR.parent.parent
SCHEMAS = REPO / "schemas" / "plugins"
sys.path.insert(0, str(HERE))
import kadr_signing as ks  # noqa: E402

from jsonschema import Draft202012Validator, FormatChecker  # noqa: E402

MAX_INDEX_LIFETIME_DAYS = 31
CLOCK_SKEW_SEC = ks.CLOCK_SKEW_SEC


def parse_instant(text: str) -> dt.datetime:
    t = text.strip()
    if t.endswith("Z"):
        t = t[:-1] + "+00:00"
    d = dt.datetime.fromisoformat(t)
    if d.tzinfo is None:
        d = d.replace(tzinfo=dt.timezone.utc)
    return d.astimezone(dt.timezone.utc)


def load_validator(schema_name: str) -> Draft202012Validator:
    schema = json.loads((SCHEMAS / schema_name).read_text(encoding="utf-8-sig"))
    return Draft202012Validator(schema, format_checker=FormatChecker())


def verify_signed(kind: str, doc: Any, keyring: dict[str, Any], now: dt.datetime, allow_test_keys: bool) -> list[str]:
    """Returns list of problems; empty list = fully valid."""
    problems: list[str] = []
    schema_name = "registry-index.schema.json" if kind == "index" else "revocation.schema.json"
    validator = load_validator(schema_name)
    for err in sorted(validator.iter_errors(doc), key=lambda e: list(e.absolute_path)):
        where = "/".join(str(p) for p in err.absolute_path) or "(root)"
        problems.append(f"schema: {where}: {err.message}")
    if not isinstance(doc, dict):
        return problems
    sig = doc.get("signature") if isinstance(doc.get("signature"), dict) else {}
    key_id = sig.get("key_id")
    keys = {k.get("key_id"): k for k in keyring.get("keys", []) if isinstance(k, dict)}
    key = keys.get(key_id)
    if key is None:
        problems.append(f"key: unknown key_id {key_id!r}")
    else:
        if key.get("role") != kind:
            problems.append(f"key: {key_id} has role {key.get('role')!r}, document requires {kind!r}")
        status = key.get("status")
        if status == "test-example":
            if not allow_test_keys:
                problems.append(f"key: {key_id} is a test-example key; real trust needs an 'active' production key (use --allow-test-keys only for examples)")
        elif status != "active":
            problems.append(f"key: {key_id} status is {status!r} (not active)")
        ok, why = ks.verify_document(kind, doc, key.get("public_key", ""))
        if not ok:
            problems.append(f"signature: {why}")
    # Time window (only if timestamps parse).
    try:
        gen = parse_instant(doc["generated_at"])
        until = parse_instant(doc["valid_until"])
        if now + dt.timedelta(seconds=CLOCK_SKEW_SEC) < gen:
            problems.append("time: generated_at is in the future (beyond clock skew)")
        if now - dt.timedelta(seconds=CLOCK_SKEW_SEC) > until:
            problems.append("time: document expired (valid_until passed)")
        if until <= gen:
            problems.append("time: valid_until must be after generated_at")
        if kind == "index" and (until - gen) > dt.timedelta(days=MAX_INDEX_LIFETIME_DAYS):
            problems.append(f"time: index validity exceeds {MAX_INDEX_LIFETIME_DAYS} days")
    except Exception as exc:  # noqa: BLE001
        problems.append(f"time: cannot parse timestamps: {exc}")
    if kind == "index" and isinstance(doc.get("plugins"), list):
        for i, p in enumerate(doc["plugins"]):
            if not isinstance(p, dict):
                continue
            versions = p.get("versions") or []
            by_ver = {v.get("version"): v for v in versions if isinstance(v, dict)}
            pin = p.get("pinned_version")
            if pin not in by_ver:
                problems.append(f"plugins[{i}]: pinned_version {pin!r} not found in versions")
                continue
            pv = by_ver[pin]
            if pv.get("yanked"):
                problems.append(f"plugins[{i}]: pinned_version {pin} is yanked")
            if pv.get("api_compatible") is not True:
                problems.append(f"plugins[{i}]: pinned_version {pin} is not api_compatible")
            if not str(pv.get("download_url", "")).startswith("https://"):
                problems.append(f"plugins[{i}]: downloadUrl must be https")
            if not str(pv.get("sha256", "")) or len(pv.get("sha256", "")) != 64:
                problems.append(f"plugins[{i}]: bad sha256")
        if "revocations" in doc:
            rv = doc["revocations"]
            if not str(rv.get("url", "")).startswith("https://") or len(rv.get("sha256", "")) != 64:
                problems.append("revocations: url must be https and sha256 64 hex")
    return problems


def apply_revocations(
    index: dict[str, Any],
    rev: dict[str, Any],
    installed: list[dict[str, Any]],
    keyring: dict[str, Any],
    now: dt.datetime,
) -> list[dict[str, Any]]:
    """Reference semantics (ADR §5): returns actions per installed plugin."""
    results: list[dict[str, Any]] = []
    entries = rev.get("entries", [])
    revoked_keys = {e.get("key_id") for e in entries if e.get("scope") == "key" and e.get("key_id")}
    index_key = index.get("signature", {}).get("key_id")
    index_key_revoked = index_key in revoked_keys or keyring.get("revoked_key_ids") and index_key in keyring["revoked_key_ids"]
    for inst in installed:
        pid = inst.get("id")
        ver = inst.get("version")
        actions: list[tuple[str, str]] = []
        for e in entries:
            scope = e.get("scope")
            if scope in ("plugin", "version") and e.get("plugin_id") == pid:
                if scope == "plugin" or e.get("version") == ver:
                    actions.append((e.get("action", "quarantine"), f"{scope}:{e.get('reason_code')}"))
            elif scope == "package" and inst.get("sha256") and e.get("sha256") == inst.get("sha256"):
                actions.append((e.get("action", "quarantine"), f"package:{e.get('reason_code')}"))
        if index_key_revoked:
            actions.append(("quarantine", "compromised_key: registry signing key revoked -> trust status suspended until re-verified with new key"))
        sev = {"disable_and_remove": 4, "quarantine": 3, "block_new": 2, "warn": 1}
        if actions:
            actions.sort(key=lambda a: sev.get(a[0], 0), reverse=True)
            state = actions[0][0]
            reasons = sorted(set(a[1] for a in actions))
        elif any((v.get("version") == ver and v.get("yanked")) for p in index.get("plugins", []) if p.get("id") == pid for v in p.get("versions", [])):
            state, reasons = "warn", ["yanked version: no new installs/auto-updates; stays installed until revoked"]
        else:
            state, reasons = "ok", []
        results.append({"id": pid, "version": ver, "action": state, "reasons": reasons})
    return results


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--index")
    ap.add_argument("--revocation")
    ap.add_argument("--keyring", default=str(REGISTRY_DIR / "keys" / "keyring.json"))
    ap.add_argument("--now", help="ISO-8601 instant to evaluate time window (default: current UTC)")
    ap.add_argument("--allow-test-keys", action="store_true", help="accept keyring entries with status test-example (examples only)")
    ap.add_argument("--installed", help="JSON file with installed plugins [{id,version,sha256}] to simulate revocation semantics")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()
    if not args.index and not args.revocation:
        ap.error("pass --index and/or --revocation")

    now = parse_instant(args.now) if args.now else dt.datetime.now(dt.timezone.utc)
    keyring = json.loads(Path(args.keyring).read_text(encoding="utf-8"))
    report: dict[str, Any] = {"now": now.isoformat().replace("+00:00", "Z"), "documents": {}, "ok": True}
    index_doc = None
    rev_doc = None
    if args.index:
        try:
            index_doc = json.loads(Path(args.index).read_text(encoding="utf-8-sig"))
        except Exception as exc:  # noqa: BLE001
            print(f"ERROR reading index: {exc}")
            return 2
        probs = verify_signed("index", index_doc, keyring, now, args.allow_test_keys)
        report["documents"]["index"] = {"file": args.index, "valid": not probs, "problems": probs}
        report["ok"] = report["ok"] and not probs
    if args.revocation:
        try:
            rev_doc = json.loads(Path(args.revocation).read_text(encoding="utf-8-sig"))
        except Exception as exc:  # noqa: BLE001
            print(f"ERROR reading revocation: {exc}")
            return 2
        probs = verify_signed("revocation", rev_doc, keyring, now, args.allow_test_keys)
        report["documents"]["revocation"] = {"file": args.revocation, "valid": not probs, "problems": probs}
        report["ok"] = report["ok"] and not probs
    if "revocation" in report["documents"] and rev_doc is not None:
        report["revocation_summary"] = summarize_revocations(rev_doc, keyring)
    if args.installed and rev_doc is not None and index_doc is not None:
        installed = json.loads(Path(args.installed).read_text(encoding="utf-8"))
        report["installed_actions"] = apply_revocations(index_doc, rev_doc, installed, keyring, now)

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        for kind, info in report["documents"].items():
            status = "VALID" if info["valid"] else "INVALID"
            print(f"{kind}: {status} — {info['file']}")
            for p in info["problems"]:
                print(f"  - {p}")
        if "revocation_summary" in report:
            rs = report["revocation_summary"]
            print(f"revocation entries: {rs['entries']} (block_new={rs['block_new']}, quarantine={rs['quarantine']}, disable_and_remove={rs['disable_and_remove']}, warn={rs['warn']})")
        for row in report.get("installed_actions", []):
            print(f"  installed {row['id']}@{row['version']} -> {row['action']} {row['reasons']}")
        print("RESULT:", "OK" if report["ok"] else "FAILED")
    return 0 if report["ok"] else 1


def summarize_revocations(rev: dict[str, Any], keyring: dict[str, Any]) -> dict[str, int]:
    counts = {"entries": len(rev.get("entries", [])), "block_new": 0, "quarantine": 0, "disable_and_remove": 0, "warn": 0}
    for e in rev.get("entries", []):
        act = e.get("action")
        if act in counts:
            counts[act] += 1
    return counts


if __name__ == "__main__":
    sys.exit(main())
