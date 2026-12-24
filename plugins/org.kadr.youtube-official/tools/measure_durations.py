#!/usr/bin/env python3
"""Measure official video durations through the YouTube IFrame Player API.

This is a research/fixture tool, NOT part of the plugin runtime.  It only asks
the *official embedded player* for ``player.getDuration()`` (a documented
public method of the IFrame Player API) for an explicit list of video ids that
already belong to allowlisted channels.  It does not read YouTube HTML, does
not download media and does not inspect player internals.

Usage:
    python tools/measure_durations.py --ids fixtures/video_ids.txt --out fixtures/durations.measured.json

Requires: Python 3 + Playwright with a local Edge/Chromium (development only).
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

PAGE = """<!doctype html><html><head><meta charset="utf-8"><title>duration probe</title></head>
<body><div id="player"></div>
<script src="https://www.youtube.com/iframe_api"></script>
<script>
const pending = new Map();
const failures = new Map();
function onYouTubeIframeAPIReady() { window.__ytReady = true; }
function probe(videoId) {
  return new Promise((resolve) => {
    const host = document.createElement('div');
    host.id = 'host-' + videoId;
    document.getElementById('player').appendChild(host);
    let done = false;
    const finish = (value) => {
      if (done) return; done = true;
      pending.delete(videoId);
      setTimeout(() => { try { player.destroy(); } catch (e) {} host.remove(); }, 50);
      resolve(value);
    };
    let player;
    try {
      player = new YT.Player(host.id, {
        width: 480, height: 270, videoId,
        playerVars: { rel: 0, autoplay: 0, controls: 0, origin: window.location.origin },
        events: {
          onReady: (ev) => { setTimeout(() => finish({ok: true, seconds: ev.target.getDuration()}), 1500); },
          onError: (ev) => finish({ok: false, errorCode: ev.data}),
        },
      });
    } catch (e) { finish({ok: false, errorCode: 'exception:' + String(e)}); }
    pending.set(videoId, player);
    setTimeout(() => finish({ok: false, errorCode: 'timeout'}), 18000);
  });
}
</script></body></html>"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ids", required=True, help="file with one video id per line")
    ap.add_argument("--out", required=True)
    ap.add_argument("--limit", type=int, default=0)
    args = ap.parse_args()

    from playwright.sync_api import sync_playwright

    ids = [line.strip() for line in Path(args.ids).read_text(encoding="utf-8-sig").splitlines() if line.strip() and not line.startswith("#")]
    if args.limit:
        ids = ids[: args.limit]

    results = {}
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        ctx = browser.new_context(locale="ru-RU", viewport={"width": 1280, "height": 800})
        page = ctx.new_page()
        page.on("dialog", lambda d: d.dismiss())
        # A local http origin is needed so the player gets a valid Referer/origin.
        page.route("http://probe.kadr.invalid/", lambda route: route.fulfill(status=200, content_type="text/html; charset=utf-8", body=PAGE))
        page.goto("http://probe.kadr.invalid/")
        try:
            page.wait_for_function("window.__ytReady === true || window.YT && window.YT.Player", timeout=20000)
        except Exception as exc:  # noqa: BLE001
            print("iframe_api did not load:", str(exc).splitlines()[0], file=sys.stderr)
        for vid in ids:
            try:
                res = page.evaluate("(id) => probe(id)", vid)
            except Exception as exc:  # noqa: BLE001
                res = {"ok": False, "errorCode": "evaluate:" + str(exc).splitlines()[0][:120]}
            res["measuredAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
            results[vid] = res
            print(vid, res, flush=True)
        browser.close()
    out = {"method": "YouTube IFrame Player API getDuration()", "measuredAt": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"), "results": results}
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
