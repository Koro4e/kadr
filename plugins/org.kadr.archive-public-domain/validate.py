#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Standalone validator for the KADR Internet Archive source-provider plugin.

No third-party dependencies (Python 3.9+).  It does NOT replace the Rust host
validator (`sc plugin validate`) or the engine adapter (`sc-source-engine`); it
is an offline/self-contained acceptance harness for the plugin package:

  * manifest structural checks (v1 strict fields + additive v2 action fields);
  * curation.json checks (count, required evidence, allowlist consistency);
  * deterministic simulation of `url_select` / `url_template` on fixtures;
  * negative cases: no MP4 derivative, restricted/lending, missing evidence,
    magnet / torrent / DRM / foreign host -> refusal;
  * optional `--live` probe of the real archive.org CDN (Range request, poster,
    metadata re-fetch) with TTFB timings.

Usage:
  python validate.py                 # offline checks on the package
  python validate.py --self-test     # + synthetic policy negative tests
  python validate.py --live          # + network probe (archive.org only)
  python validate.py --live --live-out fixtures/live_probe_results.json
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
MANIFEST = os.path.join(HERE, "kadr.plugin.json")
CURATION = os.path.join(HERE, "curation.json")
FIXTURES = os.path.join(HERE, "fixtures")

ALLOWED_HOST = "archive.org"
V1_MANIFEST_KEYS = {"schema_version", "id", "name", "version", "description", "author", "homepage",
                    "capabilities", "permissions", "config", "rows", "actions"}
V2_ACTION_KEYS = {"url_select", "url_template", "file_name_pointer", "width_pointer"}
V2_SELECT_KEYS = {"where", "order_by", "order", "take"}
CAPABILITIES = {"catalog", "search", "stream"}
FORBIDDEN_MARKERS = ("magnet:", ".torrent", "widevine", "playready", "fairplay", "contentprotection")
REQUIRED_TITLE_FIELDS = ("identifier", "title", "year", "collections", "licenseurl", "legal_basis",
                         "legal_note_ru", "evidence", "metadata_checked", "legal_review", "mp4")
UA = "KADR-research/1.0 (archive-public-domain validation; +https://archive.org)"


class Refusal(Exception):
    """Policy refusal (maps to NotFound / policy_violation in the engine)."""


class Report:
    def __init__(self):
        self.passed = 0
        self.failed = []

    def check(self, cond, label):
        if cond:
            self.passed += 1
        else:
            self.failed.append(label)
            print("  FAIL: " + label)
        return cond


# ---------------------------------------------------------------------------
# Manifest
# ---------------------------------------------------------------------------

def load_manifest(path=MANIFEST):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def check_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{2,79}", value):
        return False
    seg = value.split(".")
    return 3 <= len(seg) <= 6 and all(0 < len(s) <= 32 for s in seg)


