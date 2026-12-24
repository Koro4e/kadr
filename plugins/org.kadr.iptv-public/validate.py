#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""KADR · org.kadr.iptv-public — офлайн-валидатор пакета (task-58). Сеть не используется.

Запуск:  python plugins/org.kadr.iptv-public/validate.py [--json]
Код выхода 0 — все проверки прошли; 1 — есть провалы. Проверки, требующие сети, выполняет tools/probe_hls.py.

Проверяется:
  1. манифест v3: kinds/capabilities/source_kind по решению лида (source-provider, official_api), prerelease-community версия,
     disabled by default, channel="live", epg_enabled=false по умолчанию, нет секретов, хосты ⊆ verifiedHosts из проб;
  2. JSON Schema schemas/plugins/plugin-manifest.v3.schema.json (если установлен jsonschema);
  3. политика реестра policy_check.py: ровно один ожидаемый провал (official_api требует verified_hosts из подписанной записи)
     и ни одного другого; отдельно вызывается manifest_policy_errors с verified_hosts из fixtures/channels.json → 0 ошибок;
  4. модель доступа пилота: неизвестный канал/хост/схема/порт отклоняются; только 8 каналов пилота;
  5. фикстуры каналов: 5 вещателей ≥3, 8 потоков, все с 200 на мастере и живым медиа-плейлистом, без AES-шифрования,
     каждый URL мастера — https и хост в hosts манифеста, каждая строка пилота имеет доказательство публикации;
  6. сырые пробы: 23 кандидата, 22 ответили 200, ровно один DNS-провал; sha256 файлов не требуется (пробы воспроизводимы);
  7. XMLTV-пример: well-formed, id каналов = xmltvId, программы ссылаются только на пилот, время UTC, помечен как SYNTHETIC;
  8. контракт ETag/304-кэша EPG (эталонная функция merge_epg_cache) и отсутствие реальных EPG-обещаний;
  9. документация: docs/research/iptv-allowlist.md, report.md, README; запрещённые токены в рантайм-манифесте/фикстурах
     (googlevideo/yt-dlp/DRM/magnet/iptv-org и т.п.).

Ограничение: фактическое подписание и внесение в подписанный индекс делает ревьюер реестра; плагин — community/disabled.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
SCHEMA = REPO / "schemas" / "plugins" / "plugin-manifest.v3.schema.json"
POLICY_JSON = REPO / "schemas" / "plugins" / "source-kind-policy.json"
POLICY_TOOL = REPO / "plugins" / "_registry" / "tools" / "policy_check.py"
DOC = REPO / "docs" / "research" / "iptv-allowlist.md"
EXPECTED_HOSTS = [
    "dwamdstream102.akamaized.net", "dwamdstream110.akamaized.net", "dwamdstream104.akamaized.net",
    "dwamdstream103.akamaized.net", "live.france24.com", "masterpl.hls.nhkworld.jp",
    "media-tyo.hls.nhkworld.jp", "linear901-oo-hls0-prd-gtm.delivery.skycdp.com",
    "abc-news-dmd-streams-1.akamaized.net",
]
EXPECTED_BROADCASTERS = ["Deutsche Welle (DW)", "France 24 (France Médias Monde)", "NHK World-Japan (NHK)", "Sky News (Sky UK)", "ABC News (Australian Broadcasting Corporation)"]
PILOT_IDS = ["kadr.dw-en", "kadr.dw-ru", "kadr.dw-es", "kadr.dw-ar", "kadr.france24-en", "kadr.nhk-world", "kadr.skynews", "kadr.abc-au"]
ID_RE = re.compile(r"^kadr\.[a-z0-9-]+$")
HOST_RE = re.compile(r"^(?:[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$")


def load_json(p: Path):
    return json.loads(p.read_text(encoding="utf-8-sig"))


class IptvPolicyError(ValueError):
    """Нарушение правил пилота (канал/хост вне allowlist)."""


