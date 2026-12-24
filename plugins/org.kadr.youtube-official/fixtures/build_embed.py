#!/usr/bin/env python3
"""Build ../embed.html from embed.template.html + fixtures/catalog.sample.json.

Deterministic: validate.py re-runs build_embed.render() and compares with embed.html.
Run:  python fixtures/build_embed.py
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
PLACEHOLDER = "/*__CATALOG_JSON__*/"


def render() -> str:
    catalog = json.loads((HERE / "catalog.sample.json").read_text(encoding="utf-8"))
    slim = {
        "schema": catalog["schema"],
        "source": {"fetchedAt": catalog["source"]["fetchedAt"]},
        "snapshot": catalog["snapshot"],
        "channels": [
            {"channelId": c["channelId"], "titleRu": c["titleRu"], "url": c["url"], "handle": c["handle"]}
            for c in catalog["channels"]
        ],
        "items": [
            {
                "id": i["id"],
                "title": i["title"],
                "channelId": i["channelId"],
                "thumbnail": i["thumbnail"],
                "publishedAt": i["publishedAt"],
                "durationSeconds": i["durationSeconds"],
            }
            for i in catalog["items"]
        ],
    }
    # Escape "</" so the JSON can never terminate the <script> element.
    blob = json.dumps(slim, ensure_ascii=False, indent=1).replace("</", "<\\/")
    template = (ROOT / "embed.template.html").read_text(encoding="utf-8")
    if PLACEHOLDER not in template:
        raise SystemExit("placeholder missing in embed.template.html")
    return template.replace(PLACEHOLDER, blob)


def main() -> int:
    out = ROOT / "embed.html"
    out.write_bytes(render().encode("utf-8"))
    print(f"wrote {out.name}: {out.stat().st_size} bytes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