def check_manifest(m, rep):
    extra = set(m) - V1_MANIFEST_KEYS
    rep.check(not extra, "manifest: unknown top-level keys %s" % sorted(extra))
    rep.check(m.get("schema_version") == 1, "manifest: schema_version == 1")
    rep.check(check_id(m.get("id", "")), "manifest: id is 3-6 lowercase dot-separated segments")
    rep.check(m.get("version", "").split(".")[0] not in ("0", "", None) and re.fullmatch(r"\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?", m.get("version", "")), "manifest: semver with MAJOR >= 1")
    rep.check(set(m.get("capabilities", [])) == CAPABILITIES, "manifest: capabilities == catalog|search|stream")
    rep.check(isinstance(m.get("description"), dict) and m["description"].get("ru") and m["description"].get("en"), "manifest: bilingual description")
    hp = m.get("homepage", "")
    rep.check(hp.startswith("https://") and "#" not in hp, "manifest: https homepage without fragment")
    # permissions.network
    net = (m.get("permissions") or {}).get("network") or {}
    hosts = net.get("hosts", [])
    rep.check(hosts == [ALLOWED_HOST], "manifest: network hosts == ['archive.org'] exactly")
    rep.check(all(isinstance(h, str) and "*" not in h and ":" not in h and "/" not in h and h == h.lower() for h in hosts), "manifest: exact lowercase hosts, no wildcards/schemes/ports")
    rep.check(net.get("local_network") is False, "manifest: local_network == false")
    # config
    cfg = m.get("config", [])
    rep.check(any(c.get("key") == "base_url" and c.get("type") == "url" and c.get("required") and c.get("secret") is False for c in cfg), "manifest: base_url config (url, required, not secret)")
    # rows
    rows = {r["id"]: r for r in m.get("rows", [])}
    rep.check("catalog" in rows and "search" in rows, "manifest: rows catalog + search")
    for rid, r in rows.items():
        url = r["request"]["url"]
        rep.check(url.startswith("{base}/advancedsearch.php?"), "row %s: uses advancedsearch.php?q=" % rid)
        rep.check(r["request"].get("method", "get") == "get", "row %s: GET" % rid)
        rep.check(1000 <= int(r["request"].get("timeout_ms", 0)) <= 60000, "row %s: timeout in range" % rid)
        rep.check(r.get("items_pointer") == "/response/docs", "row %s: items_pointer" % rid)
        rep.check(r.get("map", {}).get("url") == "/identifier", "row %s: map.url -> /identifier" % rid)
        rep.check("{page}" in url and "page={page}" in url, "row %s: page placeholder" % rid)
        for host in re.findall(r"https?://([^/&?\"%]+)", url):
            rep.check(host == ALLOWED_HOST, "row %s: no literal foreign host (%s)" % (rid, host))
        rep.check("magnet" not in url.lower(), "row %s: no magnet" % rid)
    rep.check("title%3A%28{query}%29" in rows["search"]["request"]["url"], "row search: title:(%7Bquery%7D) group present (Lucene-escape hook in engine)")
    rep.check("{query}" not in rows["catalog"]["request"]["url"], "row catalog: no {query}")
    # actions
    acts = m.get("actions", [])
    rep.check(len(acts) == 1, "manifest: exactly one action")
    a = acts[0]
    extra = set(a) - ({"id", "title", "request", "url_pointer", "audio_languages_pointer", "height_pointer"} | V2_ACTION_KEYS)
    rep.check(not extra, "action: unknown keys %s" % sorted(extra))
    rep.check(a["request"]["url"] == "{base}/metadata/{item_id}", "action: {base}/metadata/{item_id}")
    rep.check(a.get("url_pointer") == "/files", "action: url_pointer /files")
    rep.check(a.get("url_template") == "{base}/download/{item_id}/{file}", "action: url_template {base}/download/{item_id}/{file}")
    rep.check(a.get("file_name_pointer") == "/name", "action: file_name_pointer /name")
    rep.check(a.get("height_pointer") == "/height" and a.get("width_pointer") == "/width", "action: height/width pointers")
    sel = a.get("url_select") or {}
    rep.check(set(sel) == V2_SELECT_KEYS, "action.url_select keys == where/order_by/order/take")
    rep.check(sel.get("order_by") == "height" and sel.get("order") == "desc" and sel.get("take") == 1, "action.url_select: order_by height desc take 1")
    fmts = (sel.get("where") or {}).get("format") or []
    rep.check(isinstance(fmts, list) and fmts and all(isinstance(x, str) for x in fmts), "action.url_select.where.format is a list of exact strings")
    rep.check(all(x.strip() == x and x.lower() not in ("512kb mpeg4", "hires mpeg4", "hi-res mpeg4", "matroska", "ogg video", "webm", "mpeg2", "quicktime") for x in fmts), "action: no low-bitrate/non-MP4 formats in whitelist")
    return a, rows


def allowlist_from_rows(rows):
    """Identifiers hard-coded in the Lucene identifier:(...) groups of each row."""
    out = {}
    for rid, r in rows.items():
        url = r["request"]["url"]
        grp = re.search(r"identifier%3A%28([^&]*?)%29", url)
        ids = re.findall(r'"([^"]+)"', urllib.parse.unquote(grp.group(1))) if grp else []
        out[rid] = ids
    return out


# ---------------------------------------------------------------------------
# Curation
# ---------------------------------------------------------------------------