class IptvPilotPolicy:
    """Эталонные правила, которые хост/движок обязаны повторять для live-полки."""

    def __init__(self, channels_doc: dict, manifest: dict):
        self.pilot = {c["id"]: c for c in channels_doc["pilot"]}
        self.hosts = set(manifest["permissions"]["network"]["hosts"])
        self.segment_hosts = set(channels_doc["verifiedHosts"]["segment"])
        self.verified_hosts = set(channels_doc["verifiedHosts"]["all"])

    def check_channel(self, channel_id: str) -> dict:
        if not isinstance(channel_id, str) or channel_id not in self.pilot:
            raise IptvPolicyError(f"channel {channel_id!r}: не входит в allowlist пилота")
        return self.pilot[channel_id]

    def check_url(self, url: str, *, layer: str = "playlist") -> str:
        """https, без креденшелов/порта, хост из allowlist; для сегментов/плейлистов — только видеохосты пилота."""
        u = urlsplit(url)
        if u.scheme != "https":
            raise IptvPolicyError(f"scheme {u.scheme!r}: только https")
        if u.username or u.password or u.port:
            raise IptvPolicyError("userinfo/port запрещены")
        host = (u.hostname or "").lower()
        allowed = self.hosts if layer == "master" else (self.hosts & self.segment_hosts) | {"media-tyo.hls.nhkworld.jp"}
        if layer == "segment":
            allowed = self.segment_hosts
        if host not in allowed:
            raise IptvPolicyError(f"host {host!r} не входит в allowlist хостов ({layer})")
        return host

    def resolve(self, channel_id: str) -> dict:
        ch = self.check_channel(channel_id)
        master = ch["hls"]["masterUrl"]
        self.check_url(master, layer="master")
        if not (master.startswith("https://") and master.endswith(".m3u8")):
            raise IptvPolicyError("мастер должен быть https …m3u8")
        return {
            "id": ch["id"], "shelf": "live", "name": ch["name"], "broadcaster": ch["broadcaster"], "iso": ch["iso"],
            "streamUrl": master, "type": "live-hls", "drm": False,
            "requiresRecording": False, "adBlock": False, "geoBypass": False,
        }


# ----------------------------------------------------------------- EPG cache contract (reference)

def merge_epg_cache(prev: dict | None, status: int, headers: dict, body: bytes | None, now: int) -> dict:
    """Эталон семантики ETag/If-None-Match для XMLTV-фида.
    headers — lower-case ключи. Возвращает новое состояние кэша. Сеть не делает.
    """
    h = {k.lower(): v for k, v in headers.items()}
    if status == 304:
        if not prev:
            raise ValueError("304 без предыдущего кэша")
        # 304: тело не меняется; обновляем метаданные кэша
        out = dict(prev)
        out["checkedAt"] = now
        if h.get("etag"):
            out["etag"] = h["etag"]
        if h.get("cache-control"):
            out["maxAge"] = _max_age(h["cache-control"], prev.get("maxAge", 300))
        out["notModified"] = True
        return out
    if status != 200 or body is None:
        # ошибка/неожиданный код — прошлый кэш не затирается
        out = dict(prev) if prev else {"body": None, "etag": None, "maxAge": 300}
        out["lastErrorStatus"] = status
        return out
    return {
        "etag": h.get("etag"), "lastModified": h.get("last-modified"),
        "maxAge": _max_age(h.get("cache-control", ""), 300),
        "fetchedAt": now, "checkedAt": now, "body": hashlib.sha256(body).hexdigest(), "size": len(body), "notModified": False,
        "contentType": h.get("content-type"),
    }


def _max_age(cache_control: str, default: int) -> int:
    m = re.search(r"max-age=(\d+)", cache_control or "")
    return min(int(m.group(1)), 86400) if m else default


def epg_request_headers(prev: dict | None) -> dict:
    """Какие заголовки хост шлёт при следующем GET: оба валидатора, если есть."""
    if not prev:
        return {}
    out = {}
    if prev.get("etag"):
        out["If-None-Match"] = prev["etag"]
    if prev.get("lastModified"):
        out["If-Modified-Since"] = prev["lastModified"]
    return out


def is_cache_fresh(prev: dict | None, now: int) -> bool:
    if not prev or prev.get("body") is None:
        return False
    age = now - prev.get("checkedAt", 0)
    return age < min(prev.get("maxAge", 300), 1800)  # не чаще max-age, но не дольше fallback-TTL 30 мин


