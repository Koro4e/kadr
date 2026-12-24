#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""KADR · org.kadr.youtube.official — офлайн-валидатор пакета (task-57).

Запуск:  python plugins/org.kadr.youtube-official/validate.py [--json]
Код выхода 0 — все проверки прошли; 1 — есть провалы. Сеть не используется.

Что проверяется:
  1. allowlist: формат channelId, активные/отложенные каналы, соответствие манифесту и фикстуре;
  2. манифест v3: kind=embed, capabilities, source_kind=official_embed, хосты, отсутствие секретов и
     запрещённых токенов (googlevideo, m3u8, mpd, yt-dlp, торренты/DRM, скрейпинг-ключи);
  3. модель доступа (эталонная логика хоста для этого плагина):
       - попытка выбрать/подменить channelId вне allowlist -> отказ;
       - элемент каталога с чужим channelId, пришедший в ответе, -> отбрасывается;
       - videoId не формата [A-Za-z0-9_-]{11} -> отказ;
       - embed-URL строится только на www.youtube-nocookie.com / www.youtube.com;
  4. фикстура catalog.sample.json: >=10 видео, обязательные поля, длительности, превью, embed-URL;
  5. официальные снимки upstream/*.xml (дословные ленты) — идентификаторы совпадают с allowlist;
  6. документация/README: коды ошибок, ссылки ToS, дата проверки;
  7. если доступен jsonschema — официальная схема schemas/plugins/plugin-manifest.v3.schema.json
     и plugins/_registry/tools/policy_check.py (если он есть в репозитории).

Запрещённые токены собираются из фрагментов, чтобы сам валидатор не содержал их буквально.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
DOC = REPO / "docs" / "research" / "youtube-official-channels.md"
SCHEMA = REPO / "schemas" / "plugins" / "plugin-manifest.v3.schema.json"
POLICY_TOOL = REPO / "plugins" / "_registry" / "tools" / "policy_check.py"

CHANNEL_ID_RE = re.compile(r"^UC[A-Za-z0-9_-]{22}$")
VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
ISO_DURATION_RE = re.compile(r"^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$")
ALLOWED_HOSTS = ["www.googleapis.com", "www.youtube.com", "www.youtube-nocookie.com", "youtube.com", "i.ytimg.com"]
EMBED_HOSTS = ("www.youtube-nocookie.com", "www.youtube.com")
ALLOWED_CAPS = {"catalog", "search", "embed.official"}
ERROR_CODES = [
    "YOUTUBE_KEY_MISSING", "YOUTUBE_KEY_INVALID", "YOUTUBE_API_NOT_ENABLED", "YOUTUBE_QUOTA_EXCEEDED",
    "YOUTUBE_RATE_LIMITED", "YOUTUBE_UNREACHABLE", "YOUTUBE_UPSTREAM_ERROR",
]
REQUIRED_ITEM_FIELDS = ["id", "title", "channelId", "thumbnail", "publishedAt", "duration", "channelTitle"]


def forbidden_tokens() -> list[tuple[str, str]]:
    """(label, regex) — токены, которых не должно быть в рантайм-файлах пакета."""
    t = {
        "stream-cdn": "google" + "video",
        "hls-manifest": r"\.m3u" + "8",
        "dash-manifest": r"\.mp" + "d\b",
        "extractor-cli": "yt-" + "dlp|ytdlp",
        "stream-uris": "mediastream|videoplayback|manifest\\.googlevideo",
        "torrent": r"magnet:|\.torrent\b|torrserver|lampac",
        "drm": "widevine|playready|fairplay|clearkey|licenseurl|contentprotection",
        "scraper-config": r"scrape_html|parse_watch_page|watch_next_data|ytInitialPlayerResponse",
        "registry-endpoint": "youtubei/v1/player",
    }
    return [(k, v) for k, v in t.items()]


class AllowlistError(ValueError):
    """Попытка выйти за пределы allowlist."""


def load_json(name: str | Path):
    p = name if isinstance(name, Path) else HERE / name
    return json.loads(p.read_text(encoding="utf-8-sig"))


# ----------------------------------------------------------------- reference logic (that the host must mirror)

class YoutubeOfficialPolicy:
    """Эталонная реализация правил плагина; хост обязан вести себя так же."""

    def __init__(self, allowlist: dict):
        self.active = [c for c in allowlist["channels"] if c.get("status") == "active"]
        self.active_ids = [c["channelId"] for c in self.active]
        self.deferred_ids = {c["channelId"] for c in allowlist.get("deferred", [])}

    # --- выбор каналов пользователем -------------------------------------
    def resolve_selection(self, requested: list[str] | None) -> list[str]:
        """Настройка пользователя может только СУЗИТЬ allowlist. None = все активные."""
        if requested is None:
            return list(self.active_ids)
        if not isinstance(requested, list) or not all(isinstance(x, str) for x in requested):
            raise AllowlistError("channels: ожидается массив channelId")
        out: list[str] = []
        for raw in requested:
            if raw in self.active_ids:
                if raw not in out:
                    out.append(raw)
                continue
            if raw in self.deferred_ids:
                raise AllowlistError(f"channel {raw}: отложенный канал (deferred) — не входит в allowlist MVP")
            raise AllowlistError(f"channel {raw}: не входит в allowlist официальных каналов")
        return out

    # --- фильтрация элементов ответа Data API / ленты ---------------------
    def filter_items(self, items: list[dict], selected: list[str]) -> tuple[list[dict], list[dict]]:
        allowed = set(selected) & set(self.active_ids)
        kept, rejected = [], []
        for it in items:
            ch = it.get("channelId")
            if ch not in allowed:
                rejected.append({"id": it.get("id"), "channelId": ch, "reason": "foreign_channel"})
                continue
            if not VIDEO_ID_RE.match(str(it.get("id", ""))):
                rejected.append({"id": it.get("id"), "channelId": ch, "reason": "bad_video_id"})
                continue
            kept.append(it)
        return kept, rejected

    # --- ссылки ------------------------------------------------------------
    @staticmethod
    def embed_url(video_id: str, privacy_enhanced: bool = True, origin: str | None = None) -> str:
        if not isinstance(video_id, str) or not VIDEO_ID_RE.match(video_id):
            raise AllowlistError(f"videoId {video_id!r}: неверный формат (ожидается 11 символов [A-Za-z0-9_-])")
        host = "www.youtube-nocookie.com" if privacy_enhanced else "www.youtube.com"
        if host not in EMBED_HOSTS or host not in ALLOWED_HOSTS:
            raise AllowlistError("embed host is not allowlisted")
        url = f"https://{host}/embed/{video_id}?rel=0&enablejsapi=0"
        if origin:
            if not re.match(r"^https?://[A-Za-z0-9.-]+(:\d{1,5})?$", origin):
                raise AllowlistError("origin: допустим только http(s)://host[:port]")
            url += f"&origin={origin}"
        return url

    @staticmethod
    def watch_url(video_id: str) -> str:
        if not isinstance(video_id, str) or not VIDEO_ID_RE.match(video_id):
            raise AllowlistError(f"videoId {video_id!r}: неверный формат")
        return f"https://www.youtube.com/watch?v={video_id}"

    @staticmethod
    def check_embed_url(url: str) -> str:
        """Хост перед вставкой iframe перепроверяет src, а не доверяет данным."""
        u = urlsplit(url)
        if u.scheme != "https" or u.hostname not in EMBED_HOSTS:
            raise AllowlistError(f"embed src host {u.hostname!r} is not an official YouTube embed host")
        m = re.match(r"^/embed/([A-Za-z0-9_-]{11})$", u.path)
        if not m:
            raise AllowlistError("embed src path is not /embed/<videoId>")
        q = parse_qs(u.query)
        if q.get("enablejsapi", ["0"]) != ["0"]:
            raise AllowlistError("enablejsapi must be 0 (KADR does not control the player)")
        return m.group(1)


def iso8601_seconds(duration: str) -> int:
    m = ISO_DURATION_RE.match(duration or "")
    if not m or not any(m.groups()):
        raise ValueError(f"bad ISO 8601 duration: {duration!r}")
    h, mi, s = (int(x) if x else 0 for x in m.groups())
    return h * 3600 + mi * 60 + s


# ----------------------------------------------------------------- checks

def run_checks() -> tuple[list[dict], dict]:
    results: list[dict] = []
    info: dict = {}

    def check(name: str, fn):
        try:
            detail = fn()
            results.append({"name": name, "passed": True, "detail": detail or ""})
        except AssertionError as exc:
            results.append({"name": name, "passed": False, "detail": str(exc)})
        except Exception as exc:  # noqa: BLE001
            results.append({"name": name, "passed": False, "detail": f"{type(exc).__name__}: {exc}"})

    manifest = load_json("kadr.plugin.json")
    allowlist = load_json("allowlist.json")
    catalog = load_json("fixtures/catalog.sample.json")
    pol = YoutubeOfficialPolicy(allowlist)
    info["active_channels"] = pol.active_ids
    info["deferred_channels"] = sorted(pol.deferred_ids)

    # --- 1. allowlist ------------------------------------------------------
    def t_allowlist():
        assert allowlist.get("schema") == "kadr.youtube-official.allowlist.v1"
        assert allowlist.get("updatedAt") == "2026-12-22"
        assert len(allowlist["channels"]) >= 2, "нужно минимум 2 активных канала"
        ids = [c["channelId"] for c in allowlist["channels"]]
        assert len(ids) == len(set(ids)), "дубли channelId"
        for c in allowlist["channels"]:
            assert CHANNEL_ID_RE.match(c["channelId"]), f"плохой channelId {c['channelId']}"
            assert c["status"] == "active"
            assert c["verifiedAt"] == "2026-12-22"
            assert c["url"] == f"https://www.youtube.com/channel/{c['channelId']}"
            assert c["officialSite"].startswith("https://")
            assert c["evidence"].strip(), "нет доказательства официальности"
            assert c.get("uploadsPlaylistId") == "UU" + c["channelId"][2:], "uploads id должен быть UU…"
        for d in allowlist.get("deferred", []):
            assert d["channelId"] not in ids, "отложенный канал не должен быть в активных"
            assert d["reason"].strip()
        return f"active={len(ids)} deferred={len(allowlist.get('deferred', []))}"
    check("allowlist: формат, активные/отложенные, доказательства", t_allowlist)

    def t_expected_channels():
        assert pol.active_ids == ["UCEK3tT7DcfWGWJpNEDBdWog", "UCI0vmWwhBJL43NDhGyLiT4Q"], pol.active_ids
        assert pol.deferred_ids == {"UCScACCeknTggPjw8DfMZ4dQ"}
        return "Мосфильм + Госфильмофонд активны; Диафильмы — deferred"
    check("allowlist: ожидаемые channelId (Мосфильм, Госфильмофонд)", t_expected_channels)

    # --- 2. manifest -------------------------------------------------------
    def t_manifest_shape():
        assert manifest["schema_version"] == 3 and manifest["apiVersion"] == "1.0"
        assert manifest["id"] == "org.kadr.youtube.official"
        assert re.match(r"^[0-9]+\.[0-9]+\.[0-9]+$", manifest["version"])
        assert manifest["kinds"] == ["embed"], manifest["kinds"]
        assert set(manifest["capabilities"]) == ALLOWED_CAPS and len(manifest["capabilities"]) == 3
        assert manifest["source_kind"] == "official_embed"
        for k in ("resolve", "stream", "http.request", "events.subscribe"):
            assert k not in manifest["capabilities"], f"запрещённая capability {k}"
        assert "source-provider" not in manifest["kinds"]
        assert manifest["terms_url"].startswith("https://developers.google.com/youtube/terms/")
        assert manifest["reviewed_at"] == "2026-12-22T17:20:00Z" and manifest["reviewed_by"]
        assert manifest["region_allowlist"] and all(re.match(r"^[A-Z]{2}$", r) for r in manifest["region_allowlist"])
        assert len(manifest["rights_basis"]) >= 12
        # Контракт с ядром (plugin-host-dev, 22.12.2026): v3 читается декларативно; каналы ядро не фильтрует.
        assert "хост" not in manifest["configSchema"]["properties"]["channels"]["description"].lower() or "ядро хоста" in manifest["configSchema"]["properties"]["channels"]["description"], \
            "описание channels не должно обещать сверку со стороны ядра"
        assert "declarative" in manifest["comments"] and "community" in manifest["comments"]
        return f"{manifest['id']}@{manifest['version']} kinds={manifest['kinds']}"
    check("манифест: v3, kind=embed, capabilities=catalog/search/embed.official, official_embed", t_manifest_shape)

    def t_no_exec_runtime():
        assert "entry" not in manifest, "entry не нужен: только декларативный embed, без wasm/sidecar"
        all_text = json.dumps(manifest, ensure_ascii=False)
        for bad in ('"wasm"', '"sidecar"', '"script"', '"exec"', '"eval"', '"filesystem"', '"drm":'):
            assert bad not in all_text, f"манифест содержит {bad}"
        return "entry отсутствует; wasm/sidecar/script запрещены"
    check("манифест: нет исполняемого рантайма (declarative only)", t_no_exec_runtime)

    def t_hosts():
        hosts = manifest["permissions"]["network"]["hosts"]
        assert hosts == ALLOWED_HOSTS, f"hosts={hosts}"
        assert manifest["permissions"]["network"].get("local_network", False) is False
        assert set(hosts) <= {"www.googleapis.com", "www.youtube.com", "www.youtube-nocookie.com", "youtube.com", "i.ytimg.com"}
        for h in hosts:
            assert "*" not in h and h == h.lower() and "/" not in h and ":" not in h
        # API вызывается только на www.googleapis.com: ни один хост не является CDN сегментов.
        assert "www.googleapis.com" in hosts
        return "hosts=" + ", ".join(hosts)
    check("манифест: permissions.network.hosts ⊆ allowlist класса official_embed", t_hosts)

    def t_kv():
        st = manifest["permissions"].get("storage", {})
        assert st.get("kv") is True and 1 <= st.get("quotaKb", 0) <= 65536
        assert "secrets" not in manifest["permissions"], "manifest не запрашивает secrets.read (ключ выдаёт хост)"
        props = manifest["configSchema"]["properties"]
        assert set(props) == {"channels", "privacy_enhanced", "cache_ttl_hours"}
        for name in props:
            assert not re.search(r"(?i)api_key|apikey|token|secret|password", name), f"секретное поле {name}"
        for name, field in props.items():
            assert field.get("x-kadr-secret") is not True, f"x-kadr-secret запрещён для {name}"
        assert 1 <= props["cache_ttl_hours"]["maximum"] <= 24 and props["cache_ttl_hours"]["default"] <= 24
        assert props["privacy_enhanced"]["default"] is True
        return "kv=true quotaKb=%s; configSchema=%s" % (st.get("quotaKb"), sorted(props))
    check("манифест: KV-кэш метаданных, без секретов и ключей API в configSchema", t_kv)

    def t_manifest_channels():
        default = manifest["configSchema"]["properties"]["channels"]["default"]
        assert default == pol.active_ids, f"default {default} != active allowlist"
        for cid in default:
            assert cid in pol.active_ids
        return "default channels == allowlist.channels"
    check("манифест: channels ⊆ allowlist и совпадает с активными", t_manifest_channels)

    def t_tokens():
        hits = []
        files = ["kadr.plugin.json", "allowlist.json", "fixtures/catalog.sample.json", "embed.html", "README.md"]
        for f in files:
            p = HERE / f
            if not p.exists():
                hits.append(f"{f}: файла нет")
                continue
            text = p.read_text(encoding="utf-8")
            for label, pat in forbidden_tokens():
                for m in re.finditer(pat, text, flags=re.I):
                    # README вправе описывать запрет (например, «не googlevideo»), но не в рантайм-файлах.
                    if f == "README.md":
                        continue
                    ctx = text[max(0, m.start() - 30): m.end() + 30].replace("\n", " ")
                    hits.append(f"{f}: [{label}] …{ctx}…")
        assert not hits, "; ".join(hits)
        return "kadr.plugin.json, allowlist.json, fixtures/catalog.sample.json, embed.html — чисто"
    check("нет запрещённых токенов (stream-CDN, HLS/DASH-манифесты, извлекатели, торренты, DRM, скрейпинг)", t_tokens)

    # --- 3. policy / reference logic ---------------------------------------
    def t_reject_unknown_channel():
        foreign = ["UC" + "dQw4w9WgXcQ0123456789", "UCScACCeknTggPjw8DfMZ4dQ", "@MosfilmRuOfficial",
                   "UCEK3tT7DcfWGWJpNEDBdWo", "UCEK3tT7DcfWGWJpNEDBdWog0", "", "UCFOREIGNCHANNEL0000000"]
        for cand in foreign:
            try:
                pol.resolve_selection([cand])
            except AllowlistError:
                continue
            raise AssertionError(f"канал вне allowlist ПРОШЁЛ: {cand!r}")
        # подмена в одиночку поверх валидного
        try:
            pol.resolve_selection(["UCEK3tT7DcfWGWJpNEDBdWog", "UCFOREIGNCHANNEL0000000"])
        except AllowlistError:
            pass
        else:
            raise AssertionError("смешанный список с чужим каналом прошёл")
        # отложенный канал тоже не проходит
        try:
            pol.resolve_selection(["UCScACCeknTggPjw8DfMZ4dQ"])
        except AllowlistError as exc:
            assert "deferred" in str(exc)
        else:
            raise AssertionError("deferred-канал прошёл")
        return f"отклонено {len(foreign) + 2} попыток"
    check("allowlist: channelId вне списка отклоняется (выбор пользователем)", t_reject_unknown_channel)

    def t_subset_only():
        assert pol.resolve_selection(None) == pol.active_ids
        assert pol.resolve_selection([]) == []
        assert pol.resolve_selection(["UCI0vmWwhBJL43NDhGyLiT4Q", "UCI0vmWwhBJL43NDhGyLiT4Q"]) == ["UCI0vmWwhBJL43NDhGyLiT4Q"]
        try:
            pol.resolve_selection("UCEK3tT7DcfWGWJpNEDBdWog")  # не массив
        except AllowlistError:
            pass
        else:
            raise AssertionError("строка вместо массива прошла")
        return "пользователь может только сузить список"
    check("allowlist: пользовательская настройка только сужает список", t_subset_only)

    def t_foreign_feed_item():
        items = catalog["items"]
        fake = dict(items[0], id="AAAAAAAAAAA", channelId="UCFOREIGNCHANNEL0000000")
        kept, rejected = pol.filter_items(items + [fake], pol.resolve_selection(None))
        assert len(kept) == len(items), (len(kept), len(items))
        assert rejected == [{"id": "AAAAAAAAAAA", "channelId": "UCFOREIGNCHANNEL0000000", "reason": "foreign_channel"}]
        # сузили выбор пользователем до одного канала — второй отфильтрован
        kept2, rejected2 = pol.filter_items(items, ["UCI0vmWwhBJL43NDhGyLiT4Q"])
        assert {i["channelId"] for i in kept2} == {"UCI0vmWwhBJL43NDhGyLiT4Q"} and rejected2
        # битый videoId отбрасывается даже у правильного канала
        bad = dict(items[0], id="bad id<script>")
        _, rej3 = pol.filter_items([bad], pol.resolve_selection(None))
        assert rej3 and rej3[0]["reason"] == "bad_video_id"
        return "чужой элемент отброшен (foreign_channel), битый id — bad_video_id"
    check("фильтр каталога: элемент с чужим channelId отбрасывается", t_foreign_feed_item)

    def t_embed_builder():
        good = pol.embed_url("zhohsNDCi1o")
        assert good == "https://www.youtube-nocookie.com/embed/zhohsNDCi1o?rel=0&enablejsapi=0", good
        assert pol.embed_url("zhohsNDCi1o", privacy_enhanced=False).startswith("https://www.youtube.com/embed/zhohsNDCi1o?")
        u = urlsplit(pol.embed_url("zhohsNDCi1o", origin="https://kadr.local"))
        assert u.hostname == "www.youtube-nocookie.com" and u.scheme == "https" and u.port is None
        assert parse_qs(u.query)["origin"] == ["https://kadr.local"]
        for bad in ["zhohsNDCi1", "zhohsNDCi1oo", "zhohsNDCi1o/../x", "zhohsNDCi1o&autoplay=1", "zhohsNDCi1o<script>", "..%2F..%2Fx", "", None]:
            try:
                pol.embed_url(bad)
            except AllowlistError:
                continue
            raise AssertionError(f"битый videoId прошёл в embed: {bad!r}")
        for bad_origin in ["javascript:alert(1)", "https://a b", "https://x/?y", "file:///c:/x"]:
            try:
                pol.embed_url("zhohsNDCi1o", origin=bad_origin)
            except AllowlistError:
                continue
            raise AssertionError(f"битый origin прошёл: {bad_origin!r}")
        assert pol.watch_url("zhohsNDCi1o") == "https://www.youtube.com/watch?v=zhohsNDCi1o"
        return "embed только на www.youtube-nocookie.com (или www.youtube.com); enablejsapi=0; rel=0"
    check("билдер embed/watch: формат videoId и хост официального плеера", t_embed_builder)

    def t_embed_src_verification():
        assert pol.check_embed_url("https://www.youtube-nocookie.com/embed/zhohsNDCi1o?rel=0&enablejsapi=0") == "zhohsNDCi1o"
        evil = ["https://evil.example/embed/zhohsNDCi1o", "http://www.youtube-nocookie.com/embed/zhohsNDCi1o",
                "https://www.youtube-nocookie.com.evil.example/embed/zhohsNDCi1o", "https://www.youtube.com/watch?v=zhohsNDCi1o",
                "https://www.youtube-nocookie.com/embed/zhohsNDCi1o?enablejsapi=1", "https://www.youtube.com/embed/id/extra"]
        for e in evil:
            try:
                pol.check_embed_url(e)
            except AllowlistError:
                continue
            raise AssertionError(f"iframe src не отклонён: {e}")
        return f"отклонено {len(evil)} вредоносных src"
    check("iframe src: хост/путь/enablejsapi перепроверяются перед вставкой", t_embed_src_verification)

    def t_iso_duration():
        assert iso8601_seconds("PT1H26M51S") == 5211 and iso8601_seconds("PT7M") == 420 and iso8601_seconds("PT53S") == 53
        try:
            iso8601_seconds("1:26:51")
        except ValueError:
            return "ISO 8601 парсится; '1:26:51' отклонён"
        raise AssertionError("не-ISO длительность прошла")
    check("длительность: ISO 8601 PT#H#M#S", t_iso_duration)

    # --- 4. fixture ---------------------------------------------------------
    def t_fixture_counts():
        assert catalog["schema"] == "kadr.youtube-official.catalog.v1"
        items = catalog["items"]
        assert len(items) >= 10, f"видео {len(items)} < 10"
        per = {}
        for it in items:
            per[it["channelId"]] = per.get(it["channelId"], 0) + 1
        assert set(per) == set(pol.active_ids), per
        assert per["UCEK3tT7DcfWGWJpNEDBdWog"] >= 10 and per["UCI0vmWwhBJL43NDhGyLiT4Q"] >= 10
        assert catalog["snapshot"]["videos"] == len(items) and catalog["snapshot"]["channels"] == 2
        assert len(catalog["excluded"]) == 6 and all(e["reason"] for e in catalog["excluded"])
        assert all(VIDEO_ID_RE.match(e["id"]) for e in catalog["excluded"])
        ids = {it["id"] for it in items}
        assert ids.isdisjoint({e["id"] for e in catalog["excluded"]})
        return f"видео={len(items)} по каналам={per}, исключено shorts={len(catalog['excluded'])}"
    check("фикстура: ≥10 видео, оба канала, shorts исключены", t_fixture_counts)

    def t_fixture_items():
        seen = set()
        for it in catalog["items"]:
            for f in REQUIRED_ITEM_FIELDS:
                assert isinstance(it.get(f), str) and it[f].strip(), f"{it.get('id')}: нет поля {f}"
            assert it["id"] not in seen, f"дубль id {it['id']}"
            seen.add(it["id"])
            assert VIDEO_ID_RE.match(it["id"])
            assert it["channelId"] in pol.active_ids, f"{it['id']}: чужой channelId {it['channelId']}"
            assert it["channelTitle"].strip()
            assert re.match(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$", it["publishedAt"]), it["publishedAt"]
            secs = iso8601_seconds(it["duration"])
            assert secs == it["durationSeconds"] and secs > 0, f"{it['id']}: duration mismatch"
            th = urlsplit(it["thumbnail"])
            assert th.scheme == "https" and th.hostname == "i.ytimg.com" and th.path == f"/vi/{it['id']}/hqdefault.jpg"
            url, wurl = urlsplit(it["embedUrl"]), urlsplit(it["url"])
            assert url.scheme == "https" and url.hostname == "www.youtube-nocookie.com", f"{it['id']}: embed host {url.hostname}"
            assert url.path == f"/embed/{it['id']}" and parse_qs(url.query).get("rel") == ["0"]
            assert parse_qs(url.query).get("enablejsapi") == ["0"] and "autoplay" not in parse_qs(url.query)
            assert wurl.scheme == "https" and wurl.hostname == "www.youtube.com" and wurl.path == "/watch" and parse_qs(wurl.query) == {"v": [it["id"]]}
            assert pol.check_embed_url(it["embedUrl"]) == it["id"]
        return f"поля и инварианты проверены у {len(seen)} видео"
    check("фикстура: обязательные поля, ISO-длительность, превью i.ytimg.com, embed/watch URL", t_fixture_items)

    def t_fixture_hash_links():
        ids = {it["id"] for it in catalog["items"]}
        for link_id in ["zhohsNDCi1o", "6mfiaNtG7bY", "6g39X1iLq2U", "kImmQ3eCt7I"]:
            assert link_id in ids, link_id
        return "известные видео Мосфильма/Госфильмофонда присутствуют"
    check("фикстура: контрольные известные видео на месте", t_fixture_hash_links)

    # --- 5. upstream snapshots ---------------------------------------------
    def t_upstream():
        ns = {"a": "http://www.w3.org/2005/Atom", "yt": "http://www.youtube.com/xml/schemas/2015"}
        res = {}
        for slug, feed_id in [("mosfilm", "UCEK3tT7DcfWGWJpNEDBdWog"), ("gosfilmofond", "UCI0vmWwhBJL43NDhGyLiT4Q")]:
            root = ET.parse(HERE / "fixtures" / "upstream" / f"atom-{slug}.xml").getroot()
            # В официальной ленте feed-level <yt:channelId> идёт без префикса "UC", а <yt:videoId>/<entry>/<yt:channelId> — полный id.
            ch = "UC" + root.findtext("yt:channelId", namespaces=ns)
            assert ch == feed_id and feed_id in pol.active_ids, (slug, ch)
            link = root.find("a:link[@rel='alternate']", ns).attrib["href"]
            assert link == f"https://www.youtube.com/channel/{feed_id}", f"{slug}: alternate link {link}"
            entries = root.findall("a:entry", ns)
            assert len(entries) == 15, (slug, len(entries))
            for e in entries:
                assert e.findtext("yt:channelId", namespaces=ns) == feed_id, f"{slug}: чужой entry {e.findtext('yt:channelId', namespaces=ns)}"
                assert e.findtext("a:author/a:uri", namespaces=ns) == link, f"{slug}: author uri mismatch"
            res[slug] = (feed_id, len(entries))
        dia = ET.parse(HERE / "fixtures" / "upstream" / "atom-diafilm.xml").getroot()
        assert "UC" + dia.findtext("yt:channelId", namespaces=ns) == "UCScACCeknTggPjw8DfMZ4dQ"
        assert "UCScACCeknTggPjw8DfMZ4dQ" in pol.deferred_ids and "UCScACCeknTggPjw8DfMZ4dQ" not in pol.active_ids
        meas = load_json("fixtures/upstream/durations.measured.json")
        assert "iframe" in meas["method"].lower() and "getDuration" in meas["method"]
        return f"Atom-снимки: {res}; диафильмы — deferred; длительности: {meas['method']} @ {meas['measuredAt']}"
    check("upstream: дословные официальные ленты, все <yt:channelId> в allowlist", t_upstream)

    # --- 6. docs/README -----------------------------------------------------
    def t_readme():
        p = HERE / "README.md"
        assert p.exists(), "README.md отсутствует"
        txt = p.read_text(encoding="utf-8")
        for code in ERROR_CODES:
            assert code in txt, f"README не описывает {code}"
        for url in ["https://developers.google.com/youtube/terms/api-services-terms-of-service",
                    "https://developers.google.com/youtube/terms/developer-policies",
                    "https://developers.google.com/youtube/terms/required-minimum-functionality",
                    "https://developers.google.com/youtube/terms/branding-guidelines",
                    "https://developers.google.com/youtube/v3/determine_quota_cost",
                    "https://www.googleapis.com/youtube/v3/channels"]:
            assert url in txt, f"README: нет ссылки {url}"
        for cid in pol.active_ids:
            assert cid in txt, f"README: нет channelId {cid}"
        assert "YouTube · официальный канал" in txt
        return f"README: коды {len(ERROR_CODES)}, ссылки ToS/API, бейдж «YouTube · официальный канал»"
    check("README: коды ошибок, ToS/API-ссылки, channelId, брендирование", t_readme)

    def t_doc():
        assert DOC.exists(), "docs/research/youtube-official-channels.md отсутствует"
        txt = DOC.read_text(encoding="utf-8")
        for cid in pol.active_ids + ["UCScACCeknTggPjw8DfMZ4dQ"]:
            assert cid in txt, f"док не содержит {cid}"
        for needle in ["22.12.2026", "Data API v3", "getDuration", "PERMISSION_DENIED", "Developed with YouTube", "allowlist.json"]:
            assert needle in txt, f"док не содержит «{needle}»"
        return "док: channelId, дата, метод, ошибка API без ключа"
    check("docs/research/youtube-official-channels.md: проверки отражены", t_doc)

    def t_embed_html():
        p = HERE / "embed.html"
        assert p.exists(), "embed.html отсутствует"
        html = p.read_text(encoding="utf-8")
        assert 'EMBED_HOST = "www.youtube-nocookie.com"' in html and '"/embed/"' in html
        for pat in forbidden_tokens():
            assert not re.search(pat[1], html, flags=re.I), f"embed.html содержит {pat[0]}"
        assert "YouTube · официальный канал" in html
        assert "api-services-terms-of-service" in html and "developer-policies" in html
        # Демо должно быть детерминированной сборкой из фикстуры (шаблон + встроенный JSON снимка).
        sys.path.insert(0, str(HERE / "fixtures"))
        import build_embed  # noqa: E402
        assert build_embed.render().encode("utf-8") == p.read_bytes(), "embed.html устарел: пересоберите python fixtures/build_embed.py"
        # В данных снимка нет ad-hoc параметров плеера: только rel=0 и enablejsapi=0.
        assert "autoplay=" not in html.lower() and "autoplay=1" not in html.lower()
        assert "&mute=" not in html.lower() and "playsinline=" not in html.lower()
        return "embed.html: официальный nocookie-iframe по клику, бейдж и ToS-ссылки; совпадает с embed.template.html + фикстурой"
    check("embed.html: статический демо-плеер", t_embed_html)

    # --- 7. external schema/policy (optional deps) -------------------------
    def t_json_schema():
        try:
            import jsonschema  # noqa: F401
        except Exception:
            return "SKIP: пакет jsonschema не установлен"
        from jsonschema import Draft202012Validator, FormatChecker
        schema = load_json(SCHEMA)
        v = Draft202012Validator(schema, format_checker=FormatChecker())
        errs = sorted(v.iter_errors(manifest), key=lambda e: list(e.absolute_path))
        assert not errs, "; ".join(f"/{'/'.join(map(str, e.absolute_path))}: {e.message}" for e in errs[:6])
        return f"schemas/plugins/{SCHEMA.name}: 0 ошибок"
    check("официальная JSON Schema v3 (если доступна)", t_json_schema)

    def t_registry_policy():
        if not POLICY_TOOL.exists():
            return "SKIP: plugins/_registry/tools/policy_check.py отсутствует"
        proc = subprocess.run([sys.executable, str(POLICY_TOOL), "--manifest", str(HERE / "kadr.plugin.json"), "--json"],
                              capture_output=True, text=True, encoding="utf-8", timeout=120)
        try:
            rep = json.loads(proc.stdout)
        except Exception:
            raise AssertionError(f"policy_check не вернул JSON (rc={proc.returncode}): {proc.stdout[-300:]} {proc.stderr[-300:]}")
        extra = rep.get("extra") or []
        row = next((r for r in extra if Path(r.get("file", "")).name == "kadr.plugin.json"), None)
        assert row is not None and row.get("passed") is True, f"policy_check: {row}"
        assert not row.get("schema_errors") and not row.get("policy_errors")
        return "policy_check.py --manifest: PASS (schema + policy)"
    check("реестр KADR: policy_check.py --manifest (если инструмент есть)", t_registry_policy)

    return results, info


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()
    results, info = run_checks()
    passed = sum(1 for r in results if r["passed"])
    ok = passed == len(results)
    if args.json:
        print(json.dumps({"ok": ok, "passed": passed, "total": len(results), "info": info, "checks": results}, ensure_ascii=False, indent=2))
    else:
        for r in results:
            print(f"[{'PASS' if r['passed'] else 'FAIL'}] {r['name']}" + (f" — {r['detail']}" if r["detail"] else ""))
        print(f"\nRESULT: {'OK' if ok else 'FAILED'} ({passed}/{len(results)}) · channels={len(info['active_channels'])} active, {len(info['deferred_channels'])} deferred")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