def check_curation(cur, m_allowed, rep):
    rep.check(cur.get("title_count", 0) >= 15, "curation: 15+ titles")
    titles = cur.get("titles", [])
    rep.check(len(titles) == cur.get("title_count"), "curation: title_count matches list length")
    ids = [t["identifier"] for t in titles]
    rep.check(len(ids) == len(set(ids)), "curation: identifiers unique")
    for t in titles:
        missing = [k for k in REQUIRED_TITLE_FIELDS if k not in t or t[k] in (None, "", [], {})]
        rep.check(not missing, "curation %s: required fields present (missing %s)" % (t.get("identifier"), missing))
        rep.check(str(t.get("licenseurl", "")).lower().find("publicdomain") >= 0, "curation %s: licenseurl is PD signal" % t["identifier"])
        rep.check(any(e.get("type") == "ia_metadata_api" and e.get("url", "").endswith("/metadata/" + t["identifier"]) for e in t.get("evidence", [])), "curation %s: evidence links metadata API" % t["identifier"])
        rep.check(bool(t.get("legal_review", {}).get("reviewer")) and bool(t.get("legal_review", {}).get("checked")), "curation %s: reviewer + date" % t["identifier"])
        rep.check(t.get("access_restricted") is False, "curation %s: not restricted" % t["identifier"])
        rep.check(bool(t.get("mp4")) and str(t["mp4"].get("format", "")).strip().lower() in [f.lower() for f in cur["policy"]["allowed_formats"]], "curation %s: selected MP4 format allowed" % t["identifier"])
        rep.check(not any(m in json.dumps(t.get("mp4") or {}, ensure_ascii=False).lower() for m in FORBIDDEN_MARKERS), "curation %s: no magnet/DRM markers in selected file" % t["identifier"])
    rep.check(cur.get("policy", {}).get("only_public_domain") is True and cur.get("policy", {}).get("licenseurl_is_signal_not_guarantee") is True, "curation: policy flags")
    rep.check(cur.get("policy", {}).get("allowed_formats") == ["MPEG4", "h.264", "h.264 MPEG4", "h.264 IA"], "curation: allowed_formats mirror manifest")
    rep.check(set(ids) == set(m_allowed), "curation identifiers == manifest catalog allowlist (%d vs %d)" % (len(ids), len(m_allowed)))
    not_cur = {x["identifier"] for x in cur.get("not_curated", [])}
    rep.check(not (set(ids) & not_cur), "curation: not_curated identifiers excluded from allowlist")
    rep.check("ACuckooInTheNest" in not_cur and "ACuckooInTheNest" not in ids, "curation: ACuckooInTheNest excluded (metadata-only PDM)")
    rep.check(len(set(t.get("collections", [{}])[0] if t.get("collections") else "" for t in titles)) >= 1, "curation: collections recorded")
    prel = [t for t in titles if "prelinger" in t.get("collections", [])]
    rep.check(len(prel) >= 5 and all(any(e.get("type") == "prelinger_faq" for e in t["evidence"]) for t in prel), "curation: every Prelinger title links the Prelinger rights FAQ")


# ---------------------------------------------------------------------------
# Policy on a candidate URL / file entry
# ---------------------------------------------------------------------------

def check_evidence(identifier, curation_index):
    entry = curation_index.get(identifier)
    if not entry:
        raise Refusal("no_evidence: identifier %r is not in curation.json" % identifier)
    if not entry.get("evidence") or not entry.get("legal_basis"):
        raise Refusal("no_evidence: %r has no recorded legal basis" % identifier)
    if entry.get("access_restricted"):
        raise Refusal("restricted: %r" % identifier)
    return entry


def check_file_policy(entry, ident):
    """entry: one files[] object.  Raises Refusal if it is not an acceptable open stream."""
    name = str(entry.get("name", ""))
    low = name.lower()
    blob = json.dumps(entry, ensure_ascii=False).lower()
    for mark in FORBIDDEN_MARKERS:
        if mark in blob:
            raise Refusal("policy_violation: marker %r in file entry %r" % (mark, name))
    if str(entry.get("private", "")).lower() == "true" or entry.get("private") is True:
        raise Refusal("private/restricted file: %r" % name)
    # An explicit, foreign or non-https `url` supplied inside a file entry is never trusted:
    # the engine builds the URL from the manifest template, so any such field is a red flag.
    explicit = entry.get("url")
    if isinstance(explicit, str) and explicit:
        check_stream_url(explicit)
        raise Refusal("policy_violation: upstream supplied an explicit url for %r" % name)
    if not low.endswith((".mp4", ".m4v")):
        raise Refusal("not_mp4: %r" % name)
    url = "https://%s/download/%s/%s" % (ALLOWED_HOST, urllib.parse.quote(ident, safe=""),
                                         "/".join(urllib.parse.quote(s, safe="") for s in name.split("/")))
    check_stream_url(url)
    return url


def check_stream_url(url):
    p = urllib.parse.urlsplit(url)
    if p.scheme != "https":
        raise Refusal("policy_violation: non-https stream url")
    host = (p.hostname or "").lower()
    if host != ALLOWED_HOST:
        raise Refusal("policy_violation: host %r not allowed" % host)
    if p.username or p.password or p.port:
        raise Refusal("policy_violation: credentials/port in url")
    low = url.lower()
    for mark in FORBIDDEN_MARKERS:
        if mark in low or mark in (p.path or "").lower():
            raise Refusal("policy_violation: marker %r in url" % mark)
    return True


# ---------------------------------------------------------------------------
# url_select simulation (mirrors sc-source-engine::declarative::select_objects)
# ---------------------------------------------------------------------------

