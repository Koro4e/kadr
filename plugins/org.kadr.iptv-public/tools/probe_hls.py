#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""KADR · org.kadr.iptv-public — живая проба HLS-мастер-плейлистов (task-58).

Что делает: для каждого кандидата из tools/candidates.json отправляет ОДИН обычный
HTTPS GET мастер-плейлиста (без referrer-подмены, без обхода гео/DRM, без User-Agent
обманок), фиксирует HTTP-код, Content-Type, TTFB/полное время, размер и признаки HLS
(#EXTM3U, #EXT-X-STREAM-INF → варианты с RESOLUTION/BANDWIDTH/CODECS, #EXT-X-KEY → шифрование).
Дополнительно (--deep) делает GET первого варианта (медиа-плейлиста) и Range-GET первых
2 КБ первого сегмента — только чтобы подтвердить, что поток живой и это видео, а не ошибка.
Ничего не сохраняет из видео. Никакого обхода ограничений.

Запуск:
    python tools/probe_hls.py --candidates tools/candidates.json --out fixtures/live_probe.json
    python tools/probe_hls.py --deep
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urljoin, urlsplit

import httpx

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
UA = "KADR-IPTV-pilot/1.0 (research probe; public HLS master playlist GET; +https://kadr.local)"


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def parse_attrs(line: str) -> dict:
    out = {}
    for m in re.finditer(r'([A-Z0-9-]+)=("[^"]*"|[^,]*)', line):
        out[m.group(1)] = m.group(2).strip('"')
    return out


def probe_one(client: httpx.Client, cand: dict, deep: bool) -> dict:
    url = cand["url"]
    rec: dict = {
        "id": cand["id"], "label": cand["label"], "url": url, "host": urlsplit(url).hostname,
        "probedAt": now_iso(),
    }
    try:
        t0 = time.perf_counter()
        with client.stream("GET", url, headers={"User-Agent": UA, "Accept": "*/*"}) as r:
            ttfb = time.perf_counter() - t0
            body = b""
            if r.status_code == 200:
                for chunk in r.iter_bytes():
                    body += chunk
                    if len(body) > 512 * 1024:
                        break
            total = time.perf_counter() - t0
            final = urlsplit(str(r.url))
            # Path only: signed query strings of redirects are never recorded.
            final_url = f"{final.scheme}://{final.netloc}{final.path}"
            rec.update({
                "status": r.status_code,
                "contentType": r.headers.get("content-type"),
                "ttfbMs": round(ttfb * 1000),
                "totalMs": round(total * 1000),
                "bytes": len(body),
                "finalUrl": final_url,
                "finalHost": final.hostname,
                "redirects": [str(h.url).split("?")[0] for h in r.history] if r.history else [],
                "redirectLocations": [h.headers.get("location", "").split("?")[0] for h in r.history] if r.history else [],
                "server": r.headers.get("server"),
                "cacheControl": r.headers.get("cache-control"),
                "accessControlAllowOrigin": r.headers.get("access-control-allow-origin"),
            })
            if r.status_code != 200:
                rec["error"] = f"HTTP {r.status_code}"
                return rec
            text = body.decode("utf-8", errors="replace")
    except Exception as exc:  # noqa: BLE001
        rec["error"] = f"{type(exc).__name__}: {str(exc)[:160]}"
        return rec

    rec["isHls"] = text.lstrip().startswith("#EXTM3U")
    if not rec["isHls"]:
        rec["error"] = "not an HLS playlist (no #EXTM3U)"
        return rec
    rec["masterPlaylist"] = "#EXT-X-STREAM-INF" in text
    variants = []
    lines = [l.strip() for l in text.splitlines()]
    for i, line in enumerate(lines):
        if line.startswith("#EXT-X-STREAM-INF:"):
            a = parse_attrs(line)
            uri = next((l for l in lines[i + 1:] if l and not l.startswith("#")), None)
            variants.append({
                "bandwidth": int(a["BANDWIDTH"]) if a.get("BANDWIDTH", "").isdigit() else None,
                "averageBandwidth": int(a["AVERAGE-BANDWIDTH"]) if a.get("AVERAGE-BANDWIDTH", "").isdigit() else None,
                "resolution": a.get("RESOLUTION"),
                "frameRate": a.get("FRAME-RATE"),
                "codecs": a.get("CODECS"),
                "uri": uri,
            })
    rec["variants"] = variants
    rec["resolutions"] = sorted({v["resolution"] for v in variants if v["resolution"]}, key=lambda s: int(s.split("x")[0]) if s.split("x")[0].isdigit() else 0)
    rec["maxResolution"] = rec["resolutions"][-1] if rec["resolutions"] else None
    rec["codecs"] = sorted({v["codecs"] for v in variants if v["codecs"]})
    rec["encryption"] = re.findall(r"#EXT-X-(?:SESSION-)?KEY:(.*)", text) or None
    rec["mediaSequence"] = re.findall(r"#EXT-X-MEDIA-SEQUENCE:(\d+)", text)[:1] or None
    rec["targetDuration"] = re.findall(r"#EXT-X-TARGETDURATION:([\d.]+)", text)[:1] or None
    rec["playlistType"] = re.findall(r"#EXT-X-PLAYLIST-TYPE:([A-Z]+)", text)[:1] or None
    rec["hasLowLatencyParts"] = "#EXT-X-PART" in text
    rec["daiUrlPresent"] = "dai.google.com" in text or "ads." in text.lower()

    if deep:
        # Walk down the official playlist hierarchy (master → [nested playlist]* → media playlist → first segment).
        # Some broadcasters (e.g. ABC AU) return master playlists that point to other master playlists.
        try:
            def best_variant(text_body: str):
                ls = [l.strip() for l in text_body.splitlines()]
                vs = []
                for i, line in enumerate(ls):
                    if line.startswith("#EXT-X-STREAM-INF:"):
                        a = parse_attrs(line)
                        uri = next((l for l in ls[i + 1:] if l and not l.startswith("#")), None)
                        vs.append((int(a.get("BANDWIDTH", "0") or 0), uri))
                return max(vs, key=lambda x: x[0])[1] if vs else None

            def is_media(text_body: str) -> bool:
                return "#EXTINF" in text_body or "#EXT-X-TARGETDURATION" in text_body

            # Relative variant URIs resolve against the FINAL URL after redirects (e.g. ABC AU: page URL → 302 → /out/v1/<id>/index.m3u8).
            cur_url = rec.get("finalUrl") or url
            cur_text = text
            hops = []
            media = None
            seen_urls = {cur_url}
            for _depth in range(4):
                if is_media(cur_text):
                    media = (cur_url, cur_text)
                    break
                nxt = best_variant(cur_text)
                if not nxt:
                    break
                nxt_url = urljoin(cur_url, nxt)
                if nxt_url.split("?")[0] in seen_urls or nxt_url.split("?")[0] == url.split("?")[0]:
                    break
                seen_urls.add(nxt_url.split("?")[0])
                cur_url = nxt_url
                t0 = time.perf_counter()
                rr = client.get(cur_url, headers={"User-Agent": UA, "Accept": "*/*"})
                ttfb_h = time.perf_counter() - t0
                hops.append({
                    "url": cur_url, "host": urlsplit(cur_url).hostname, "status": rr.status_code,
                    "contentType": rr.headers.get("content-type"), "ttfbMs": round(ttfb_h * 1000), "bytes": len(rr.content),
                    "isMaster": "#EXT-X-STREAM-INF" in rr.text, "isMedia": is_media(rr.text),
                })
                if rr.status_code != 200:
                    break
                cur_text = rr.text
            rec["variantHops"] = hops
            if media:
                murl, mt = media
                rec["variantProbe"] = {
                    "url": murl, "host": urlsplit(murl).hostname,
                    "status": 200, "isMediaPlaylist": True,
                    "targetDuration": re.findall(r"#EXT-X-TARGETDURATION:([\d.]+)", mt)[:1] or None,
                    "mediaSequence": re.findall(r"#EXT-X-MEDIA-SEQUENCE:(\d+)", mt)[:1] or None,
                    "encryption": re.findall(r"#EXT-X-(?:SESSION-)?KEY:(.*)", mt) or None,
                    "mapPresent": "#EXT-X-MAP" in mt,
                    "segmentsListed": len(re.findall(r"^#EXTINF:", mt, flags=re.M)),
                }
                mlines = [l.strip() for l in mt.splitlines()]
                seg = next((l for l in mlines if l and not l.startswith("#")), None)
                if seg:
                    seg_url = urljoin(murl, seg)
                    r3 = client.get(seg_url, headers={"User-Agent": UA, "Range": "bytes=0-2047", "Accept": "*/*"})
                    rec["segmentProbe"] = {
                        "url": seg_url[:300], "status": r3.status_code, "contentType": r3.headers.get("content-type"),
                        "contentLengthHeader": r3.headers.get("content-length"), "receivedBytes": len(r3.content),
                        "firstBytesHex": r3.content[:8].hex(), "host": urlsplit(seg_url).hostname, "urlPath": urlsplit(seg_url).path[:90],
                    }
            else:
                rec["variantProbe"] = {"error": "media playlist not reached", "hops": len(hops)}
        except Exception as exc:  # noqa: BLE001
            rec["variantProbe"] = {"error": f"{type(exc).__name__}: {str(exc)[:160]}"}
    return rec


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--candidates", default=str(HERE / "candidates.json"))
    ap.add_argument("--out", default=str(ROOT / "fixtures" / "live_probe.json"))
    ap.add_argument("--deep", action="store_true", help="also GET best variant + first 2 KB of first segment")
    ap.add_argument("--only", nargs="*", help="candidate ids")
    args = ap.parse_args()
    cands = json.loads(Path(args.candidates).read_text(encoding="utf-8"))["candidates"]
    if args.only:
        cands = [c for c in cands if c["id"] in args.only]
    out = []
    with httpx.Client(timeout=httpx.Timeout(15.0, connect=10.0), follow_redirects=True, http2=False) as client:
        for c in cands:
            rec = probe_one(client, c, args.deep)
            out.append(rec)
            res = rec.get("maxResolution") or "-"
            err = rec.get("error")
            print(f"{rec['id']:<24} {rec.get('status', '-'):<4} {str(rec.get('contentType'))[:34]:<34} ttfb={rec.get('ttfbMs', '-')}ms maxres={res:<10} enc={'YES' if rec.get('encryption') else 'no'} {err or ''}", flush=True)
    doc = {"probedAt": now_iso(), "client": "httpx " + httpx.__version__, "method": "plain HTTPS GET of the public master playlist; no referer/user-agent spoofing, no geo bypass, no DRM circumvention", "results": out}
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    if args.deep:
        deep_path = Path(args.out)
        # keep master-only file from the first pass untouched when doing a deep pass
        dp = deep_path.with_name("live_probe_deep.json") if False else deep_path
    Path(args.out).write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {args.out}: {len(out)} results")
    return 0


if __name__ == "__main__":
    sys.exit(main())
