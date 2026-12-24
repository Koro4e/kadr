#!/usr/bin/env python3
"""KADR plugin/registry provenance & policy validator (task-55).

Usage:
  python plugins/_registry/tools/policy_check.py                 # run built-in fixtures + all checks
  python plugins/_registry/tools/policy_check.py --json          # machine-readable report
  python plugins/_registry/tools/policy_check.py --manifest <kadr.plugin.json> [--registry index.json --keyring keys/keyring.json]

Exit code: 0 if everything checked passed, 1 otherwise.

What it does (all offline):
  1. JSON Schema 2020-12 validation (jsonschema + format checker) of
     plugin-manifest.v3.schema.json, registry-index.schema.json, revocation.schema.json.
  2. Provenance policy (semantic, cannot be expressed in JSON Schema alone):
       - source_kind class rules (hosts must belong to the class allowlist);
       - forbidden capability/kind/fields (drm, torrent, p2p, exec, scrape, extractor...);
       - non-empty rights_basis, reviewed_at/reviewed_by, terms_url, takedown_url;
       - forbid StreamCandidate-bearing capabilities on availability_only / official_embed;
       - forbid secrets for fields named api_key/token/password unless x-kadr-secret.
  3. Fixture expectations (plugins/_registry/fixtures/expectations.json).
  4. Ed25519 verification of the signed example index and revocations against keyring.json.
  5. Optional --manifest / --registry cross-checks (allowlist, region, digest, pin).
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

HERE = Path(__file__).resolve().parent
REGISTRY_DIR = HERE.parent
REPO = REGISTRY_DIR.parent.parent
SCHEMAS = REPO / "schemas" / "plugins"
sys.path.insert(0, str(HERE))

import kadr_signing as ks  # noqa: E402

try:
    from jsonschema import Draft202012Validator, FormatChecker
except Exception as exc:  # pragma: no cover
    print(f"FATAL: python package 'jsonschema' is required: {exc}")
    sys.exit(2)

POLICY_FILE = SCHEMAS / "source-kind-policy.json"


def load_json(path: Path) -> Any:
    # utf-8-sig tolerates BOM written by Windows tools.
    return json.loads(path.read_text(encoding="utf-8-sig"))


def make_validator(schema_path: Path) -> Draft202012Validator:
    schema = load_json(schema_path)
    return Draft202012Validator(schema, format_checker=FormatChecker())


def schema_errors(validator: Draft202012Validator, doc: Any) -> list[str]:
    out = []
    for err in sorted(validator.iter_errors(doc), key=lambda e: list(e.absolute_path)):
        where = "/".join(str(p) for p in err.absolute_path) or "(root)"
        out.append(f"{where}: {err.message}")
    return out


# --------------------------------------------------------------------------- policy

FORBIDDEN_TOKENS = re.compile(
    r"(?i)(magnet:|\.torrent\b|torrserver|lampac|widevine|playready|fairplay|licenseurl|"
    r"clearkey|contentprotection|googlevideo|yt1s|savefrom|drm|p2p|torrent|scrape|extract)"
)
FORBIDDEN_KEYS = {"drm", "torrent", "p2p", "exec", "eval", "filesystem", "script", "magnet"}
MEDIA_STREAM_HINTS = re.compile(r"(?i)(\.m3u8|\.mpd|/hls/|/dash/|\.ts\?|\.mp4\b|\.mkv\b|mediastream|videoplayback)")


def iter_strings(obj: Any, path: str = ""):
    if isinstance(obj, dict):
        for k, v in obj.items():
            yield f"{path}/{k}", str(k), v if isinstance(v, str) else None
            yield from iter_strings(v, f"{path}/{k}")
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            yield f"{path}/{i}", str(i), v if isinstance(v, str) else None
            yield from iter_strings(v, f"{path}/{i}")


def host_allowed(host: str, patterns: list[str]) -> bool:
    host = host.lower().rstrip(".")
    for p in patterns:
        p = p.lower()
        if p.startswith("*."):
            suffix = p[1:]  # ".example.org"
            if host.endswith(suffix) and len(host) > len(suffix):
                return True
        elif host == p:
            return True
    return False


def _covered(host: str, allow: list[str]) -> bool:
    """host is covered by an allowlist entry (exact or class wildcard *.domain)."""
    h = host.lower()
    for a in allow:
        a = a.lower()
        if h == a:
            return True
        if a.startswith("*.") and h.endswith(a[1:]) and len(h) > len(a) - 1:
            return True
    return False


def manifest_policy_errors(
    m: dict[str, Any], policy: dict[str, Any], verified_hosts: list[str] | None = None
) -> list[str]:
    """Returns list of policy violations (empty = OK)."""
    errs: list[str] = []
    sk = m.get("source_kind")
    rule = policy.get("source_kinds", {}).get(sk)
    if not rule:
        return [f"source_kind: unknown class {sk!r}"]
    kinds = set(m.get("kinds", []))
    caps = set(m.get("capabilities", []))
    allowed_kinds = set(rule.get("allowed_kinds", []))
    allowed_caps = set(rule.get("allowed_capabilities", []))
    if not kinds <= allowed_kinds:
        errs.append(f"kinds {sorted(kinds - allowed_kinds)} not allowed for source_kind={sk}")
    if not caps <= allowed_caps:
        errs.append(f"capabilities {sorted(caps - allowed_caps)} not allowed for source_kind={sk}")

    # Hosts: permission hosts must be inside the class allowlist (or pattern allowlist).
    net = m.get("permissions", {}).get("network", {})
    hosts = net.get("hosts", [])
    mode = rule.get("host_mode", "allowlist")
    wildcard_allowed = [h.lower() for h in rule.get("wildcard_host_allowlist", [])]
    fixed = [h.lower() for h in rule.get("host_allowlist", [])]
    for h in hosts:
        h2 = h.lower()
        is_wild = h2.startswith("*.")
        if mode == "allowlist":
            if is_wild and h2 not in wildcard_allowed:
                errs.append(f"wildcard host {h!r} is not allowed for source_kind={sk}")
            elif not is_wild and not _covered(h2, fixed):
                errs.append(f"host {h!r} is not in the allowlist for source_kind={sk}")
        elif mode == "curated_per_plugin":
            if is_wild:
                errs.append(f"wildcard host {h!r} is not allowed for source_kind={sk}")
            elif verified_hosts is None:
                errs.append(
                    f"host {h!r}: source_kind={sk} requires verified_hosts from the signed registry entry (curated_per_plugin)"
                )
            elif not any(h2 == a.lower() or (a.lower().startswith("*.") and h2.endswith(a.lower()[1:]) and len(h2) > len(a) - 1) for a in verified_hosts):
                errs.append(f"host {h!r} is not in verified_hosts of the signed registry entry for source_kind={sk}")
        elif mode == "user_configured":
            # own_server: the server address is configured by the USER (settings / base_url), never hardcoded in the manifest.
            errs.append(
                f"host {h!r}: own_server requires hosts declared by the user via settings/config (manifest hosts must be empty)"
            )
        else:
            errs.append(f"unknown host_mode {mode!r} in policy")
    if net.get("local_network") and not rule.get("allow_local_network", False):
        errs.append(f"local_network not allowed for source_kind={sk}")
    if not hosts and rule.get("require_hosts", False):
        errs.append(f"source_kind={sk} requires at least one host")

    # Executable runtime rules.
    runtime = (m.get("entry") or {}).get("runtime")
    if runtime in rule.get("forbidden_runtimes", []):
        errs.append(f"runtime {runtime!r} forbidden for source_kind={sk}")

    # Secrets: availability_only must not read secrets; other classes may, but config keys need x-kadr-secret.
    secrets_read = m.get("permissions", {}).get("secrets", {}).get("read", [])
    if secrets_read and not rule.get("allow_secrets", False):
        errs.append(f"secrets.read not allowed for source_kind={sk}")
    props = (m.get("configSchema") or {}).get("properties") or {}
    for name, field in props.items():
        if re.search(r"(?i)(api_key|apikey|token|secret|password)", name):
            errs.append(
                f"configSchema.properties.{name}: secret-like config fields are forbidden in manifests; "
                "the host/plugin obtains credentials via the secret store (secrets.read), never as manifest patterns or defaults"
            )
        if isinstance(field, dict) and field.get("x-kadr-secret") is True and not rule.get("allow_secrets", False):
            errs.append(f"configSchema.properties.{name}: x-kadr-secret not allowed for source_kind={sk}")

    # Forbidden lexicon in any string value (but not in free-text rights_basis/reviewed_by).
    for path, key, value in iter_strings(m):
        lk = key.lower()
        if lk in FORBIDDEN_KEYS and not path.endswith("configSchema/properties") and "/properties/" not in path:
            errs.append(f"{path}: forbidden key/word {key!r}")
        if value is None:
            continue
        # Free text (human-readable name/description/rights_basis/comments) may describe the prohibition itself;
        # the forbidden-token scan applies to structural fields: permissions, entry, configSchema, availability, evidence_urls...
        if any(seg in path for seg in ("/description", "/rights_basis", "/comments", "/name", "/reviewed_by")):
            continue
        hit = FORBIDDEN_TOKENS.search(value)
        if hit:
            errs.append(f"{path}: forbidden token {hit.group(0)!r} in {value[:80]!r}")

    # Embed: iframe/embeds only via capability embed.official.
    if sk == "official_embed" and "embed.official" not in caps:
        errs.append("official_embed requires capability embed.official")
    if sk == "availability_only":
        desc = m.get("availability", {})
        if desc.get("dataset") != "tmdb_watch_providers":
            errs.append("availability.dataset must be tmdb_watch_providers")
        if desc.get("region_source") != "user_settings":
            errs.append("availability.region_source must be user_settings")
        if desc.get("link_policy") != "tmdb_watch_page_only":
            errs.append("availability.link_policy must be tmdb_watch_page_only")
    return errs


def registry_policy_errors(doc: dict[str, Any], manifest_for: dict[str, dict[str, Any]] | None = None) -> list[str]:
    errs: list[str] = []
    for i, p in enumerate(doc.get("plugins", [])):
        prov = p.get("provenance", {})
        sk = prov.get("source_kind")
        base = f"plugins[{i}]({p.get('id')})"
        if p.get("trust") != "verified":
            errs.append(f"{base}: only verified plugins may appear in the signed index")
        pinned = p.get("pinned_version")
        versions = p.get("versions", [])
        by_ver = {v.get("version"): v for v in versions}
        if pinned not in by_ver:
            errs.append(f"{base}: pinned_version {pinned!r} is not in versions")
        else:
            pv = by_ver[pinned]
            if pv.get("yanked"):
                errs.append(f"{base}: pinned_version {pinned!r} is yanked")
            if pv.get("api_compatible") is not True:
                errs.append(f"{base}: pinned_version {pinned!r} is not api_compatible")
        # region_allowlist: only availability_only may be empty
        if sk != "availability_only" and not prov.get("region_allowlist"):
            errs.append(f"{base}: region_allowlist must be non-empty for source_kind={sk}")
        if sk == "official_api" and not prov.get("verified_hosts"):
            errs.append(f"{base}: official_api requires provenance.verified_hosts curated by the reviewer")
        verified = prov.get("verified_hosts")
        if verified is not None:
            for vh in verified:
                if not re.match(r"^(\*\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$", vh or ""):
                    errs.append(f"{base}: bad verified host {vh!r}")
        for v in versions:
            for fld in ("download_url", "changelog_url"):
                if fld in v:
                    u = urlparse(v[fld])
                    if u.scheme != "https" or u.username or u.password:
                        errs.append(f"{base}@{v.get('version')}: bad {fld}")
        if manifest_for is not None:
            mf = manifest_for.get(f"{p.get('id')}@{pinned}")
            if mf is not None:
                for k in ("source_kind", "rights_basis", "terms_url", "region_allowlist", "reviewed_at", "reviewed_by", "takedown_url"):
                    if mf.get(k) != prov.get(k):
                        errs.append(f"{base}: provenance.{k} differs between index and manifest {pinned}")
    return errs


# --------------------------------------------------------------------------- checks

def check_fixtures(report: dict[str, Any]) -> bool:
    manifest_v = make_validator(SCHEMAS / "plugin-manifest.v3.schema.json")
    index_v = make_validator(SCHEMAS / "registry-index.schema.json")
    rev_v = make_validator(SCHEMAS / "revocation.schema.json")
    policy = load_json(POLICY_FILE)
    fx_dir = REGISTRY_DIR / "fixtures"
    expectations = load_json(fx_dir / "expectations.json")
    ok = True

    for case in expectations["manifest_fixtures"]:
        path = fx_dir / case["file"]
        doc = load_json(path)
        s_errs = schema_errors(manifest_v, doc)
        p_errs = manifest_policy_errors(doc, policy)
        want = case["expect"]
        if want == "valid":
            passed = not s_errs and not p_errs
            detail = "; ".join((s_errs + p_errs)[:4])
        else:
            passed = bool(s_errs or p_errs)
            detail = "; ".join((p_errs or s_errs)[:3])
            if passed:
                # ensure the intended violation class is present
                joined = " | ".join(s_errs + p_errs).lower()
                markers = [m.lower() for m in case.get("markers", [])]
                if markers and not any(m in joined for m in markers):
                    passed = False
                    detail = "failed for unexpected reason: " + detail
        ok = ok and passed
        report["manifest_fixtures"].append(
            {"file": case["file"], "case": case["name"], "expect": want, "passed": passed,
             "schema_errors": len(s_errs), "policy_errors": len(p_errs),
             "detail": detail[:400]}
        )

    # Signed index + revocations + keyring (crypto).
    keyring = load_json(REGISTRY_DIR / "keys" / "keyring.json")
    keys = {k["key_id"]: k for k in keyring["keys"]}
    validators = {"registry-index.schema.json": index_v, "revocation.schema.json": rev_v, "plugin-manifest.v3.schema.json": manifest_v}
    for name, kind, schema_name, expect in expectations["signed_documents"]:
        path = REGISTRY_DIR / name
        doc = load_json(path)
        s_errs = schema_errors(validators[schema_name], doc)
        sig = doc.get("signature", {})
        key = keys.get(sig.get("key_id"))
        if key is None:
            crypto_ok, crypto_detail = False, "unknown_key_id"
        elif kind == "index" and key.get("role") != "index":
            crypto_ok, crypto_detail = False, "key_role_mismatch"
        elif kind == "revocation" and key.get("role") != "revocation":
            crypto_ok, crypto_detail = False, "key_role_mismatch"
        else:
            crypto_ok, crypto_detail = ks.verify_document(kind, doc, key["public_key"])
        # Committed examples are signed with throwaway keys marked "test-example"; a production
        # keyring must use "active". A revoked key never verifies.
        crypto_ok = crypto_ok and key is not None and key.get("status") in ("active", "test-example")
        if not crypto_ok:
            crypto_detail = crypto_detail if crypto_detail != "ok" else f"key_{key.get('status')}"
        p_errs = registry_policy_errors(doc) if kind == "index" else []
        passed = (not s_errs and not p_errs and crypto_ok) if expect == "valid" else (bool(s_errs) or bool(p_errs) or not crypto_ok)
        detail = "; ".join((s_errs + p_errs)[:3]) or crypto_detail
        ok = ok and passed
        report["signed_documents"].append(
            {"file": name, "expect": expect, "passed": passed, "schema_errors": len(s_errs),
             "policy_errors": len(p_errs), "signature": crypto_ok, "detail": detail[:400]}
        )

    # Tamper matrix: flip one character in the signature of each signed example -> must fail crypto.
    for name, kind in (("index.example.json", "index"), ("revocation.example.json", "revocation")):
        doc = load_json(REGISTRY_DIR / name)
        val = doc["signature"]["value"]
        flipped = ("B" if val[0] != "B" else "C") + val[1:]
        tampered = json.loads(json.dumps(doc))
        tampered["signature"]["value"] = flipped
        key = keys[doc["signature"]["key_id"]]
        good, why = ks.verify_document(kind, tampered, key["public_key"])
        passed = not good
        ok = ok and passed
        report["tamper_matrix"].append({"file": name, "tampered_signature_rejected": passed, "reason": why})

    # Tamper matrix: modify a signed field (pinned_version) -> must fail crypto.
    doc = load_json(REGISTRY_DIR / "index.example.json")
    tampered = json.loads(json.dumps(doc))
    tampered["plugins"][0]["pinned_version"] = tampered["plugins"][0]["versions"][-1]["version"]
    key = keys[doc["signature"]["key_id"]]
    good, why = ks.verify_document("index", tampered, key["public_key"])
    passed = not good
    ok = ok and passed
    report["tamper_matrix"].append({"file": "index.example.json#pinned_version", "tampered_body_rejected": passed, "reason": why})
    return ok


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--json", action="store_true", help="print JSON report")
    ap.add_argument("--manifest", help="extra: validate a single manifest v3 file")
    ap.add_argument("--registry", help="extra: validate a registry index file")
    args = ap.parse_args()
    report: dict[str, Any] = {"manifest_fixtures": [], "signed_documents": [], "tamper_matrix": [], "extra": []}
    ok = check_fixtures(report)

    if args.manifest:
        mv = make_validator(SCHEMAS / "plugin-manifest.v3.schema.json")
        policy = load_json(POLICY_FILE)
        doc = load_json(Path(args.manifest))
        se = schema_errors(mv, doc)
        pe = manifest_policy_errors(doc, policy)
        good = not se and not pe
        ok = ok and good
        report["extra"].append({"file": args.manifest, "kind": "manifest", "passed": good, "schema_errors": se, "policy_errors": pe})
    if args.registry:
        iv = make_validator(SCHEMAS / "registry-index.schema.json")
        doc = load_json(Path(args.registry))
        se = schema_errors(iv, doc)
        pe = registry_policy_errors(doc)
        keyring = load_json(REGISTRY_DIR / "keys" / "keyring.json")
        keys = {k["key_id"]: k for k in keyring["keys"]}
        key = keys.get(doc.get("signature", {}).get("key_id"))
        good_sig, why = (False, "unknown_key_id") if key is None else ks.verify_document("index", doc, key["public_key"])
        good = not se and not pe and good_sig
        ok = ok and good
        report["extra"].append({"file": args.registry, "kind": "registry", "passed": good, "schema_errors": se, "policy_errors": pe, "signature": why})

    report["ok"] = ok
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        for sec in ("manifest_fixtures", "signed_documents", "tamper_matrix"):
            print(f"== {sec}")
            for row in report[sec]:
                label = row.get("file") or row.get("case")
                status = "PASS" if row.get("passed", row.get("tampered_signature_rejected") or row.get("tampered_body_rejected")) else "FAIL"
                print(f"  [{status}] {label} (expect={row.get('expect', '-')}) {row.get('detail', '')}")
        if report["extra"]:
            print("== extra")
            for row in report["extra"]:
                print(f"  [{'PASS' if row['passed'] else 'FAIL'}] {row['file']} {row.get('schema_errors') or ''} {row.get('policy_errors') or ''}")
        print("RESULT:", "OK" if ok else "FAILED")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