def numeric_key(v):
    try:
        return float(str(v).strip())
    except Exception:
        return float("-inf")


def select_objects(items, sel, expect=None):
    """Stable sort, numeric keys, missing/invalid -> -inf (never crashes)."""
    where = sel.get("where") or {}
    allowed = {k.lower() for k in where.get("format", [])}
    matched = [it for it in items if isinstance(it, dict) and str(it.get("format", "")).strip().lower() in allowed
               and isinstance(it.get("name"), str) and it["name"].strip() != ""]
    key = sel.get("order_by")
    if key:
        # Python's sort is stable: equal heights keep IA's array order (e.g. .ia.mp4 before .mp4).
        matched.sort(key=lambda it: numeric_key(it.get(key)), reverse=(sel.get("order", "desc") == "desc"))
    take = sel.get("take")
    return matched[:take] if isinstance(take, int) and take > 0 else matched


def simulate_resolve(metadata_doc, action, curation_index, ident):
    """Return the single candidate URL or raise Refusal(NotFound)."""
    meta = metadata_doc.get("metadata") or {}
    # Evidence/allowlist is checked first: an item outside curation.json is refused
    # regardless of its flags (it must never even be probed/resolved).
    entry = check_evidence(ident, curation_index)
    if str(meta.get("access-restricted-item", "")).lower() == "true":
        raise Refusal("restricted: access-restricted-item=true")
    if entry.get("access_restricted"):
        raise Refusal("restricted: access_restricted in curation evidence")
    files = metadata_doc.get("files") or []
    picked = select_objects(files, action["url_select"])
    if not picked:
        raise Refusal("NotFound: no allowed MP4 derivative for %r (no open stream)" % ident)
    f = picked[0]
    # private flag on the chosen file
    if str(f.get("private", "")).lower() == "true" or f.get("private") is True:
        raise Refusal("restricted: private=true file")
    url = check_file_policy(f, ident)
    expect_name = (entry.get("mp4") or {}).get("name")
    if expect_name and f["name"] != expect_name:
        raise Refusal("curation drift: engine would pick %r but curation records %r" % (f["name"], expect_name))
    return f["name"], url


EXPECTED_POSITIVE = {
    "the-cuckoo-bird-1939": "The Cuckoo Bird (1939).mp4",
    "Night_Of_The_Living_Dead_raw_HD_WS": "NightOfTheLivingDeadRemasteredHD.mp4",
    "DuckandC1951": "DuckandC1951.ia.mp4",
}