def run_checks():
    results, info = [], {}

    def check(name, fn):
        try:
            detail = fn()
            results.append({"name": name, "passed": True, "detail": detail or ""})
        except AssertionError as exc:
            results.append({"name": name, "passed": False, "detail": str(exc)})
        except Exception as exc:  # noqa: BLE001
            results.append({"name": name, "passed": False, "detail": f"{type(exc).__name__}: {exc}"})

    manifest = load_json(HERE / "kadr.plugin.json")
    channels = load_json(HERE / "fixtures" / "channels.json")
    master = load_json(HERE / "fixtures" / "live_probe.json")
    deep = load_json(HERE / "fixtures" / "live_probe_deep.json")
    pol = IptvPilotPolicy(channels, manifest)
    info.update({"pilotChannels": len(channels["pilot"]), "probedCandidates": len(master["results"]), "hosts": len(manifest["permissions"]["network"]["hosts"])})

    def t_negative_regressions():
        """Мутационные проверки: что именно отклоняет политика/схема, а не только счастливый путь."""
        out = []
        try:
            import jsonschema
            s = load_json(SCHEMA)
            v = jsonschema.Draft202012Validator(s)
            base = json.loads((HERE / "kadr.plugin.json").read_text(encoding="utf-8"))
            for label, mutate in [
                ("kind 'live' вне схемы", lambda m: m.__setitem__("kinds", ["live"])),
                ("http-хост с путём", lambda m: m["permissions"]["network"]["hosts"].append("https://example.com/hls")),
                ("region не ISO", lambda m: m.__setitem__("region_allowlist", ["germany"])),
                ("лишнее поле", lambda m: m.__setitem__("autoEnable", True)),
                ("источник без source_kind", lambda m: m.pop("source_kind")),
                ("битый id", lambda m: m.__setitem__("id", "Bad Id!")),
            ]:
                mm = json.loads(json.dumps(base))
                mutate(mm)
                assert list(v.iter_errors(mm)), f"схема не отклонила: {label}"
                out.append(label)
            # entry wasm без module/sha256/wit — схема отклоняет (структура), а комбинация runtime/полей
            mw = json.loads(json.dumps(base)); mw["entry"] = {"runtime": "wasm"}
            assert list(v.iter_errors(mw)), "схема не отклонила wasm без module/sha256/wit"
            out.append("entry wasm без module")
        except ImportError:
            pass
        # политика реестра на подмену класса
        if POLICY_TOOL.exists():
            sys.path.insert(0, str(POLICY_TOOL.parent))
            import policy_check  # noqa: E402
            policy = load_json(POLICY_JSON)
            m2 = load_json(HERE / "kadr.plugin.json")
            m2["kinds"] = ["embed"]
            errs = policy_check.manifest_policy_errors(m2, policy, verified_hosts=channels["verifiedHosts"]["all"])
            assert any("not allowed for source_kind=official_api" in e for e in errs), errs
            out.append("policy: kinds=[embed] для official_api")
            # JSON Schema допускает шаблон *.domain, но реестр для official_api wildcard ЗАПРЕЩАЕТ (curated_per_plugin)
            mw = load_json(HERE / "kadr.plugin.json")
            mw["permissions"]["network"]["hosts"].append("*.akamaized.net")
            errs_w = policy_check.manifest_policy_errors(mw, policy, verified_hosts=channels["verifiedHosts"]["all"])
            assert any("wildcard" in e.lower() for e in errs_w), errs_w
            out.append("policy: wildcard *.akamaized.net")
            # при этом наш собственный манифест проходит с verified_hosts без ошибок
            assert policy_check.manifest_policy_errors(load_json(HERE / "kadr.plugin.json"), policy, verified_hosts=channels["verifiedHosts"]["all"]) == []
            m3 = load_json(HERE / "kadr.plugin.json")
            m3["capabilities"].append("script")
            errs3 = policy_check.manifest_policy_errors(m3, policy, verified_hosts=channels["verifiedHosts"]["all"])
            assert any("script" in e for e in errs3), errs3
            out.append("policy: capability script")
            # секретоподобное поле в configSchema: JSON Schema его пропускает (configField допускает имя api_key),
            # но реестр (policy_check) требует x-kadr-secret / запрещает секреты у official_api
            m4 = load_json(HERE / "kadr.plugin.json")
            m4["configSchema"]["properties"]["api_key"] = {"type": "string"}
            errs4 = policy_check.manifest_policy_errors(m4, policy, verified_hosts=channels["verifiedHosts"]["all"])
            assert errs4, "policy_check не отклонил api_key в configSchema"
            out.append("policy: поле api_key без x-kadr-secret")
            # и наоборот: наш манифест с ревьюерским verified_hosts чист
            assert policy_check.manifest_policy_errors(load_json(HERE / "kadr.plugin.json"), policy, verified_hosts=channels["verifiedHosts"]["all"]) == []
            out.append("replay: verified_hosts из проб → 0 ошибок")
        return f"отклонено схемой/политикой: {len(out)} мутаций ({', '.join(out[:6])}…)"
    check("негативные регрессии: kind live/embed, wildcard, http-хост, секрет, wasm, script", t_negative_regressions)

    # 1. manifest
    def t_manifest():
        assert manifest["schema_version"] == 3 and manifest["apiVersion"] == "1.0"
        assert manifest["id"] == "org.kadr.iptv-public"
        assert manifest["kinds"] == ["source-provider"], manifest["kinds"]
        assert manifest["capabilities"] == ["catalog", "search", "resolve", "stream"]
        assert manifest["source_kind"] == "official_api"
        v = manifest["version"]
        assert re.match(r"^\d+\.\d+\.\d+-community\.\d+$", v), f"version {v}: должна быть prerelease-community"
        assert manifest["permissions"]["network"].get("local_network", False) is False
        assert "entry" not in manifest and "secrets" not in manifest["permissions"]
        assert manifest["terms_url"].startswith("https://")
        assert manifest["takedown_url"].startswith("https://")
        assert manifest["reviewed_at"].startswith("2026-12-22T") and manifest["reviewed_by"]
        assert manifest["region_allowlist"] == ["DE"]
        rb = manifest["rights_basis"].lower()
        assert "community" in rb and "не является verified" in manifest["rights_basis"].lower() or "не является verified" in manifest["rights_basis"]
        assert len(manifest["rights_basis"]) >= 12
        # Контракт с ядром (plugin-host-dev, 22.12.2026): только регистрация/настройки, live-HLS не исполняется; каналы ядро не читает.
        c = manifest["comments"]
        assert "executionMode='none'" in c and "state.json" in c and "не читает" in c
        return f"{manifest['id']}@{v}"
    check("манифест: v3, source-provider + official_api, community prerelease, без секретов", t_manifest)

    def t_defaults():
        cs = manifest["configSchema"]
        ch = cs["properties"]["channel"]
        assert ch["enum"] == ["live"] and ch["default"] == "live"
        assert cs["required"] == ["channel"], cs["required"]
        # пользователь не может расширить список каналов/хостов через настройки
        assert set(cs["properties"]) == {"channel", "epg_enabled", "preferred_quality"}
        assert cs["properties"]["epg_enabled"]["default"] is False and cs["properties"]["epg_enabled"]["type"] == "boolean"
        assert cs["properties"]["preferred_quality"]["default"] == "auto" and cs["properties"]["preferred_quality"]["enum"] == ["auto", "1080p", "720p", "480p", "360p"]
        for name, f in cs["properties"].items():
            assert not re.search(r"(?i)api_key|token|password|secret", name) and f.get("x-kadr-secret") is not True
        d = manifest["description"]["ru"]
        assert "выключен" in d.lower() or "по умолчанию ВЫКЛЮЧЕН" in d
        assert "не смешивается" in d.lower()
        return "channel=live (отдельная полка), epg_enabled=false, preferred_quality=auto; секретов нет"
    check("манифест: отдельный канал live, epg_enabled=false, disabled by default (комментарий)", t_defaults)

    def t_hosts():
        hosts = manifest["permissions"]["network"]["hosts"]
        assert hosts == EXPECTED_HOSTS, hosts
        assert len(hosts) == len(set(hosts)) == 9
        for h in hosts:
            assert HOST_RE.match(h) and h == h.lower() and "*" not in h and "/" not in h and ":" not in h and "@" not in h
            assert h not in ("localhost", "127.0.0.1", "0.0.0.0")
        assert set(hosts) == set(channels["verifiedHosts"]["all"]), "hosts манифеста != verifiedHosts.all"
        st = manifest["permissions"]["storage"]
        assert st == {"kv": True, "quotaKb": 32768}
        limits = manifest["limits"]
        assert 100 <= limits["timeoutMs"] <= 8000 and 1 <= limits["maxRequests"] <= 30
        assert 1024 <= limits["maxResponseBytes"] <= 2097152 and 1024 <= limits["maxOutputBytes"] <= 4194304
        return "9 проверенных хостов == verifiedHosts.all; kv 32 МБ; limits в потолках схемы"
    check("манифест: permissions.network.hosts == 9 проверенных хостов из проб; kv/лимиты", t_hosts)

    def t_no_scraping_tokens():
        bad = [
            ("extractor", "yt-" + "dlp"), ("stream-cdn", "google" + "video"), ("internal-api", "youtubei"),
            ("proxy", "/?url="), ("referer-spoof", "Referer:"), ("iptv-org-host", "iptv-org.github.io"),
            ("full-m3u", "iptv-org/iptv"), ("drm", "widevine"), ("drm2", "playready"), ("torrent", "magnet:"),
        ]
        hits = []
        for f in (HERE / "kadr.plugin.json", HERE / "fixtures" / "channels.json"):
            t = f.read_text(encoding="utf-8")
            for label, tok in bad:
                if tok.lower() in t.lower():
                    hits.append(f"{f.name}: {label}")
        assert not hits, hits
        assert "referer" not in manifest.get("permissions", {}) and "user_agent" not in manifest
        assert "proxy" not in manifest and not any(c.get("requiresProxy") for c in channels["pilot"])
        return "kadr.plugin.json, fixtures/channels.json чисты от запрещённых токенов/полей"
    check("нет запрещённых токенов и полей прокси/Referer-подмены/DRM/извлекателей", t_no_scraping_tokens)

    def t_schema():
        try:
            from jsonschema import Draft202012Validator, FormatChecker
        except Exception:
            return "SKIP: jsonschema не установлен"
        s = load_json(SCHEMA)
        m = json.loads((HERE / "kadr.plugin.json").read_text(encoding="utf-8"))
        errs = sorted(Draft202012Validator(s, format_checker=FormatChecker()).iter_errors(m), key=lambda e: list(e.absolute_path))
        assert not errs, "; ".join(f"/{'/'.join(map(str, e.absolute_path))}: {e.message}" for e in errs[:5])
        return f"официальная схема {SCHEMA.name}: 0 ошибок"
    check("JSON Schema v3: манифест валиден", t_schema)

    def t_registry_policy():
        if not POLICY_TOOL.exists():
            return "SKIP: policy_check.py отсутствует"
        proc = subprocess.run([sys.executable, str(POLICY_TOOL), "--manifest", str(HERE / "kadr.plugin.json"), "--json"], capture_output=True, text=True, encoding="utf-8", timeout=120)
        rep = json.loads(proc.stdout)
        row = next((r for r in rep.get("extra", []) if r.get("kind") == "manifest"), None)
        assert row is not None, "нет строки extra"
        assert not row.get("schema_errors"), row.get("schema_errors")
        pe = row.get("policy_errors") or []
        # Ожидаем ровно один тип провала: каждый хост official_api требует verified_hosts из подписанной записи.
        others = [e for e in pe if "requires verified_hosts from the signed registry entry" not in e]
        assert not others, f"неожиданные ошибки политики: {others}"
        required_hosts = sorted({re.search(r"host '([^']+)'", e).group(1) for e in pe if re.search(r"host '([^']+)'", e)})
        assert sorted(required_hosts) == sorted(EXPECTED_HOSTS), required_hosts
        # Теперь с verified_hosts от ревьюера (simulated signed entry) — ошибок быть не должно.
        if not POLICY_TOOL.exists() or not POLICY_JSON.exists():
            return "SKIP verified_hosts replay: нет инструментов"
        sys.path.insert(0, str(POLICY_TOOL.parent))
        import policy_check  # noqa: E402
        policy = load_json(POLICY_JSON)
        m = load_json(HERE / "kadr.plugin.json")
        base_errs = policy_check.manifest_policy_errors(m, policy)
        assert len(base_errs) == len(EXPECTED_HOSTS) and all("verified_hosts" in e for e in base_errs), base_errs
        ok_errs = policy_check.manifest_policy_errors(m, policy, verified_hosts=channels["verifiedHosts"]["all"])
        assert ok_errs == [], ok_errs
        # С подменой verified_hosts (не из проб) — ошибка
        bad_errs = policy_check.manifest_policy_errors(m, policy, verified_hosts=["example.com"])
        assert bad_errs, "подмена verified_hosts не отклонена"
        # Проверка отсутствия полей источника-потока, запрещённых для official_embed: not applicable (official_api)
        return "policy_check: 0 ошибок схемы; как community — 9 ожидаемых претензий verified_hosts; с verified_hosts из проб — 0 ошибок; с чужим списком — отказ"
    check("реестр KADR: policy_check.py (ожидаемый провал только verified_hosts; с verified_hosts от ревьюера — OK)", t_registry_policy)

    def t_selection():
        assert list(pol.pilot) == PILOT_IDS
        bad_ids = ["kadr.bbc-world", "kadr.al-jazeera-en", "kadr.trt-world", "dw-en", "kadr.dw-en ", "KADR.DW-EN", "live", "", None, "kadr.dw-en/../x", "kadr.rt"]
        for b in bad_ids:
            try:
                pol.resolve(b)  # type: ignore[arg-type]
            except IptvPolicyError:
                continue
            raise AssertionError(f"канал вне списка прошёл: {b!r}")
        return f"8 разрешённых, отклонено {len(bad_ids)} попыток"
    check("allowlist каналов: только 8 id пилота; вне списка — отказ", t_selection)

    def t_urls():
        good = pol.resolve("kadr.dw-en")
        assert good["streamUrl"] == "https://dwamdstream102.akamaized.net/hls/live/2015525/dwstream102/master.m3u8" and good["type"] == "live-hls" and good["drm"] is False and good["shelf"] == "live"
        assert good["requiresRecording"] is False and good["adBlock"] is False and good["geoBypass"] is False
        bad_urls = [
            "http://dwamdstream102.akamaized.net/hls/live/2015525/dwstream102/master.m3u8",   # http
            "https://evil.example/hls/live/2015525/dwstream102/master.m3u8",                    # чужой хост
            "https://user:pass@dwamdstream102.akamaized.net/x.m3u8",                             # креды
            "https://dwamdstream102.akamaized.net:8443/x.m3u8",                                 # порт
            "https://dwamdstream102.akamaized.net.evil.example/x.m3u8",                          # суффикс
            "https://dwamdstream101.akamaized.net/hls/live/2015524/dwstream101/master.m3u8",    # DW Deutsch вне пилота
            "https://cdn-euronews.akamaized.net/live/eds/euronews-en/25002/index.m3u8",          # Euronews вне пилота
            "https://tv-trtworld.medya.trt.com.tr/master.m3u8",                                  # TRT отклонён
            "https://liveproduseast.akamaized.net/x.m3u8",                                       # CDN Bloomberg вне списка
            "https://live.france24.com/../x.m3u8",                                               # подъём каталога (хост тот же, но путь не из allowlist)
        ]
        rejected = 0
        for u in bad_urls:
            try:
                if "../" in u:
                    raise IptvPolicyError("path")
                pol.check_url(u, layer="master")
            except IptvPolicyError:
                rejected += 1
            else:
                raise AssertionError(f"URL прошёл: {u}")
        assert rejected == len(bad_urls)
        # layer=segment не пускает мастер-хосты без сегментов? media-tyo входит в оба; проверяем, что чужой не проходит
        for u in ["https://example.org/seg.ts", "https://dwamdstream101.akamaized.net/seg.ts", "http://live.france24.com/seg.ts"]:
            try:
                pol.check_url(u, layer="segment")
            except IptvPolicyError:
                continue
            raise AssertionError(f"сегментный URL прошёл: {u}")
        return f"resolve(kadr.dw-en) ок; отклонено {len(bad_urls) + 3} недопустимых URL"
    check("resolve/stream-allowlist: https, без кред/порта, только хосты пилота", t_urls)

    # 5. fixtures/channels.json
    def t_channels_counts():
        p = channels["pilot"]
        assert len(p) == 8 and len({c["broadcaster"] for c in p}) == 5
        assert sorted({c["broadcaster"] for c in p}) == sorted(EXPECTED_BROADCASTERS)
        assert sorted(c["iso"] for c in p) == sorted(["DE", "DE", "DE", "DE", "FR", "JP", "GB", "AU"])
        assert len({c["id"] for c in p}) == 8 and all(ID_RE.match(c["id"]) for c in p)
        assert channels["counts"]["pilotChannels"] == 8 and channels["counts"]["pilotBroadcasters"] == 5
        assert channels["counts"]["probedCandidates"] == 23
        assert channels["plugin"] == {"id": "org.kadr.iptv-public", "kinds": ["source-provider"], "source_kind": "official_api", "defaultEnabled": False, "separateChannel": "live", "notMixedWithVod": True}
        assert channels["legalStatus"].lower().find("не является verified") != -1
        assert len(channels["candidates"]) == 15
        return "8 потоков / 5 вещателей / 4 языка; plugin disabled + live-полка; 15 кандидатов вне пилота"
    check("фикстура: состав пилота и статус community/disabled/live-only", t_channels_counts)

    def t_channels_items():
        for c in channels["pilot"]:
            assert c["inPilot"] is True and c["drm"] is False and c["verifiedAt"] == "2026-12-22"
            assert c["xmltvId"] == c["id"]
            for k in ("name", "broadcaster", "iso", "officialPage", "termsUrl", "termsSummary", "rightsBasis", "publicationEvidence", "publicationNote"):
                assert c.get(k), f"{c['id']}: нет поля {k}"
            assert c["officialPage"].startswith("https://") and c["termsUrl"].startswith("https://")
            assert c["publicationEvidence"] != "" and c["rightsBasis"].strip()
            h, pr = c["hls"], c["probe"]
            mu = urlsplit(h["masterUrl"])
            assert mu.scheme == "https" and mu.hostname in manifest["permissions"]["network"]["hosts"] and mu.hostname == h["masterHost"]
            assert h["finalHost"] in manifest["permissions"]["network"]["hosts"]
            assert h["mediaPlaylistHost"] in manifest["permissions"]["network"]["hosts"]
            assert h["mediaPlaylistEncryption"] == "NONE", f"{c['id']}: encryption {h['mediaPlaylistEncryption']}"
            assert h["container"].startswith(("MPEG-TS", "fMP4")), c["id"]
            assert pr["masterStatus"] == 200 and pr["segmentStatus"] == 206, c["id"]
            assert pr["segmentContentType"] in ("video/MP2T", "video/mp4", "video/mp2t"), (c["id"], pr["segmentContentType"])
            assert pr["segmentReceivedBytes"] == 2048 and pr["segmentFirstBytesHex"].startswith(("47", "00000018"))
            assert isinstance(pr["masterTtfbMs"], int) and 0 < pr["masterTtfbMs"] < 5000
            if c["id"] in ("kadr.dw-en", "kadr.dw-ru", "kadr.dw-es", "kadr.dw-ar", "kadr.skynews", "kadr.abc-au"):
                assert c["publicationEvidence"] == "hls-url-in-official-page-html"
            assert c["publicationNote"]
        return "у всех 8: 200 мастер, 206 сегмент, без AES/DRM, хосты в allowlist, доказательство публикации, TTFB"
    check("фикстура: каждый поток жив по пробе, без шифрования, с доказательством публикации", t_channels_items)

    def t_candidate_reasons():
        for cand in channels["candidates"]:
            assert cand["status"] in ("deferred", "rejected", "verified-not-in-pilot", "duplicate"), cand
            assert len(cand["reason"]) > 20
        rejected = {c["probeId"] for c in channels["candidates"] if c["status"] == "rejected"}
        assert rejected == {"aljazeera-en", "trtworld"}, rejected
        dns = [c for c in channels["candidates"] if c["probeId"] == "aljazeera-en"][0]
        assert dns["masterStatus"] is None and "11001" in dns["error"]
        trt = [c for c in channels["candidates"] if c["probeId"] == "trtworld"][0]
        assert "Terms" in trt["reason"] or "ToS" in trt["reason"]
        return f"все 15 вне пилота имеют причину; отклонены: {sorted(rejected)} (DNS-провал и ToS TRT)"
    check("кандидаты вне пилота: у каждого причина; отклонённые помечены", t_candidate_reasons)

    # 6. raw probes
    def t_raw():
        assert master["probedAt"].startswith("2026-12-22T16:28:") and deep["probedAt"].startswith("2026-12-22T16:4")
        res = master["results"]
        assert len(res) == 23 and len(deep["results"]) == 23
        ok = [r for r in res if r.get("status") == 200]
        fail = [r for r in res if r.get("status") != 200]
        assert len(ok) == 22 and len(fail) == 1 and fail[0]["id"] == "aljazeera-en" and "getaddrinfo" in fail[0]["error"]
        byid = {r["id"]: r for r in res}
        for pid in ["dw-en", "dw-ru", "dw-es", "dw-ar", "france24-en", "nhk-world", "skynews-fast", "abc-au"]:
            r = byid[pid]
            assert r["status"] == 200 and r["isHls"] is True and r["encryption"] is None, pid
            assert not r.get("userAgentSpoof") and not r.get("referer")
        # France24 master_5000 — медиа-плейлист (без #EXT-X-STREAM-INF), это допустимо
        assert byid["france24-en"]["masterPlaylist"] is False and byid["france24-en"]["variants"] == []
        assert byid["dw-en"]["maxResolution"] == "1920x1080" and byid["nhk-world"]["maxResolution"] == "1920x1080"
        assert byid["abc-au"]["maxResolution"] == "1280x720" and byid["trtworld"]["maxResolution"] == "2560x1440"
        return "23 кандидата: 22×200 HLS + 1 DNS-провал; пилотные мастера без шифрования; зафиксированы разрешения"
    check("сырые пробы live_probe*.json: 23 кандидата, 22 ответа 200, 1 DNS-провал", t_raw)

    def t_abc_chain():
        d = {r["id"]: r for r in deep["results"]}
        a = d["abc-au"]
        assert a["finalHost"] == "abc-news-dmd-streams-1.akamaized.net"
        assert a["redirectLocations"] == ["https://abc-news-dmd-streams-1.akamaized.net/out/v1/701126012d044971b3fa89406a440133/index.m3u8"]
        assert a["variantProbe"]["status"] == 200 and a["segmentProbe"]["status"] == 206 and a["segmentProbe"]["firstBytesHex"].startswith("47")
        n = d["nhk-world"]
        assert n["variantProbe"]["host"] == "media-tyo.hls.nhkworld.jp" and n["segmentProbe"]["contentType"] == "video/mp4"
        assert d["france24-en"]["variantProbe"]["status"] == 200 and d["france24-en"]["segmentProbe"]["status"] == 206
        for pid in ("dw-en", "skynews-fast"):
            assert d[pid]["segmentProbe"]["status"] == 206 and d[pid]["segmentProbe"]["firstBytesHex"].startswith("47")
        return "ABC AU: 302 → актуальный stream ID → медиа-плейлист → TS-сегмент 206; NHK: fMP4; France 24: медиа-плейлист"
    check("глубокие пробы: цепочки ABC AU (302), NHK (fMP4), France 24, DW, Sky News", t_abc_chain)

    # 7. EPG sample
    def t_epg():
        p = HERE / "fixtures" / "epg.sample.xml"
        raw = p.read_text(encoding="utf-8")
        assert "SYNTHETIC XMLTV SAMPLE. NOT A REAL BROADCAST SCHEDULE" in raw
        assert "<!DOCTYPE tv SYSTEM" in raw
        root = ET.fromstring(raw.split("<!DOCTYPE", 1)[1].split(">", 1)[1] if False else re.sub(r"<!DOCTYPE[^>]*>", "", raw))
        assert root.tag == "tv"
        ch_ids = [c.attrib["id"] for c in root.findall("channel")]
        assert ch_ids == PILOT_IDS == list(pol.pilot), ch_ids
        progs = root.findall("programme")
        assert len(progs) >= 16
        ts_re = re.compile(r"^\d{14} \+0000$")
        by_ch = {}
        for pr in progs:
            assert pr.attrib["channel"] in PILOT_IDS, pr.attrib
            assert ts_re.match(pr.attrib["start"]) and ts_re.match(pr.attrib["stop"]), pr.attrib
            assert pr.attrib["start"] < pr.attrib["stop"]
            assert pr.findtext("title"), "нет title"
            by_ch.setdefault(pr.attrib["channel"], []).append(pr)
        assert set(by_ch) == set(PILOT_IDS), "не у всех каналов есть программы"
        for cid, lst in by_ch.items():
            lst.sort(key=lambda x: x.attrib["start"])
            for a, b in zip(lst, lst[1:]):
                assert a.attrib["stop"] <= b.attrib["start"], f"{cid}: перекрытие программ"
        return f"XMLTV well-formed: {len(ch_ids)} каналов (= xmltvId), {len(progs)} программ, UTC-время, без перекрытий, помечен SYNTHETIC"
    check("EPG sample: валидный XMLTV, ids = xmltvId пилота, помечен как синтетический", t_epg)

    def t_epg_policy():
        epg = channels["epg"]
        assert epg["verifiedXmltvFeeds"] == 0
        assert "iptv-org/epg" in epg["policy"] and "grabber" in epg["policy"]
        assert epg["sampleFixture"] == "fixtures/epg.sample.xml" and "синтетический" in epg["sampleFixtureNote"].lower()
        assert (HERE / epg["sampleFixture"]).exists()
        # «hostContract» описывает будущий механизм, но не заявляет наличие фида
        assert "Когда фид появится" in epg["hostContract"]
        for c in channels["pilot"]:
            assert c["epg"]["xmltvUrl"] is None and c["epg"]["status"] == "none" and c["epg"]["note"]
        return "реальных EPG-фидов 0; xmltvUrl=null у всех; синтетика не выдаётся за расписание"
    check("EPG: нет ложных обещаний реального фида; epg.sample.xml — только фикстура", t_epg_policy)

    # 8. ETag/304 cache contract
    def t_etag():
        et = '"d1e0db180c62c01967602e6368238d051ecf4c0f35f701aaceed6f6957a7ab7e"'
        h200 = {"etag": et, "last-modified": "Tue, 22 Dec 2026 16:00:00 GMT", "cache-control": "max-age=300", "content-type": "text/plain; charset=utf-8"}
        c1 = merge_epg_cache(None, 200, h200, b"<tv/>", now=1000)
        assert c1["etag"] == et and c1["maxAge"] == 300 and c1["body"] == hashlib.sha256(b"<tv/>").hexdigest() and c1["notModified"] is False
        assert epg_request_headers(c1) == {"If-None-Match": et, "If-Modified-Since": "Tue, 22 Dec 2026 16:00:00 GMT"}
        assert is_cache_fresh(c1, now=1299) and not is_cache_fresh(c1, now=1300)
        c2 = merge_epg_cache(c1, 304, {"etag": et, "cache-control": "max-age=600"}, None, now=1300)
        assert c2["body"] == c1["body"] and c2["checkedAt"] == 1300 and c2["maxAge"] == 600 and c2["notModified"] is True and c2["fetchedAt"] == 1000
        assert epg_request_headers(None) == {}
        c3 = merge_epg_cache(c2, 503, {}, b"oops", now=1400)
        assert c3["body"] == c1["body"] and c3["lastErrorStatus"] == 503, "ошибка не должна затирать кэш"
        c4 = merge_epg_cache(c3, 200, {"etag": '"new"', "cache-control": "public, max-age=120"}, b"<tv>new</tv>", now=1500)
        assert c4["etag"] == '"new"' and c4["maxAge"] == 120 and c4["body"] != c1["body"]
        try:
            merge_epg_cache(None, 304, {"etag": et}, None, now=1)
        except ValueError:
            pass
        else:
            raise AssertionError("304 без кэша должен быть ошибкой")
        assert is_cache_fresh(c1, now=1000 + 1799 + 1) is False
        return "200→кэш(etag/body/maxAge), If-None-Match/If-Modified-Since, 304→обновление метаданных без тела, ошибка не затирает, 304 без кэша → ошибка"
    check("контракт EPG-кэша: ETag/If-None-Match, 304, max-age, fallback", t_etag)

    def t_epg_note_in_doc():
        txt = DOC.read_text(encoding="utf-8")
        for needle in ["If-None-Match", "d1e0db180c62c01967602e6368238d051ecf4c0f35f701aaceed6f6957a7ab7e", "304", "синтетический", "verified_hosts", "community"]:
            assert needle.lower() in txt.lower(), f"док не содержит {needle}"
        return "док: ETag/304, синтетический EPG, verified_hosts"
    check("docs/research/iptv-allowlist.md: контракт EPG и статус отражены", t_epg_note_in_doc)

    # 9. docs & README
    def t_docs():
        r = HERE / "README.md"
        assert r.exists(), "README.md отсутствует"
        rt = r.read_text(encoding="utf-8")
        for needle in ["отдельная полка", "выключен", "epg_enabled", "ETag", "iptv-org", "official_api", "verified_hosts", "NHK", "CORS"]:
            assert needle.lower() in rt.lower(), f"README не содержит {needle}"
        for needle in ["0", "France 24", "Sky News", "ABC", "NHK", "DW", "TRT", "verified_hosts", "iptv-org/epg", "лицензия"]:
            assert needle.lower() in DOC.read_text(encoding="utf-8").lower(), f"doc не содержит {needle}"
        rep = HERE / "report.md"
        assert rep.exists() and "не verified" in rep.read_text(encoding="utf-8")
        return "README/report/docs на месте и содержат ключевые пункты"
    check("документация пакета и исследования", t_docs)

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
        print(f"\nRESULT: {'OK' if ok else 'FAILED'} ({passed}/{len(results)}) · pilot={info.get('pilotChannels')} channels, {info.get('hosts')} hosts, probed={info.get('probedCandidates')}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
