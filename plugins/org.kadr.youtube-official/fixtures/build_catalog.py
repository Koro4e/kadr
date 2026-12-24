#!/usr/bin/env python3
"""Build fixtures/catalog.sample.json from official upstream snapshots.

Inputs (all already in fixtures/upstream/):
  * atom-<slug>.xml      — verbatim YouTube Atom feeds (official YouTube endpoint
                           https://www.youtube.com/feeds/videos.xml?channel_id=…), fetched 2026-12-22.
  * durations.measured.json — durations returned by the official IFrame Player API
                           (getDuration), measured 2026-12-22. NOT taken from watch-page HTML.

Output: fixtures/catalog.sample.json — offline snapshot in the shape the KADR host
should hand to the UI after calling YouTube Data API v3 (see ../README.md).

Run:  python fixtures/build_catalog.py
"""
from __future__ import annotations

import json
import re
import sys
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
UPSTREAM = HERE / "upstream"
NS = {"a": "http://www.w3.org/2005/Atom", "yt": "http://www.youtube.com/xml/schemas/2015", "m": "http://search.yahoo.com/mrss/"}

# Order matters only for presentation; channel identity is channelId.
CHANNELS = [
    {
        "slug": "mosfilm",
        "channelId": "UCEK3tT7DcfWGWJpNEDBdWog",
        "handle": "@MosfilmRuOfficial",
        "title": "Киноконцерн «Мосфильм»",
        "owner": "ФГУП «Киноконцерн „Мосфильм“» (правообладатель студийной коллекции)",
        "url": "https://www.youtube.com/channel/UCEK3tT7DcfWGWJpNEDBdWog",
        "officialSite": "https://www.mosfilm.ru/",
        "evidence": "mosfilm.ru → футер «Соцсети» → YouTube: https://www.youtube.com/user/mosfilm; эта legacy-ссылка отдаёт страницу с externalId UCEK3tT7DcfWGWJpNEDBdWog и canonicalBaseUrl /@MosfilmRuOfficial. Совпадает с og:url страницы канала и <yt:channelId> официальной ленты.",
        "status": "active",
        "verifiedAt": "2026-12-22",
    },
    {
        "slug": "gosfilmofond",
        "channelId": "UCI0vmWwhBJL43NDhGyLiT4Q",
        "handle": "@gosfilmofond_rf",
        "title": "Госфильмофонд России",
        "owner": "ФГБУК «Госфильмофонд России» (государственный киноархив)",
        "url": "https://www.youtube.com/channel/UCI0vmWwhBJL43NDhGyLiT4Q",
        "officialSite": "https://gosfilmofond.ru/",
        "evidence": "gosfilmofond.ru → футер → YouTube-иконка ведёт на /channel/UCI0vmWwhBJL43NDhGyLiT4Q. Новость сайта от 31.03.2020 «Мультфильмы онлайн на YouTube-канале Госфильмофонда России» ссылается на тот же канал. Совпадает с og:url страницы канала и <yt:channelId> ленты.",
        "status": "active",
        "verifiedAt": "2026-12-22",
    },
]

# Кандидаты, которые проверены, но сознательно НЕ включены в allowlist MVP (см. docs/research/youtube-official-channels.md).
DEFERRED = [
    {
        "slug": "diafilm",
        "channelId": "UCScACCeknTggPjw8DfMZ4dQ",
        "handle": "@ДиафильмыГосфильмофондаРоссии",
        "title": "Диафильмы Госфильмофонда России",
        "url": "https://www.youtube.com/channel/UCScACCeknTggPjw8DfMZ4dQ",
        "evidence": "Новость gosfilmofond.ru от 31.03.2020 «Мультфильмы онлайн на YouTube-канале Госфильмофонда России» содержит ссылку на /channel/UCScACCeknTggPjw8DfMZ4dQ рядом с плейлистом. На дату проверки (22.12.2026) ссылка на сайте закомментирована в HTML и не видна посетителям; в официальной ленте 15 роликов, последний — 2020-02-12.",
        "decision": "deferred",
        "reason": "Ссылка с официального сайта снята/закомментирована; канал не обновляется с февраля 2020; контент — диафильмы (диапозитивы), а не фильмы. Официальная лента сохранена в fixtures/upstream/atom-diafilm.xml как доказательство проверки, но в каталог и allowlist MVP не входит. Возврат — только после повторной верификации владельцем KADR.",
    },
]
ALLOWED = {c["channelId"] for c in CHANNELS}


def iso_duration(seconds: int) -> str:
    h, rem = divmod(int(seconds), 3600)
    m, s = divmod(rem, 60)
    out = "PT"
    if h:
        out += f"{h}H"
    if m:
        out += f"{m}M"
    if s or out == "PT":
        out += f"{s}S"
    return out