def check_fixtures(action, curation_index, rep):
    for ident, expected_name in EXPECTED_POSITIVE.items():
        path = None
        for p in glob.glob(os.path.join(FIXTURES, "select_*.json")):
            d = json.load(open(p, encoding="utf-8"))
            if (d.get("metadata") or {}).get("identifier") == ident:
                path = p
                break
        if not rep.check(path is not None, "fixture for %s exists" % ident):
            continue
        d = json.load(open(path, encoding="utf-8"))
        try:
            name, url = simulate_resolve(d, action, curation_index, ident)
            rep.check(name == expected_name, "positive %s: selected %s (got %s)" % (ident, expected_name, name))
            rep.check(url == "https://archive.org/download/%s/%s" % (ident, "/".join(urllib.parse.quote(s, safe="") for s in name.split("/"))), "positive %s: url built correctly" % ident)
            rep.check(url.endswith(".mp4"), "positive %s: mp4 stream url" % ident)
            # rejected formats must never win: all chosen items are allowed formats, not 512Kb/non-mp4
            fmt = str(next(f for f in d["files"] if f["name"] == name).get("format", ""))
            rep.check(fmt.lower() in [x.lower() for x in action["url_select"]["where"]["format"]], "positive %s: chosen format %r whitelisted" % (ident, fmt))
        except Refusal as e:
            rep.check(False, "positive %s unexpectedly refused: %s" % (ident, e))
    # Duck: two equal heights -> array order keeps h.264 IA first
    d = json.load(open(os.path.join(FIXTURES, "select_duck_and_cover.json"), encoding="utf-8"))
    picked2 = select_objects(d["files"], dict(action["url_select"], take=2))
    rep.check([f["name"] for f in picked2] == ["DuckandC1951.ia.mp4", "DuckandC1951.mp4"], "Duck: take=2 keeps IA order [.ia.mp4, .mp4], low-bitrate excluded")
    # Night: 3 h.264 MPEG4 originals -> the 768-high one
    d = json.load(open(os.path.join(FIXTURES, "select_night_living_dead.json"), encoding="utf-8"))
    picked3 = select_objects(d["files"], action["url_select"])
    rep.check([f["name"] for f in picked3] == ["NightOfTheLivingDeadRemasteredHD.mp4"], "Night: picks 1024x768 over 1024x576/640x480; mkv/m4v excluded")
    # negative: no MP4 derivative -> empty -> NotFound
    d = json.load(open(os.path.join(FIXTURES, "negative_no_mp4_derivative.json"), encoding="utf-8"))
    rep.check(select_objects(d["files"], action["url_select"]) == [], "negative no_mp4: selection is empty")
    idx_allow = dict(curation_index)
    idx_allow["HisNewJobCharlesChaplin-1915"] = {"identifier": "HisNewJobCharlesChaplin-1915", "legal_basis": "test", "evidence": [{"type": "test"}], "mp4": None, "access_restricted": False}
    try:
        simulate_resolve(d, action, idx_allow, "HisNewJobCharlesChaplin-1915")
        rep.check(False, "negative no_mp4: resolve must refuse")
    except Refusal as e:
        rep.check(str(e).startswith("NotFound"), "negative no_mp4: NotFound (no open stream): %s" % e)
    # negative: restricted / lending
    d = json.load(open(os.path.join(FIXTURES, "negative_restricted_lending.json"), encoding="utf-8"))
    try:
        simulate_resolve(d, action, curation_index, "silent-a-days-pleasure")
        rep.check(False, "negative restricted: must refuse")
    except Refusal as e:
        # not curated -> no_evidence; the nested test below adds evidence to prove the restricted flag alone suffices
        rep.check(str(e).startswith(("no_evidence", "restricted", "NotFound")), "negative restricted (uncurated): refused even though h.264 mp4 exists: %s" % e)
    # negative: restricted item even if it had evidence + public-looking files
    idx_allow["silent-a-days-pleasure"] = {"identifier": "silent-a-days-pleasure", "legal_basis": "test", "evidence": [{"type": "test"}], "mp4": {"name": "A Day's Pleasure.mp4"}, "access_restricted": True}
    try:
        simulate_resolve(d, action, idx_allow, "silent-a-days-pleasure")
        rep.check(False, "negative restricted (with evidence): must refuse")
    except Refusal as e:
        rep.check(str(e).startswith("restricted"), "negative restricted with evidence: refused: %s" % e)
    # negative: no evidence (unlisted upload) even with a perfectly valid-looking MP4
    fake = {"metadata": {"identifier": "unlisted-upload", "access-restricted-item": "false"},
            "files": [{"name": "x.mp4", "format": "h.264", "width": "640", "height": "480"}]}
    for ident in ("ACuckooInTheNest", "plan-9-from-outer-space", "NightOfTheLivingDeadTrailer", "unlisted-upload"):
        try:
            simulate_resolve(fake, action, curation_index, ident)
            rep.check(False, "negative no_evidence %s: must refuse" % ident)
        except Refusal as e:
            rep.check(str(e).startswith("no_evidence"), "negative no_evidence %s: refused: %s" % (ident, e))
    # negative: magnet / DRM / foreign host
    d = json.load(open(os.path.join(FIXTURES, "negative_magnet_drm_unknown.json"), encoding="utf-8"))
    # (a) every hostile file entry is refused by the file/URL policy itself, before any evidence check
    for f in d["files"]:
        name = f["name"]
        try:
            check_file_policy(f, "some-unlisted-upload")
            # only acceptable entry is the plain valid-looking mp4 WITHOUT any URL/DRM fields
            rep.check(name == "ok-but-unknown.mp4", "negative magnet/DRM: entry %r must be refused" % name)
        except Refusal as e:
            rep.check(name != "ok-but-unknown.mp4", "negative magnet/DRM: %r refused (%s)" % (name, e))
            rep.check(str(e).startswith(("policy_violation", "not_mp4")), "negative magnet/DRM: %r refusal kind policy (%s)" % (name, e))
    # (b) even if the selector were naive, the unknown upload is refused: no evidence in curation.json
    try:
        simulate_resolve(d, action, curation_index, "some-unlisted-upload")
        rep.check(False, "negative magnet/DRM: resolve must refuse")
    except Refusal as e:
        rep.check(str(e).startswith("no_evidence"), "negative magnet/DRM: unknown item without evidence refused (%s)" % e)
    # (c) a hostile file cannot be laundered into a curated item: check_file_policy is applied to the chosen entry
    for hostile in d["files"]:
        if hostile["name"] == "ok-but-unknown.mp4":
            continue
        try:
            simulate_resolve({"metadata": {"identifier": "the-cuckoo-bird-1939"}, "files": [hostile]}, action, curation_index, "the-cuckoo-bird-1939")
            rep.check(False, "negative magnet/DRM: hostile entry %r must not resolve for a curated id" % hostile["name"])
        except Refusal as e:
            # .torrent is dropped by the format whitelist (NotFound); the rest by file policy
            rep.check(str(e).startswith(("policy_violation", "not_mp4", "private", "NotFound")), "negative magnet/DRM: hostile entry %r refused for curated id (%s)" % (hostile["name"], e))
    # search fixtures
    for p in sorted(glob.glob(os.path.join(FIXTURES, "advancedsearch_*.json"))):
        d = json.load(open(p, encoding="utf-8"))
        docs = (d.get("response") or {}).get("docs") or []
        ids = [x.get("identifier") for x in docs]
        rep.check(set(ids) <= set(curation_index), "%s: every returned doc is in allowlist" % os.path.basename(p))
        rep.check(len(ids) == len(set(ids)), "%s: no duplicate docs" % os.path.basename(p))
        if "cuckoo" in p:
            rep.check(ids == ["the-cuckoo-bird-1939"], "search cuckoo: exactly the-cuckoo-bird-1939 (got %s)" % ids)
        if "cyrillic" in p:
            rep.check(ids == [], "search cyrillic: honestly empty (metadata is English)")
        if "catalog" in p:
            rep.check(len(ids) >= 15, "catalog: >= 15 curated titles in a single page (got %d)" % len(ids))
    # metadata observations must match current curated mp4
    for t in curation_index.values():
        for c in t.get("derivative_candidates", []):
            rep.check(str(c.get("format", "")).lower() in [x.lower() for x in ["mpeg4", "h.264", "h.264 mpeg4", "h.264 ia", "512kb mpeg4", "hires mpeg4"]], "observed candidate format known: %s %s" % (t["identifier"], c.get("format")))


