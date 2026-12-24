#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Build fixtures/channels.json from the live probe + curated broadcaster metadata.

Inputs:
  fixtures/live_probe.json, fixtures/live_probe_deep.json  (tools/probe_hls.py, plain HTTPS GET, 2026-12-22)
  metadata in this file (official pages / terms URLs read on 2026-12-22)
Output:
  fixtures/channels.json
Run:  python tools/build_channels.py
"""
from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
FIX = ROOT / "fixtures"
CHECK_DATE = "2026-12-22"

BROADCASTERS = {
    "dw": {
        "name": "Deutsche Welle (DW)",
        "nameRu": "Дойче Велле (DW)",
        "iso": "DE",
        "kind": "international public broadcaster (федеральный общественный медиасервис ФРГ)",
        "officialPage": "https://www.dw.com/en/live-tv/channel-english",
        "termsUrl": "https://corporate.dw.com/en/general-terms-and-conditions/a-878547",
        "termsExtraUrls": ["https://corporate.dw.com/en/free-use-of-dw-content/a-77069962"],
        "termsStatus": "read",
        "termsSummary": "General T&Cs: «The content of this site is strictly for private use… prohibited without the prior permission of Deutsche Welle» (воспроизведение, показ, публикация, электронная обработка). «Using DW content»: linking/embedding разрешены, если контент берётся непосредственно с официального сайта/канала, не изменён и используется официальный embed; «Private use is permitted» при исключительно частном, непубличном, некоммерческом использовании. Прямого письменного разрешения на воспроизведение HLS-потока в стороннем плеере нет.",
        "rightsBasis": "Вещатель сам публикует бесплатный линейный эфир и указывает URL HLS-потока в HTML официальной страницы Live TV. KADR — частный некоммерческий просмотр без записи, ретрансляции и изменений; реклама/брендирование DW не вырезаются.",
    },
    "france24": {
        "name": "France 24 (France Médias Monde)",
        "nameRu": "France 24 (France Médias Monde)",
        "iso": "FR",
        "kind": "international news broadcaster (административно под France Médias Monde, французский общественный медиахолдинг; вещание в т.ч. на английском)",
        "officialPage": "https://www.france24.com/en/live",
        "termsUrl": "https://www.france24.com/en/terms-of-use",
        "termsExtraUrls": [],
        "termsStatus": "not-read-http-403-from-test-network",
        "termsSummary": "ToS существуют (france24.com/en/terms-of-use — General Terms of Use, France Médias Monde; URL подтверждён поисковой выдачей), но текст нашего сетевого доступа не получил: curl с тестовой машины → HTTP 403 (бот-защита). Полный текст юристом не прочитан; страница /en/live в headless-Edge открылась с заголовком «Watch France 24 English Live».",
        "rightsBasis": "Вещатель публикует бесплатный прямой эфир на собственном домене live.france24.com (первый хост HLS — сам France 24). Официальная страница живого эфира существует и рендерится, но URL потока из её DOM нам получить не удалось. ToS не прочитаны до конца — статус пилота условный до юридического ревью.",
    },
    "nhk": {
        "name": "NHK World-Japan (NHK)",
        "nameRu": "NHK World-Japan (Япония)",
        "iso": "JP",
        "kind": "international service of NHK, Japan's public media organization (общественный вещатель Японии)",
        "officialPage": "https://www3.nhk.or.jp/nhkworld/en/live_tv/",
        "termsUrl": "https://www3.nhk.or.jp/nhkworld/en/terms/",
        "termsExtraUrls": [],
        "termsStatus": "read-partial",
        "termsSummary": "NHK WORLD-JAPAN — бесплатный международный канал NHK (официальное описание сервиса); «NHK ONLINE SERVICES TERMS OF USE» (EN translated, 200) регулируют пользование сервисами NHK, запрещают подмену/автоматизированный доступ и т.п.; прямого разрешения на воспроизведение HLS в стороннем плеере текст не содержит. Читали выборочные статьи (Article 8 Prohibitions и др.) через HTML-извлечение.",
        "rightsBasis": "Поток отдаётся с официального домена вещателя nhkworld.jp (masterpl.hls.nhkworld.jp → media-tyo.hls.nhkworld.jp). Страница официального эфира в нашей среде не отрендерилась (ERR_HTTP2_PROTOCOL_ERROR в headless-Edge; curl получил редирект 301 на /live_tv/), поэтому URL взят из индекса iptv-org и проверен живой пробой. Нет Access-Control-Allow-Origin: воспроизведение из браузерного плеера на другом origin может быть заблокировано CORS.",
    },
    "skynews": {
        "name": "Sky News (Sky UK)",
        "nameRu": "Sky News (Великобритания)",
        "iso": "GB",
        "kind": "commercial free-to-air news broadcaster (новостной канал, бесплатный прямой эфир на сайте)",
        "officialPage": "https://news.sky.com/watch-live",
        "termsUrl": "https://www.sky.com/help/articles/terms-and-conditions",
        "termsExtraUrls": ["https://news.sky.com/watch-live"],
        "termsStatus": "terms-page-404; live-page-only",
        "termsSummary": "Страница общих условий sky.com, на которую мы рассчитывали, вернула 404; страница watch-live (200) содержит описание «Watch Sky News Live: Watch or listen ... You need javascript enabled to view this content» и сам URL fast-фида, но условий о стороннем плеере не содержит. Условия Sky/Sky News для этой сети не прочитаны [U].",
        "rightsBasis": "Вещатель сам публикует бесплатный эфир на news.sky.com/watch-live через JavaScript-плеер; URL fast-фида найден в HTML официальной страницы. Прямого разрешения на сторонний плеер в прочитанных материалах нет; реклама и брендирование Sky News не вырезаются.",
    },
    "abcau": {
        "name": "ABC News (Australian Broadcasting Corporation)",
        "nameRu": "ABC News (Австралия)",
        "iso": "AU",
        "kind": "national public broadcaster (общественный вещатель Австралии)",
        "officialPage": "https://www.abc.net.au/news/newschannel/",
        "termsUrl": "https://about.abc.net.au/terms-of-use/",
        "termsExtraUrls": ["https://www.abc.net.au/news/newschannel/"],
        "termsStatus": "read",
        "termsSummary": "ABC Online Services Terms of Use §4 «Use of ABC Content»: «ABC Content is provided for your personal, non-commercial use only. Unless specifically noted in the House Rules… you may not otherwise reproduce, republish, modify, adapt, translate, prepare derivative works from, reverse engineer or disassemble ABC Content, without obtaining the ABC's prior written permission.» Личный некоммерческий просмотр допускается; письменного разрешения на сторонний плеер нет.",
        "rightsBasis": "ABC публикует бесплатный прямой эфир ABC News Channel на своей странице; URL HLS найден в HTML официальной страницы (Akamai CDN, 302 на актуальный stream ID, открытый MSE-HLS без ключей). KADR не воспроизводит, не перепаковывает и не ретранслирует контент ABC; личный некоммерческий просмотр.",
    },
}

# Какие потоки входят в пилот. masterUrl — ровно та строка, что проверена пробой.
PILOT = [
    {"id": "kadr.dw-en", "broadcaster": "dw", "feed": "English", "name": "DW English", "hls": "dw-en", "epg": None,
     "publicationEvidence": "hls-url-in-official-page-html",
     "publicationNote": "regex по HTML https://www.dw.com/en/live-tv/channel-english → https://dwamdstream102.akamaized.net/hls/live/2015525/dwstream102/master.m3u8 (эфир бесплатный, без регистрации на странице)."},
    {"id": "kadr.dw-ru", "broadcaster": "dw", "feed": "Russian", "name": "DW на русском", "hls": "dw-ru", "epg": None,
     "publicationEvidence": "hls-url-in-official-page-html",
     "publicationNote": "regex по HTML https://www.dw.com/ru/live-tv/channel-russian (HTTP 200) → https://dwamdstream110.akamaized.net/hls/live/2017971/dwstream110/master.m3u8."},
    {"id": "kadr.dw-es", "broadcaster": "dw", "feed": "Espanol", "name": "DW Español", "hls": "dw-es", "epg": None,
     "publicationEvidence": "hls-url-in-official-page-html",
     "publicationNote": "regex по HTML https://www.dw.com/es/live-tv/channel-spanish (HTTP 200) → https://dwamdstream104.akamaized.net/hls/live/2015530/dwstream104/master.m3u8."},
    {"id": "kadr.dw-ar", "broadcaster": "dw", "feed": "Arabic", "name": "DW عربية", "hls": "dw-ar", "epg": None,
     "publicationEvidence": "hls-url-in-official-page-html",
     "publicationNote": "regex по HTML https://www.dw.com/ar/live-tv/channel-arabic (HTTP 200) → https://dwamdstream103.akamaized.net/hls/live/2015526/dwstream103/master.m3u8."},
    {"id": "kadr.france24-en", "broadcaster": "france24", "feed": "English", "name": "France 24 English", "hls": "france24-en", "epg": None,
     "publicationEvidence": "first-party-domain; official page exists; URL from index",
     "publicationNote": "URL из индекса iptv-org (channel France24.fr, feed English); хост live.france24.com — собственный домен France Médias Monde. Официальная страница https://www.france24.com/en/live открылась в headless-Edge («Watch France 24 English Live»), но m3u8 в сетевых запросах и HTML не появился (плеер не стартовал без пользовательского действия/куки); curl → 403."},
    {"id": "kadr.nhk-world", "broadcaster": "nhk", "feed": "SD", "name": "NHK WORLD-JAPAN", "hls": "nhk-world", "epg": None,
     "publicationEvidence": "official-broadcaster-domain; URL from index",
     "publicationNote": "URL из iptv-org (NHKWorldJapan.jp): https://masterpl.hls.nhkworld.jp/hls/w/live/smarttv.m3u8 → в мастере вариант media-tyo.hls.nhkworld.jp. Оба хоста — домен вещателя nhkworld.jp. Официальная страница живота эфира в нашей среде не отрендерилась."},
    {"id": "kadr.skynews", "broadcaster": "skynews", "feed": "fast", "name": "Sky News (UK)", "hls": "skynews-fast", "epg": None,
     "publicationEvidence": "hls-url-in-official-page-html",
     "publicationNote": "regex по HTML https://news.sky.com/watch-live (200) → https://linear901-oo-hls0-prd-gtm.delivery.skycdp.com/17501/sde-fast-skynews/master.m3u8 (fast-фид, без рекламного query; в том же HTML есть prod-gb-lin-skynews-hls-25-web URL с ads.cdn/ads.csid — предпочитаем fast, чтобы не терять рекламные параметры)."},
    {"id": "kadr.abc-au", "broadcaster": "abcau", "feed": "ABC News Channel", "name": "ABC News (Australia) — News Channel", "hls": "abc-au", "epg": None,
     "publicationEvidence": "hls-url-in-official-page-html",
     "publicationNote": "regex по HTML https://www.abc.net.au/news/newschannel/ (200) → https://abc-news-dmd-streams-1.akamaized.net/out/v1/abc83881886746b0802dc3e7ca2bc792/index.m3u8; живой GET → 302 Location /out/v1/701126012d044971b3fa89406a440133/index.m3u8 (актуальный stream ID, совпадает с индексом iptv-org)."},
]

# Кандидаты, проверенные живьём, но НЕ включённые в пилот (всего 23 строки пробы → 8 в пилоте + 15 вне).
CANDIDATE_NOTES = {
    "dw-de": ("deferred", "Поток 200/1080p (dwamdstream101…), но официальная страница /de/live-tv/channel-german на 22.12.2026 вернула 404; публикация на официальной странице не подтверждена. URL только из индекса."),
    "france24-fr": ("verified-not-in-pilot", "Поток 200, 10 сегментов/плейлист, без шифрования; тот же вещатель France 24 уже в пилоте (EN). Французский/арабский фиды доступны для расширения после ревью."),
    "france24-ar": ("verified-not-in-pilot", "Поток 200, без шифрования; см. france24-fr."),
    "nhk-world-tyo": ("duplicate", "Альтернативный edge (Токио) того же канала NHK World-Japan, 720p; выбранный мастер уже указывает на media-tyo.hls.nhkworld.jp."),
    "nhk-world-osa": ("duplicate", "Альтернативный edge (Осака), 720p; НЕ входит в allowlist хостов пилота (мастер на него не ссылается)."),
    "euronews-en": ("deferred", "Поток 200/720p, но официальная страница euronews.com/live в headless-Edge играет эфир через сторонний Dailymotion-embed (dmxleo/cdndirector.dailymotion.com), а не через собственный URL; ToS: personal, non-commercial home use, без redistribution/retransmission. Нет подтверждения публикации HLS на официальной странице."),
    "aljazeera-en": ("rejected", "Домен live-hls-web-aje.getaj.net не резолвится (DNS 11001) — URL из индекса неработоспособен."),
    "aljazeera-en-apps": ("deferred", "Поток 200/1080p (getaj.net), но на aljazeera.com/live официальный плеер не отдал m3u8 при нашем заходе, URL не найден в HTML; ToS — personal, non-commercial use, запрет reproduction/distribution без письменного разрешения."),
    "alarabiya-en": ("deferred", "Поток 200/1080p; страница english.alarabiya.net/live-tv → 403 (бот-защита), официальность страницы не проверялась; только индекс."),
    "bloomberg-eu": ("deferred", "Поток 200/720p, master на www.bloomberg.com редиректит на сторонние Akamai/Fastly хосты; страница bloomberg.com/live/us → 403 «Are you a robot?»; усложнённая рекламная/DAI-доставка; ToS не читали до конца."),
    "bloomberg-us": ("deferred", "То же, что bloomberg-eu."),
    "cgtn-en": ("deferred", "Поток 200/1080p (english-livebkali.cgtn.com), но URL не найден в HTML cgtn.com/tv и не наблюдался в сети при заходе; ToS: «personal, non-commercial use», запрет data mining/robots/копирования для третьих лиц. Только индекс."),
    "arirang-1": ("deferred", "Поток 200/1080p, но URL не найден в HTML arirang.com/live и не наблюдался в сети; официальность фида на странице не подтверждена."),
    "trtworld": ("rejected", "Поток 200 (TV-trtworld.medya.trt.com.tr виден в сети на trtworld.com/live), но ToS (trtworld.com/terms) прямо ограничивает использование контента сайта: «may not be used for commercial or personal purposes and without providing reference»; воспроизведение в стороннем плеере не разрешено. Исключён."),
    "cbs247": ("deferred", "Поток 200/1080p; URL найден в HTML cbsnews.com/live, но цепочка — рекламная SSAI-доставка (в HTML фигурирует dai.google.com, Google Ad Manager); ToS не читали; вещатель не входит в выбранный список пилота."),
}


def main() -> int:
    master = json.loads((FIX / "live_probe.json").read_text(encoding="utf-8"))
    deep = json.loads((FIX / "live_probe_deep.json").read_text(encoding="utf-8"))
    m_by = {r["id"]: r for r in master["results"]}
    d_by = {r["id"]: r for r in deep["results"]}

    def media_facts(rid: str) -> dict:
        m, d = m_by[rid], d_by[rid]
        vp = d.get("variantProbe") or {}
        sp = d.get("segmentProbe") or {}
        enc = vp.get("encryption") or []
        enc_state = "NONE" if (m.get("encryption") is None and not any("METHOD=NONE" not in x and "METHOD=AES" in x for x in enc)) else "PRESENT"
        if any(("AES" in x or "SAMPLE-AES" in x) for x in enc):
            enc_state = "AES-ENCRYPTED"
        return {
            "masterUrl": m["url"],
            "masterHost": m["host"],
            "finalHost": m.get("finalHost"),
            "redirectLocations": m.get("redirectLocations") or [],
            "hlsMasterPlaylist": bool(m.get("masterPlaylist")),
            "variantsListed": len(m.get("variants") or []),
            "resolutions": m.get("resolutions") or [],
            "maxResolution": m.get("maxResolution"),
            "codecs": m.get("codecs") or [],
            "mediaPlaylistHost": vp.get("host"),
            "targetDurationSecs": (vp.get("targetDuration") or [None])[0],
            "mediaPlaylistEncryption": enc_state,
            "segmentContentType": sp.get("contentType"),
            "container": "fMP4 (media: video/mp4, init 0x00000018…styp)" if (sp.get("firstBytesHex") or "").startswith("00000018") else ("MPEG-TS (0x47 sync byte)" if (sp.get("firstBytesHex") or "").startswith("47") else "unknown"),
            "accessControlAllowOrigin": m.get("accessControlAllowOrigin"),
        }

    def probe_facts(rid: str) -> dict:
        m, d = m_by[rid], d_by[rid]
        sp = d.get("segmentProbe") or {}
        return {
            "probedAtUtc": m["probedAt"],
            "masterStatus": m.get("status"),
            "masterContentType": m.get("contentType"),
            "masterTtfbMs": m.get("ttfbMs"),
            "masterBytes": m.get("bytes"),
            "segmentStatus": sp.get("status"),
            "segmentContentType": sp.get("contentType"),
            "segmentFirstBytesHex": sp.get("firstBytesHex"),
            "segmentReceivedBytes": sp.get("receivedBytes"),
            "probeRegion": "DE/EU (тестовая машина; egress-регион не проверялся отдельно)",
        }

    pilot_out, pilot_ids = [], set()
    hosts_master, hosts_segment = [], []
    for p in PILOT:
        rid = p["hls"]
        b = BROADCASTERS[p["broadcaster"]]
        pilot_ids.add(rid)
        f, pf = media_facts(rid), probe_facts(rid)
        assert pf["masterStatus"] == 200 and pf["segmentStatus"] == 206, rid
        for h in (f["masterHost"], f["finalHost"], f["mediaPlaylistHost"]):
            if h and h not in hosts_master:
                hosts_master.append(h)
        seg_host = None
        d = d_by[rid]
        seg_host = (d.get("segmentProbe") or {}).get("host")
        if seg_host and seg_host not in hosts_segment:
            hosts_segment.append(seg_host)
        cid = p["id"]
        pilot_out.append({
            "id": cid,
            "xmltvId": cid,
            "name": p["name"],
            "broadcaster": b["name"],
            "broadcasterRu": b["nameRu"],
            "iso": b["iso"],
            "broadcasterKind": b["kind"],
            "language": {"English": "en", "Russian": "ru", "Espanol": "es", "Arabic": "ar", "SD": "en", "fast": "en", "ABC News Channel": "en"}.get(p["feed"], p["feed"].lower()),
            "feed": p["feed"],
            "officialPage": b["officialPage"],
            "termsUrl": b["termsUrl"],
            "termsExtraUrls": b["termsExtraUrls"],
            "termsStatus": b["termsStatus"],
            "termsSummary": b["termsSummary"],
            "rightsBasis": b["rightsBasis"],
            "publicationEvidence": p["publicationEvidence"],
            "publicationNote": p["publicationNote"],
            "inPilot": True,
            "drm": False,
            "drmNote": "Ни мастер, ни медиа-плейлист не содержат #EXT-X-KEY с AES/SAMPLE-AES; сегменты открытые (GET Range 0-2047 → 206). Обхода шифрования/DRM нет.",
            "hls": f,
            "probe": pf,
            "epg": {
                "xmltvUrl": None,
                "status": "none",
                "note": "Проверенного программного XMLTV-фида для этого канала нет: iptv-org guides — только агрегированные ссылки на сторонние телегиды, i.mjh.nz содержит канал без программ (0 programmes) либо не содержит. Расписание не выдумывается; UI показывает «Программа передач недоступна».",
            },
            "verifiedAt": CHECK_DATE,
        })

    candidates_out = []
    for rid, m in m_by.items():
        d = d_by[rid]
        if rid in pilot_ids:
            continue
        status, reason = CANDIDATE_NOTES.get(rid, ("not-assessed", "Нет решения."))
        vp = d.get("variantProbe") or {}
        sp = d.get("segmentProbe") or {}
        candidates_out.append({
            "probeId": rid,
            "broadcaster": m["label"],
            "masterUrl": m["url"],
            "status": status,
            "reason": reason,
            "masterStatus": m.get("status"),
            "masterContentType": m.get("contentType"),
            "masterTtfbMs": m.get("ttfbMs"),
            "maxResolution": m.get("maxResolution"),
            "resolutions": m.get("resolutions") or [],
            "mediaPlaylistStatus": vp.get("status"),
            "segmentStatus": sp.get("status"),
            "segmentContentType": sp.get("contentType"),
            "error": m.get("error"),
        })

    manifest = json.loads((ROOT / "kadr.plugin.json").read_text(encoding="utf-8")) if (ROOT / "kadr.plugin.json").exists() else None
    doc = {
        "schema": "kadr.iptv-public.channels.v1",
        "generatedBy": "tools/build_channels.py",
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "checkedAt": CHECK_DATE,
        "policy": "Узкий opt-in пилот: только бесплатные линейные эфиры, которые вещатель сам публикует для свободного просмотра на своём сайте/официальном домене. Не iptv-org-плейлист; iptv-org использован только как индекс-подсказка. Лицензия iptv-org (CC0/Unlicense) не является лицензией на контент. Нет DRM-обхода, нет подмены Referer/User-Agent, нет вырезания рекламы/логотипов, нет ретрансляции.",
        "legalStatus": "Пилот НЕ является verified для реестра: письменного разрешения на воспроизведение HLS в стороннем плеере ни один вещатель не дал; у DW/ABC личный некоммерческий просмотр прямо допускается, у France 24/Sky News условия не прочитаны полностью, у NHK прочитаны частично. Плагин поставляется disabled by default и как community-кандидат до юридического ревью (policy_check official_api требует verified_hosts из подписанной записи).",
        "plugin": {"id": "org.kadr.iptv-public", "kinds": ["source-provider"], "source_kind": "official_api", "defaultEnabled": False, "separateChannel": "live", "notMixedWithVod": True},
        "counts": {"pilotChannels": len(pilot_out), "pilotBroadcasters": len({c["broadcaster"] for c in pilot_out}), "pilotLanguages": len({c["language"] for c in pilot_out}), "probedCandidates": len(m_by), "pilotMasterHosts": len(hosts_master), "pilotSegmentHosts": len(hosts_segment)},
        "verifiedHosts": {"masterAndRedirect": hosts_master, "segment": hosts_segment, "all": sorted(set(hosts_master) | set(hosts_segment))},
        "epg": {
            "verifiedXmltvFeeds": 0,
            "policy": "EPG подключается только для канала, у которого найден официальный XMLTV-фид (собственный домен вещателя) или письменно подтверждённый фид; ни один из 5 вещателей пилота такого фида на 22.12.2026 не предоставил. iptv-org/epg — набор grabber-скриптов для сторонних телегидов (sky.com, guidatv.sky.it, aljazeera.com и др.), не официальный EPG вещателей и не разрешение на перепубликацию расписания; i.mjh.nz — независимый агрегатор (ETag есть: NZ d1e0db18…, AU 3ad752ce…; If-None-Match в нашей пробе вернул 200, не 304).",
            "sampleFixture": "fixtures/epg.sample.xml",
            "sampleFixtureNote": "Синтетический пример XMLTV (не реальное расписание) для UI-тестов; id каналов = xmltvId из этого файла; в шапке файла стоит пометка SYNTHETIC / NOT A REAL BROADCAST SCHEDULE.",
            "hostContract": "Когда фид появится: GET с If-None-Match: <etag> / If-Modified-Since; хранить ETag, Last-Modified, max-age и тело в KV (сжато/лимит 32 МБ); 304 → взять из кэша; 200 → заменить; TTL-fallback 30 мин; таймаут 10 с; никакого парсинга HTML телегидов.",
        },
        "pilot": pilot_out,
        "candidates": candidates_out,
    }
    (FIX / "channels.json").write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote channels.json: pilot={len(pilot_out)} broadcasters={doc['counts']['pilotBroadcasters']} candidates={len(candidates_out)} hosts={len(doc['verifiedHosts']['all'])}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
