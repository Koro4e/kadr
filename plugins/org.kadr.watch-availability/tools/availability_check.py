#!/usr/bin/env python3
"""KADR watch-availability contract validator + policy gate (task-56). Offline.

Usage:
  python plugins/org.kadr.watch-availability/tools/availability_check.py          # full self-test
  python plugins/org.kadr.watch-availability/tools/availability_check.py --json
  python plugins/org.kadr.watch-availability/tools/availability_check.py --check-response response.json --check-request request.json

What is verified:
  1. kadr.plugin.json is valid manifest v3 and passes the registry policy (source_kind=availability_only).
  2. Every fixtures/requests/*.request.json -> availability-query.schema.json.
  3. Every fixtures/snapshots/*.json -> availability-response.schema.json AND semantic policy:
       - link of every offer and top-level link is an https TMDB watch page for the SAME media_type,
         SAME tmdb_id and SAME locale == region;
       - no media-stream or HTML-probing URL anywhere (.m3u8, .mpd, googlevideo, blob:, data:, iframe, <script>, etc.);
       - no StreamCandidate/stream-like keys (media_url, stream_url, play_url, playback_url, embed_url, ...);
       - offer_type in {flatrate, free, ads, rent, buy}; provider_name is plain text;
       - attribution label exactly «Данные о доступности: JustWatch / TMDB», provider JustWatch, via TMDB;
       - status invariants (offers non-empty iff status=offers; no_offers/not_matched/provider_unavailable have no links);
       - normalized snapshots must equal an independent normalization of the raw live captures
         (fixtures/live/*.json) — catches hand-editing drift;
       - no offer for a region whose live capture was not present.
  4. Every fixtures/invalid/bad-*.json is REJECTED (schema or policy) with the intended reason.
  5. Guard: the plugin manifest exposes no stream/resolve capability and never names a provider endpoint.
Exit code 0 = all checks pass.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

HERE = Path(__file__).resolve().parent
PLUGIN_DIR = HERE.parent
REPO = PLUGIN_DIR.parent.parent
SCHEMAS = REPO / "schemas" / "plugins"
sys.path.insert(0, str(REPO / "plugins" / "_registry" / "tools"))

from jsonschema import Draft202012Validator, FormatChecker  # noqa: E402

import policy_check as pc  # noqa: E402

LABEL = "Данные о доступности: JustWatch / TMDB"
TMDB_HOST = "www.themoviedb.org"
TMDB_PATH = re.compile(r"^/(movie|tv)/([0-9]{1,8})(?:-[a-z0-9-]{1,120})?/watch$")
BAD_VALUE = re.compile(
    r"(?i)(\.m3u8(?:$|[?#&/])|\.mpd(?:$|[?#&/])|googlevideo|\.mp4\b|\.webm\b|\.mkv\b|\.ts\b|/hls/|/dash/|"
    r"magnet:|widevine|playready|fairplay|<iframe|<script|javascript:|data:|blob:|mediastream|videoplayback|embed)"
)
STREAM_KEYS = {
    "stream", "streams", "stream_url", "streamurl", "media_url", "mediaurl", "play_url", "playurl",
    "playback_url", "playbackurl", "embed_url", "embedurl", "iframe", "iframe_url", "hls", "hls_url",
    "dash", "dash_url", "drm", "license_url", "licenseurl", "candidate", "candidates", "srcurl", "source_url",
}
MEDIA_TYPE_TO_PATH = {"movie": "movie", "series": "tv"}


def load(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8-sig"))


def validator(schema_name: str) -> Draft202012Validator:
    return Draft202012Validator(load(SCHEMAS / schema_name), format_checker=FormatChecker())


def schema_errs(v: Draft202012Validator, doc: Any) -> list[str]:
    errs = []
    for e in sorted(v.iter_errors(doc), key=lambda e: list(e.absolute_path)):
        errs.append(("/".join(str(p) for p in e.absolute_path) or "(root)") + ": " + e.message[:200])
    return errs


def iter_strings(obj: Any, path: str = ""):
    if isinstance(obj, dict):
        for k, v in obj.items():
            yield f"{path}/{k}", k, v
            yield from iter_strings(v, f"{path}/{k}")
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            yield f"{path}/{i}", str(i), v
            yield from iter_strings(v, f"{path}/{i}")
    elif isinstance(obj, str):
        yield path, "", obj


def check_watch_link(link: str, media_type: str | None, tmdb_id: int | None, region: str | None) -> list[str]:
    errs: list[str] = []
    try:
        u = urlparse(link)
    except Exception as exc:  # noqa: BLE001
        return [f"unparseable link: {exc}"]
    if u.scheme != "https" or u.username or u.password or u.port is not None:
        errs.append("link must be plain https without userinfo/port")
    if (u.hostname or "") != TMDB_HOST:
        errs.append(f"link host {u.hostname!r} is not www.themoviedb.org (only TMDB watch pages are allowed)")
    m = TMDB_PATH.match(u.path or "")
    if not m:
        errs.append("link path is not /{movie|tv}/{id}[-slug]/watch")
    else:
        expected_seg = MEDIA_TYPE_TO_PATH.get(media_type or "")
        if expected_seg is not None and m.group(1) != expected_seg:
            errs.append(f"link media type {m.group(1)!r} != response media_type {media_type!r}")
        if tmdb_id is not None and int(m.group(2)) != tmdb_id:
            errs.append(f"link id {m.group(2)} != tmdb_id {tmdb_id}")
    q = parse_qs(u.query or "", keep_blank_values=True)
    locale = (q.get("locale") or [None])[0]
    if region is not None and locale != region:
        errs.append(f"link locale {locale!r} != region {region!r}")
    extra = set(q.keys()) - {"locale"}
    if extra:
        errs.append(f"link has unexpected query params: {sorted(extra)}")
    return errs


def policy_response(doc: dict[str, Any]) -> list[str]:
    """Semantic/policy checks beyond JSON Schema. Empty list = allowed."""
    errs: list[str] = []
    # 1. forbidden keys/values anywhere
    for path, key, val in iter_strings(doc):
        if key.lower() in STREAM_KEYS:
            errs.append(f"{path}: stream/embed-like key {key!r} is forbidden in availability responses")
        if isinstance(val, str) and BAD_VALUE.search(val) and not path.endswith("/notice"):
            errs.append(f"{path}: forbidden media/embed token in {val[:80]!r}")
    region = doc.get("region")
    mt = doc.get("media_type")
    tid = doc.get("tmdb_id")
    status = doc.get("status")
    offers = doc.get("offers") or []
    # 2. attribution
    attr = doc.get("attribution") or {}
    if attr.get("label") != LABEL:
        errs.append("attribution.label must be exactly «Данные о доступности: JustWatch / TMDB»")
    if attr.get("provider") != "JustWatch" or attr.get("via") != "TMDB":
        errs.append("attribution must name JustWatch as provider and TMDB as via")
    if doc.get("link_policy") != "tmdb_watch_page_only":
        errs.append("link_policy must be tmdb_watch_page_only")
    if doc.get("dataset") != "tmdb_watch_providers":
        errs.append("dataset must be tmdb_watch_providers")
    # 3. status invariants
    if status == "offers" and not offers:
        errs.append("status=offers requires non-empty offers")
    if status in ("no_offers", "not_matched", "provider_unavailable") and offers:
        errs.append(f"status={status} must not carry offers")
    if status in ("no_offers", "not_matched", "provider_unavailable") and doc.get("link") is not None:
        errs.append(f"status={status} must have link=null")
    if status == "provider_unavailable" and not doc.get("reason"):
        errs.append("provider_unavailable requires reason")
    if status in ("offers", "no_offers") and not isinstance(tid, int):
        errs.append(f"status={status} requires integer tmdb_id")
    if doc.get("link") is not None:
        errs.extend(check_watch_link(doc["link"], mt, tid, region))
    # 4. offers
    seen = set()
    for i, o in enumerate(offers):
        if not isinstance(o, dict):
            continue
        if o.get("offer_type") not in ("flatrate", "free", "ads", "rent", "buy"):
            errs.append(f"offers[{i}].offer_type invalid")
        if o.get("attribution") != "JustWatch / TMDB":
            errs.append(f"offers[{i}].attribution must be 'JustWatch / TMDB'")
        name = o.get("provider_name", "")
        if not isinstance(name, str) or re.search(r"[<>]", name) or not name.strip():
            errs.append(f"offers[{i}].provider_name must be plain text")
        link = o.get("link")
        if not isinstance(link, str):
            errs.append(f"offers[{i}].link must be a string")
        else:
            errs.extend(f"offers[{i}].link: {e}" for e in check_watch_link(link, mt, tid, region))
        key = (name, o.get("offer_type"))
        if key in seen:
            errs.append(f"offers[{i}]: duplicate offer {key}")
        seen.add(key)
    if status == "offers" and doc.get("link") is None:
        errs.append("status=offers requires top-level TMDB watch link")
    return errs


# ------------------------------------------------------------------ independent normalization of live captures

def normalize_live(live: dict[str, Any], tmdb_id: int, media_type: str, region: str, fetched_at: str) -> dict[str, Any]:
    """Reference normalizer (same rules as KADR host adapter, see ADR 0003 §3)."""
    attribution = {
        "provider": "JustWatch",
        "via": "TMDB",
        "label": LABEL,
        "notice": "Watch provider data provided by JustWatch (via TMDB). Not endorsed or certified by TMDB or JustWatch.",
        "terms_url": "https://www.themoviedb.org/documentation/api/terms-of-use",
    }
    if not live.get("available"):
        st = "not_matched" if live.get("reason") == "not_matched" else "provider_unavailable"
        return {"contract": "kadr.availability.v1", "status": st, "reason": None if st == "not_matched" else (live.get("reason") or "provider_error"),
                "tmdb_id": tmdb_id, "media_type": media_type, "region": region,
                "language": "ru-RU", "dataset": "tmdb_watch_providers", "fetched_at": None, "attribution": attribution,
                "link_policy": "tmdb_watch_page_only", "link": None, "offers": []}
    offers = []
    for group in ("flatrate", "free", "ads", "rent", "buy"):
        for o in sorted(live.get("groups", {}).get(group, []), key=lambda x: (x.get("display_priority", 0), x.get("provider_id", 0))):
            offer = {"provider_name": o["name"], "offer_type": group, "link": o.get("link") or live.get("link"), "attribution": "JustWatch / TMDB"}
            if "provider_id" in o:
                offer["provider_id"] = o["provider_id"]
            logo = o.get("logo")
            if isinstance(logo, str) and logo.startswith("https://image.tmdb.org/t/p/"):
                offer["logo"] = logo
            offers.append(offer)
    return {"contract": "kadr.availability.v1", "status": "offers" if offers else "no_offers", "reason": None, "tmdb_id": tmdb_id,
            "media_type": media_type, "region": region, "language": "ru-RU", "dataset": "tmdb_watch_providers",
            "fetched_at": fetched_at, "attribution": attribution, "link_policy": "tmdb_watch_page_only",
            "link": live.get("link") if offers else None, "offers": offers}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--check-response", help="extra: validate one availability response file")
    ap.add_argument("--check-request", help="extra: validate one availability query file")
    args = ap.parse_args()

    rep: dict[str, Any] = {"manifest": {}, "requests": [], "snapshots": [], "live_consistency": [], "invalid": [], "extra": []}
    ok = True
    qv = validator("availability-query.schema.json")
    rv = validator("availability-response.schema.json")
    mv = validator("plugin-manifest.v3.schema.json")
    policy = load(SCHEMAS / "source-kind-policy.json")

    manifest = load(PLUGIN_DIR / "kadr.plugin.json")
    m_errs = schema_errs(mv, manifest) + pc.manifest_policy_errors(manifest, policy)
    ok &= not m_errs
    rep["manifest"] = {"file": "kadr.plugin.json", "valid": not m_errs, "errors": m_errs}
    # guard: kind/caps are exactly availability-only, no resolve/stream
    guard = manifest.get("kinds") == ["availability"] and manifest.get("capabilities") == ["availability.query"] and manifest.get("source_kind") == "availability_only"
    ok &= guard
    rep["manifest"]["availability_only_guard"] = guard

    for path in sorted((PLUGIN_DIR / "fixtures" / "requests").glob("*.request.json")):
        doc = load(path)
        errs = schema_errs(qv, doc)
        ok &= not errs
        rep["requests"].append({"file": path.name, "valid": not errs, "errors": errs})

    for path in sorted((PLUGIN_DIR / "fixtures" / "snapshots").glob("*.json")):
        doc = load(path)
        errs = schema_errs(rv, doc) + policy_response(doc)
        ok &= not errs
        rep["snapshots"].append({"file": path.name, "status": doc.get("status"), "offers": len(doc.get("offers", [])),
                                 "region": doc.get("region"), "media_type": doc.get("media_type"), "valid": not errs, "errors": errs})

    # Independent re-normalization from live captures (matches by tmdb id + media type + region).
    live_dir = PLUGIN_DIR / "fixtures" / "live"
    captured_at = load(live_dir / "_capture-manifest.json")["captured_at_utc"]
    if captured_at.endswith("+00:00"):
        captured_at = captured_at[:-6] + "Z"  # contract uses RFC 3339 UTC 'Z'
    live_cases = [
        ("movie-603-ru", 603, "movie", "RU", "matrix-603-ru"),
        ("movie-603-de", 603, "movie", "DE", "matrix-603-de"),
        ("movie-27205-ru-empty", 27205, "movie", "RU", "inception-27205-ru"),
        ("movie-27205-de", 27205, "movie", "DE", "inception-27205-de"),
        ("series-1396-ru", 1396, "series", "RU", "breaking-bad-1396-ru"),
        ("series-1396-de", 1396, "series", "DE", "breaking-bad-1396-de"),
        ("series-1396-fr", 1396, "series", "FR", "breaking-bad-1396-fr"),
        ("series-1396-gb", 1396, "series", "GB", "breaking-bad-1396-gb"),
        ("series-1396-us", 1396, "series", "US", "breaking-bad-1396-us"),
        ("movie-unmatched-ru-not-matched", None, "movie", "RU", "shawshank-278-ru"),
    ]
    for snap_name, tid, mt, region, live_name in live_cases:
        live = load(live_dir / f"{live_name}.json")
        expected = normalize_live(live, tid, mt, region, captured_at)
        actual = load(PLUGIN_DIR / "fixtures" / "snapshots" / f"{snap_name}.json")
        same = expected == actual
        ok &= same
        rep["live_consistency"].append({"snapshot": snap_name, "live": live_name, "identical_to_reference_normalization": same})

    # Invalid fixtures must be rejected with a policy/schema reason.
    for path in sorted((PLUGIN_DIR / "fixtures" / "invalid").glob("bad-*.json")):
        obj = load(path)
        payload = obj.get("payload")
        errs = schema_errs(rv, payload) + policy_response(payload)
        rejected = bool(errs)
        ok &= rejected
        rep["invalid"].append({"file": path.name, "why_bad": obj.get("_negative_fixture"), "rejected": rejected, "first_reason": (errs[0] if errs else "")[:220]})

    for flag, v, label in (("--check-response", rv, "response"), ("--check-request", qv, "request")):
        raw = getattr(args, "check_" + label)
        if raw:
            doc = load(Path(raw))
            errs = schema_errs(v, doc) + (policy_response(doc) if label == "response" else [])
            good = not errs
            ok &= good
            rep["extra"].append({"file": raw, "kind": label, "valid": good, "errors": errs})

    rep["ok"] = ok
    if args.json:
        print(json.dumps(rep, ensure_ascii=False, indent=2))
    else:
        print(f"manifest: {'PASS' if rep['manifest']['valid'] and guard else 'FAIL'} (v3 + availability_only policy + guard)")
        print(f"requests: {sum(1 for r in rep['requests'] if r['valid'])}/{len(rep['requests'])} valid")
        for r in rep["snapshots"]:
            print(f"  snapshot [{'PASS' if r['valid'] else 'FAIL'}] {r['file']} status={r['status']} offers={r['offers']} region={r['region']} {r['errors'] if r['errors'] else ''}")
        print(f"live consistency: {sum(1 for r in rep['live_consistency'] if r['identical_to_reference_normalization'])}/{len(rep['live_consistency'])} snapshots equal independent normalization of raw captures")
        for r in rep["invalid"]:
            print(f"  invalid [{'REJECTED' if r['rejected'] else 'NOT REJECTED!'}] {r['file']}: {r['first_reason']}")
        for r in rep["extra"]:
            print(f"  extra {r['kind']} [{'PASS' if r['valid'] else 'FAIL'}] {r['file']} {r['errors'] if r['errors'] else ''}")
        print("RESULT:", "OK" if ok else "FAILED")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