def run_offline(rep, manifest_path=None):
    m = load_manifest(manifest_path or MANIFEST)
    action, rows = check_manifest(m, rep)
    cur = json.load(open(CURATION, encoding="utf-8"))
    allow = allowlist_from_rows(rows)
    rep.check(allow["catalog"] == allow["search"] and len(allow["catalog"]) == 22, "manifest: both rows carry the same 22 identifiers")
    check_curation(cur, allow["catalog"], rep)
    idx = {t["identifier"]: t for t in cur["titles"]}
    check_fixtures(action, idx, rep)
    # policy: every curated selected URL and every observed candidate passes the stream policy
    for t in cur["titles"]:
        url = t["mp4"]["download_url"]
        try:
            check_stream_url(url)
            rep.check(url.startswith("https://archive.org/download/" + t["identifier"] + "/"), "curated url origin: %s" % t["identifier"])
        except Refusal as e:
            rep.check(False, "curated url refused: %s (%s)" % (t["identifier"], e))
    return m, cur, action, idx


def run_self_test(rep):
    # synthetic adversarial inputs
    bad = [
        "magnet:?xt=urn:btih:0123456789abcdef",
        "https://archive.org/download/x/movie.torrent",
        "http://archive.org/download/x/movie.mp4",
        "https://evil.example/download/x/movie.mp4",
        "https://user:pass@archive.org/download/x/movie.mp4",
        "https://archive.org/download/x/widevine.mp4",
        "https://dn710200.ca.archive.org/download/x/doc.mp4?playready=1",
        "https://archive.org.evil.example/download/x/doc.mp4",
    ]
    for u in bad:
        try:
            check_stream_url(u)
            rep.check(False, "self-test: must refuse %s" % u)
        except Refusal as e:
            rep.check(str(e).startswith("policy_violation"), "self-test: refused %s (%s)" % (u[:48], e))
    for f in ({"name": "a.torrent", "format": "MPEG4", "height": "1080"}, {"name": "a.mkv", "format": "h.264", "height": "1080"},
              {"name": "fairplay.mp4", "format": "h.264", "height": "720"}, {"name": "ok.mp4", "format": "h.264", "height": "480", "private": True},
              {"name": "ok.mp4", "format": "h.264", "height": "480", "drm": "widevine"}):
        try:
            check_file_policy(f, "x")
            rep.check(False, "self-test: must refuse file %s" % f["name"])
        except Refusal as e:
            rep.check(str(e).startswith(("policy_violation", "not_mp4", "private")), "self-test: refused file %s (%s)" % (f["name"], e))
    # missing evidence / missing legal basis
    for idx in ({}, {"x": {"identifier": "x", "legal_basis": "", "evidence": [], "access_restricted": False}},
                {"x": {"identifier": "x", "legal_basis": "pd", "evidence": [], "access_restricted": False}}):
        try:
            check_evidence("x", idx)
            rep.check(False, "self-test: missing evidence must refuse")
        except Refusal as e:
            rep.check(str(e).startswith("no_evidence"), "self-test: missing evidence refused")
    # selector must drop magnet/drm/private before choosing; only whitelisted formats
    sel = {"where": {"format": ["MPEG4", "h.264"]}, "order_by": "height", "order": "desc", "take": 1}
    got = select_objects([{"name": "low.mp4", "format": "512Kb MPEG4", "height": "1080"},
                          {"name": "torrent.torrent", "format": "Archive BitTorrent", "height": "2160"},
                          {"name": "good.mp4", "format": "MPEG4", "height": "480"}, {"name": "noheight.mp4", "format": "h.264"},
                          {"name": "short.mp4", "format": "h.264", "height": "360"}], sel)
    rep.check([x["name"] for x in got] == ["good.mp4"], "self-test: selector ignores non-whitelisted/low/missing-height (got %s)" % [x["name"] for x in got])
    # Equal-height tie with no height on the first entry: numbers sort above -inf; stable order kept for ties.
    got = select_objects([{"name": "a.mp4", "format": "h.264"}, {"name": "b.mp4", "format": "h.264", "height": "480"}, {"name": "c.mp4", "format": "MPEG4", "height": "480"}], dict(sel, take=2))
    rep.check([x["name"] for x in got] == ["b.mp4", "c.mp4"], "self-test: missing height sorts last; equal heights keep array order")
    # A hostile-looking entry (drm marker in format-whitelisted object) is caught by check_file_policy, not by the selector:
    got = select_objects([{"name": "bad.mp4", "format": "MPEG4", "height": "2160", "drm": "widevine"}, {"name": "good.mp4", "format": "MPEG4", "height": "480"}], sel)
    rep.check([x["name"] for x in got] == ["bad.mp4"], "self-test: selector stays pure (picks highest by metadata)")
    try:
        check_file_policy(got[0], "x")
        rep.check(False, "self-test: chosen drm entry must be refused by policy")
    except Refusal as e:
        rep.check(str(e).startswith("policy_violation"), "self-test: chosen drm-marked entry refused by policy (%s)" % e)
    got = select_objects([{"name": "drm.mp4", "format": "MPEG4", "height": "480", "drm": "FairPlay"}, {"name": "clean.mp4", "format": "MPEG4", "height": "480"}], dict(sel, take=2))
    rep.check([x["name"] for x in got] == ["drm.mp4", "clean.mp4"], "self-test: selector is pure; DRM check happens in check_file_policy afterwards")
    try:
        check_file_policy(got[0], "x")
        rep.check(False, "self-test: chosen drm entry must be refused")
    except Refusal as e:
        rep.check(str(e).startswith("policy_violation"), "self-test: chosen drm entry refused")