def utc_z(stamp: str) -> str:
    dt = datetime.fromisoformat(stamp.replace("Z", "+00:00")).astimezone(timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def main() -> int:
    measured_doc = json.loads((UPSTREAM / "durations.measured.json").read_text(encoding="utf-8"))
    measured = measured_doc["results"]
    channels_out, items_out, excluded = [], [], []
    snapshot_times = []
    for ch in CHANNELS:
        root = ET.parse(UPSTREAM / f"atom-{ch['slug']}.xml").getroot()
        feed_channel = "UC" + root.findtext("yt:channelId", namespaces=NS, default="")
        feed_title = root.findtext("a:title", namespaces=NS, default="")
        feed_url = root.find("a:link[@rel='alternate']", NS).attrib["href"]
        if feed_channel != ch["channelId"] or feed_url != ch["url"]:
            raise SystemExit(f"feed mismatch for {ch['slug']}: {feed_channel} {feed_url}")
        channels_out.append({
            "channelId": ch["channelId"],
            "title": feed_title,
            "titleRu": ch["title"],
            "owner": ch["owner"],
            "handle": ch["handle"],
            "url": ch["url"],
            "uploadsPlaylistId": "UU" + ch["channelId"][2:],
            "officialSite": ch["officialSite"],
            "evidence": ch["evidence"],
            "status": ch["status"],
            "verifiedAt": ch["verifiedAt"],
            "feedPublishedAt": utc_z(root.findtext("a:published", namespaces=NS)),
        })
        for e in root.findall("a:entry", NS):
            vid = e.findtext("yt:videoId", namespaces=NS)
            e_channel = e.findtext("yt:channelId", namespaces=NS)
            if e_channel != ch["channelId"]:
                raise SystemExit(f"entry {vid} carries foreign channel {e_channel}")
            title = e.findtext("a:title", namespaces=NS)
            published = utc_z(e.findtext("a:published", namespaces=NS))
            updated = utc_z(e.findtext("a:updated", namespaces=NS))
            thumb = e.find("m:group/m:thumbnail", NS).attrib
            m = measured.get(vid, {})
            secs = m.get("seconds") if m.get("ok") else None
            is_short = ("#shorts" in title.lower()) or (secs == 0)
            rec = {
                "id": vid,
                "title": title,
                "channelId": ch["channelId"],
                "channelTitle": feed_title,
                "thumbnail": f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                "feedThumbnail": thumb["url"],
                "publishedAt": published,
                "updatedAt": updated,
                "duration": iso_duration(secs) if secs else None,
                "durationSeconds": secs,
                "thumbnailWidth": int(thumb.get("width", 0)),
                "thumbnailHeight": int(thumb.get("height", 0)),
                "url": f"https://www.youtube.com/watch?v={vid}",
                "embedUrl": f"https://www.youtube-nocookie.com/embed/{vid}?rel=0&enablejsapi=0&origin={{origin}}",
            }
            if is_short:
                excluded.append({"id": vid, "channelId": ch["channelId"], "reason": "shorts (вертикальный ролик, getDuration=0) — не включается в VOD-каталог"})
            elif secs is None:
                excluded.append({"id": vid, "channelId": ch["channelId"], "reason": "длительность не измерена официальным плеером"})
            else:
                items_out.append(rec)
            snapshot_times.append(updated)
    items_out.sort(key=lambda r: r["publishedAt"], reverse=True)
    doc = {
        "schema": "kadr.youtube-official.catalog.v1",
        "kind": "catalog-snapshot",
        "note": "Офлайн-снимок для разработки/тестов и для офлайн-демо (embed.html). Не является ответом YouTube Data API: в продакшене каталог наполняется только через Data API v3 с ключом пользователя. Тайтлы и ссылки принадлежат правообладателям (YouTube · официальный канал).",
        "source": {
            "catalogUpstream": "https://www.googleapis.com/youtube/v3/{channels,playlistItems,videos}.list",
            "snapshotFeeds": "https://www.youtube.com/feeds/videos.xml?channel_id=<channelId> (официальные Atom-ленты YouTube; сохранены дословно в fixtures/upstream/)",
            "durations": "YouTube IFrame Player API getDuration(), замерено 22.12.2026 (fixtures/upstream/durations.measured.json)",
            "fetchedAt": "2026-12-22",
            "measuredDuration": measured_doc["method"],
            "measuredAt": measured_doc["measuredAt"],
            "regionOfMeasurement": "DE/EU (тестовая машина, network egress) — доступность из других регионов не проверялась",
            "notFromHtmlScraping": "Ни заголовки, ни длительности не брались из HTML watch-страниц.",
            "thumbnailNote": "В ленте YouTube превью отдаются с i3.ytimg.com; в снимке URL нормализован на хост из allowlist — https://i.ytimg.com/vi/<id>/hqdefault.jpg (22.12.2026: 200, image/jpeg, 13920 Б). Исходный URL ленты сохранён в feedThumbnail.",
        },
        "snapshot": {"channels": len(channels_out), "videos": len(items_out), "excludedShortsOrUnmeasured": len(excluded)},
        "deferredChannels": [{k: v for k, v in d.items() if k != "slug"} for d in DEFERRED],
        "channels": channels_out,
        "items": items_out,
        "excluded": excluded,
    }
    out = HERE / "catalog.sample.json"
    out.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {out.name}: channels={len(channels_out)} videos={len(items_out)} excluded={len(excluded)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