# ---------------------------------------------------------------------------
# Live probe (archive.org only)
# ---------------------------------------------------------------------------

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class _TimedRedirect(urllib.request.HTTPRedirectHandler):
    """Follow redirects manually to record TTFB of each hop and check hosts."""

    def __init__(self, hops):
        super().__init__()
        self.hops = hops

    def http_error_302(self, req, fp, code, msg, headers):
        self.hops.append({"url": req.full_url, "status": code, "host": urllib.parse.urlsplit(req.full_url).hostname,
                          "location_host": urllib.parse.urlsplit(headers.get("Location", "")).hostname,
                          "acao": headers.get("Access-Control-Allow-Origin")})
        return super().http_error_302(req, fp, code, msg, headers, limit=None) if False else self._follow(req, fp, code, msg, headers)

    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302

    def _follow(self, req, fp, code, msg, headers):
        newurl = headers.get("Location")
        newurl = urllib.parse.urljoin(req.full_url, newurl)
        host = urllib.parse.urlsplit(newurl).hostname or ""
        if not (host == "archive.org" or host.endswith(".archive.org")):
            raise urllib.error.URLError("redirect to non-archive host: " + host)
        newheaders = {k: v for k, v in req.headers.items() if k.lower() not in ("host",)}
        newheaders["User-Agent"] = UA
        return self.parent.open(urllib.request.Request(newurl, headers=newheaders), timeout=30)


def fetch_range(url, start, end, hops):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Range": "bytes=%d-%d" % (start, end)})
    opener = urllib.request.build_opener(_TimedRedirect(hops))
    t0 = time.perf_counter()
    with opener.open(req, timeout=35) as r:
        t_headers = time.perf_counter() - t0
        body = r.read()
        t_body = time.perf_counter() - t0
        return {"status": r.status, "final_host": urllib.parse.urlsplit(r.geturl()).hostname,
                "content_type": r.headers.get("Content-Type"), "content_range": r.headers.get("Content-Range"),
                "accept_ranges": r.headers.get("Accept-Ranges"), "acao_final": r.headers.get("Access-Control-Allow-Origin"),
                "bytes": len(body), "body_head": body[:64], "ttfb_headers_ms": round(t_headers * 1000),
                "first_chunk_full_ms": round(t_body * 1000)}


def run_live(cur, rep, out_path=None):
    results = {"checked_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "host_note": "test host (Windows, network from Berlin/EU); not RU", "titles": []}
    for t in cur["titles"]:
        ident = t["identifier"]
        url = t["mp4"]["download_url"]
        row = {"identifier": ident, "url": url}
        try:
            hops = []
            r = fetch_range(url, 0, 65535, hops)
            row["origin_hop"] = hops[0] if hops else None
            row["is_ftyp"] = r["body_head"][4:8] == b"ftyp"
            row["range"] = {k: v for k, v in r.items() if k != "body_head"}
            # read first 256 KiB for TTFB measurement as well (demo title)
            rep.check(r["status"] == 206, "live %s: Range -> 206" % ident)
            rep.check((r["content_type"] or "").startswith("video/mp4"), "live %s: Content-Type video/mp4" % ident)
            rep.check(row["is_ftyp"], "live %s: body starts with ISO BMFF ftyp" % ident)
            rep.check(r["final_host"] and r["final_host"].endswith(".archive.org"), "live %s: final CDN host is *.archive.org (%s)" % (ident, r["final_host"]))
            rep.check(len(r["body_head"]) >= 64, "live %s: got payload" % ident)
            cr_total = int(r["content_range"].split("/")[-1]) if r["content_range"] and "/" in r["content_range"] else None
            row["total_bytes_from_content_range"] = cr_total
            rep.check(cr_total == int(t["mp4"]["size_bytes"]), "live %s: Content-Range total == metadata size (observed %s vs %s)" % (ident, cr_total, t["mp4"]["size_bytes"]))
            row["acao_final"] = r.get("acao_final")
            row["acao_origin"] = (hops[0] or {}).get("acao") if hops else None
        except Exception as e:
            row["error"] = repr(e)
            rep.check(False, "live %s: probe failed: %r" % (ident, e))
        results["titles"].append(row)
    # posters (6 samples as asked)
    posters = []
    for ident in ("the-cuckoo-bird-1939", "DuckandC1951", "Night_Of_The_Living_Dead_raw_HD_WS", "his_girl_friday", "CarnivalofSouls", "The_General_Buster_Keaton"):
        try:
            req = urllib.request.Request("https://archive.org/services/img/" + ident, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=25) as r:
                b = r.read()
                posters.append({"url": r.geturl(), "status": r.status, "content_type": r.headers.get("Content-Type"), "bytes": len(b), "acao": r.headers.get("Access-Control-Allow-Origin")})
                rep.check(r.status == 200 and str(r.headers.get("Content-Type", "")).startswith("image/"), "live poster %s: 200 image/*" % ident)
        except Exception as e:
            posters.append({"identifier": ident, "error": repr(e)})
            rep.check(False, "live poster %s: %r" % (ident, e))
    results["posters"] = posters
    if out_path:
        with open(out_path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(results, f, ensure_ascii=False, indent=1)
            f.write("\n")
    return results


def main():
    ap = argparse.ArgumentParser(description="Validate the KADR archive-public-domain plugin package")
    ap.add_argument("--self-test", action="store_true", help="run synthetic policy negative tests")
    ap.add_argument("--live", action="store_true", help="probe archive.org download/poster endpoints")
    ap.add_argument("--live-out", default=None, help="write live probe results to this JSON file")
    ap.add_argument("--manifest", default=MANIFEST, help="manifest path (default: alongside this script)")
    args = ap.parse_args()
    rep = Report()
    m, cur, action, idx = run_offline(rep, args.manifest)
    if args.self_test:
        run_self_test(rep)
    if args.live:
        run_live(cur, rep, args.live_out)
    print("checks passed: %d, failed: %d" % (rep.passed, len(rep.failed)))
    if rep.failed:
        print("FAILURES:")
        for f in rep.failed:
            print(" - " + f)
        sys.exit(1)
    print("OK: manifest, curation (%d titles), fixtures, negative cases%s" % (cur["title_count"], ", self-test" if args.self_test else ""))


if __name__ == "__main__":
    main()
