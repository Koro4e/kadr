#!/usr/bin/env python3
"""KADR · бот-ресерчер источников высокого качества.

Что делает:
  1. Ищет тайтл по всем включённым онлайн-провайдерам KADR
     (POST /api/sources/search {q, page}).
  2. Каждого playable-кандидата резолвит (POST /api/sources/resolve) и читает
     РЕАЛЬНЫЙ HLS-мастер: RESOLUTION/BANDWIDTH вариантов и аудиодорожки.
     Метаданные поиска у провайдеров часто пустые (height=0), поэтому
     сортировать по ним нельзя — качество берём из манифеста.
  3. Ранжирует источники по максимальному разрешению, затем по битрейту и
     числу озвучек; печатает таблицу и сохраняет JSON-отчёт в
     data/source-research/<slug>.json. В отчёте есть ready=true URL лучшего
     источника и список всего, что выше 720p.

Примеры:
  python tools/hq_researcher.py "Во все тяжкие" --season 1 --episode 2
  python tools/hq_researcher.py "Интерстеллар"
  python tools/hq_researcher.py "Аркейн" --json-only
  python tools/hq_researcher.py "Во все тяжкие" --max 20 --pages 2 --json-out data/source-research

Ставить рядом нечего — только стандартная библиотека Python 3.10+.
Сервисы KADR должны быть запущены (tools/serve.ps1): API на 127.0.0.1:8788.
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

DEFAULT_API = "http://127.0.0.1:8788"
ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = ROOT / "data" / "source-research"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) KADR-HQ-Research/1.0"
MANIFEST_CAP = 600_000

# Провайдеры, чей резолвер понимает суффикс серии `page|s=N|e=M`.
EP_SUFFIX_PROVIDERS = ("org.kadr.lordfilm", "org.kadr.kinobase")

PROVIDER_NAMES = {
    "org.kadr.lordfilm": "LordFilm",
    "org.kadr.kinobase": "Kinobase",
    "org.kadr.vidlink": "Vidlink",
    "org.kadr.dailymotion": "Dailymotion",
    "org.kadr.rutube": "Rutube",
    "org.kadr.ua-official": "UA Official",
    "org.kadr.archive-public-domain": "Archive",
    "org.kadr.lampac.nextgen": "Lampac",
    "source.lampac.nextgen": "Lampac",
}


def provider_name(provider: str) -> str:
    if provider in PROVIDER_NAMES:
        return PROVIDER_NAMES[provider]
    return re.sub(r"^org\.kadr\.", "", provider).replace("-", " ").replace("_", " ").title()


_TRANSLIT = {
    "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "e", "ж": "zh", "з": "z",
    "и": "i", "й": "y", "к": "k", "л": "l", "м": "m", "н": "n", "о": "o", "п": "p", "р": "r",
    "с": "s", "т": "t", "у": "u", "ф": "f", "х": "h", "ц": "c", "ч": "ch", "ш": "sh", "щ": "sch",
    "ъ": "", "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya",
    "і": "i", "ї": "i", "є": "e", "ґ": "g",
}


def slugify(text: str) -> str:
    out = "".join(_TRANSLIT.get(ch, ch) for ch in text.lower())
    out = re.sub(r"[^a-z0-9]+", "-", out).strip("-")
    return out[:60] or "title"


def api_post(api: str, path: str, payload: dict, timeout: float) -> dict:
    req = urllib.request.Request(
        api.rstrip("/") + path,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json", "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8", "replace"))
    if not isinstance(data, dict):
        raise ValueError("API вернул не объект JSON")
    return data


def fetch_text(url: str, timeout: float, cap: int = MANIFEST_CAP) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "*/*"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read(cap)
    return raw.decode("utf-8", "replace")


_ATTR_RE = re.compile(r'([A-Z0-9-]+)=("[^"]*"|[^,]*)')


def _attrs(line: str) -> dict[str, str]:
    return {m.group(1): m.group(2).strip('"') for m in _ATTR_RE.finditer(line)}


def parse_master(text: str) -> dict:
    """Разобрать HLS-мастер: варианты (разрешение/битрейт) и аудиодорожки."""
    variants: list[dict] = []
    audio: list[str] = []
    subtitles = 0
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith("#EXT-X-STREAM-INF:"):
            a = _attrs(line[len("#EXT-X-STREAM-INF:"):])
            width = height = 0
            res = a.get("RESOLUTION", "")
            if "x" in res.lower():
                try:
                    width, height = (int(x) for x in res.lower().split("x", 1))
                except ValueError:
                    width = height = 0
            bw = 0
            try:
                bw = int(a.get("BANDWIDTH", "0") or 0)
            except ValueError:
                bw = 0
            variants.append(
                {
                    "width": width,
                    "height": height,
                    "bandwidth_kbps": round(bw / 1000),
                    "codecs": a.get("CODECS", ""),
                }
            )
        elif line.startswith("#EXT-X-MEDIA:"):
            a = _attrs(line[len("#EXT-X-MEDIA:"):])
            kind = a.get("TYPE", "")
            if kind == "AUDIO":
                name = a.get("NAME", "").strip()
                if name and name not in audio:
                    audio.append(name)
            elif kind == "SUBTITLES":
                subtitles += 1
    dedup: dict[tuple[int, int, int], dict] = {}
    for v in variants:
        key = (v["height"], v["width"], v["bandwidth_kbps"])
        dedup.setdefault(key, v)
    variants = sorted(dedup.values(), key=lambda v: (v["height"], v["bandwidth_kbps"]), reverse=True)
    return {
        "variants": variants,
        "max_height": max((v["height"] for v in variants), default=0),
        "max_bandwidth_kbps": max((v["bandwidth_kbps"] for v in variants), default=0),
        "audio_tracks": audio,
        "subtitle_tracks": subtitles,
    }


def episode_item_id(candidate: dict, season: int | None, episode: int | None) -> str:
    item_id = str(candidate.get("item_id") or "")
    provider = str(candidate.get("provider") or "")
    if season is not None and episode is not None and provider in EP_SUFFIX_PROVIDERS:
        return f"{item_id}|s={season}|e={episode}"
    return item_id


def probe_candidate(
    api: str,
    candidate: dict,
    season: int | None,
    episode: int | None,
    timeout: float,
    request_timeout: float,
) -> dict:
    provider = str(candidate.get("provider") or "")
    quality = candidate.get("quality") or {}
    search_height = int(quality.get("height") or 0)
    record: dict = {
        "provider": provider,
        "provider_name": provider_name(provider),
        "title": str(candidate.get("title") or ""),
        "item_id": episode_item_id(candidate, season, episode),
        "protocol": str(candidate.get("protocol") or ""),
        "search_height": search_height,
        "search_score": candidate.get("score"),
        "max_height": 0,
        "max_bandwidth_kbps": 0,
        "audio_count": 0,
        "audio_tracks": [],
        "variants": [],
        "play_url": None,
        "resolve_ms": None,
        "error": None,
    }
    t0 = time.monotonic()
    try:
        res = api_post(
            api,
            "/api/sources/resolve",
            {"pluginId": provider, "itemId": record["item_id"], "candidate_id": candidate.get("id")},
            request_timeout,
        )
    except Exception as e:  # noqa: BLE001
        record["error"] = f"resolve: {e}"[:240]
        return record
    record["resolve_ms"] = round((time.monotonic() - t0) * 1000)
    if res.get("ok") is False or res.get("available") is False:
        reason = res.get("reason") or res.get("error") or res.get("message") or "unavailable"
        record["error"] = f"resolve: {reason}"[:240]
        return record
    play_url = str(res.get("playUrl") or res.get("play_url") or "")
    if not play_url:
        record["error"] = "resolve: пустой playUrl"
        return record
    if play_url.startswith("/"):
        play_url = api.rstrip("/") + play_url
    record["play_url"] = play_url
    protocol = str(res.get("protocol") or candidate.get("protocol") or "").lower()
    record["protocol"] = protocol
    record["resolve_ms"] = round((time.monotonic() - t0) * 1000)

    # Реальное качество читаем только из HLS-мастера. MP4/WebM отдаём как есть.
    if protocol != "hls" and ".m3u8" not in play_url.lower() and "/lfstream" not in play_url:
        record["max_height"] = search_height
        return record
    text = ""
    try:
        text = fetch_text(play_url, timeout)
    except Exception as e:  # noqa: BLE001
        proxy_url = str(res.get("proxyUrl") or res.get("proxy_url") or "")
        if proxy_url:
            if proxy_url.startswith("/"):
                proxy_url = api.rstrip("/") + proxy_url
            try:
                text = fetch_text(proxy_url, timeout)
            except Exception:  # noqa: BLE001
                record["error"] = f"manifest: {e}"[:240]
                return record
        else:
            record["error"] = f"manifest: {e}"[:240]
            return record
    if "#EXTM3U" not in text:
        record["error"] = "manifest: ответ не похож на m3u8"
        return record
    parsed = parse_master(text)
    record["variants"] = parsed["variants"]
    record["max_height"] = parsed["max_height"] or search_height
    record["max_bandwidth_kbps"] = parsed["max_bandwidth_kbps"]
    record["audio_tracks"] = parsed["audio_tracks"]
    record["audio_count"] = len(parsed["audio_tracks"])
    if parsed["max_height"] == 0 and not parsed["variants"]:
        # Медиа-плейлист без вариантов (один уровень) — это не ошибка, просто нет RESOLUTION.
        record["note"] = "single-variant playlist"
    return record


def rank_key(rec: dict) -> tuple:
    return (
        0 if not rec.get("error") else 1,
        -int(rec.get("max_height") or 0),
        -int(rec.get("max_bandwidth_kbps") or 0),
        -int(rec.get("audio_count") or 0),
        -float(rec.get("search_score") or 0),
    )


def collect_candidates(api: str, query: str, pages: int, timeout: float, max_candidates: int) -> list[dict]:
    seen: set[tuple[str, str]] = set()
    out: list[dict] = []
    for page in range(1, max(1, pages) + 1):
        try:
            data = api_post(api, "/api/sources/search", {"q": query, "page": page}, timeout)
        except Exception as e:  # noqa: BLE001
            raise SystemExit(f"Поиск не удался (страница {page}): {e}")
        if data.get("ok") is False:
            raise SystemExit(f"Поиск вернул ошибку: {data.get('reason') or data.get('error')}")
        cands = data.get("candidates") or []
        for c in cands:
            if not isinstance(c, dict) or not c.get("playable", True):
                continue
            key = (str(c.get("provider") or ""), str(c.get("item_id") or ""))
            if key in seen:
                continue
            seen.add(key)
            out.append(c)
            if len(out) >= max_candidates:
                return out
        if len(cands) < 8:
            break
    return out


def print_table(report: dict) -> None:
    results = report["results"]
    if not results:
        print("Кандидатов не найдено.")
        return
    header = ("#", "Качество", "Битрейт", "Аудио", "Провайдер", "Кандидат")
    rows: list[tuple[str, ...]] = []
    for i, r in enumerate(results, 1):
        if r.get("error"):
            qual = "ошибка"
            kbps = ""
            audio = ""
        else:
            qual = f"{r['max_height']}p" if r.get("max_height") else "?"
            kbps = f"{r['max_bandwidth_kbps']} kbps" if r.get("max_bandwidth_kbps") else "—"
            audio = str(r.get("audio_count") or "—")
        title = r.get("title") or ""
        if len(title) > 38:
            title = title[:36].rstrip() + "…"
        rows.append((str(i), qual, kbps, audio, r.get("provider_name") or r.get("provider") or "", title))
    widths = [max(len(header[c]), *(len(row[c]) for row in rows)) for c in range(len(header))]
    fmt = "  ".join(f"{{:<{w}}}" for w in widths)
    print(fmt.format(*header))
    print("  ".join("-" * w for w in widths))
    for row in rows:
        print(fmt.format(*row))
    errors = [r for r in results if r.get("error")]
    if errors:
        print("\nОшибки резолва:")
        for r in errors:
            print(f"  - {r.get('provider_name')}: {r.get('error')}")


def main(argv: list[str] | None = None) -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:  # noqa: BLE001
        pass
    ap = argparse.ArgumentParser(
        prog="hq_researcher.py",
        description="KADR: находит онлайн-источники высокого качества (реальный HLS-мастер, а не метаданные поиска).",
    )
    ap.add_argument("title", nargs="+", help="название тайтла (можно несколько слов)")
    ap.add_argument("--season", type=int, default=None, help="сезон для сериала (вместе с --episode)")
    ap.add_argument("--episode", type=int, default=None, help="серия для сериала (вместе с --season)")
    ap.add_argument("--api", default=DEFAULT_API, help=f"база API KADR (по умолчанию {DEFAULT_API})")
    ap.add_argument("--pages", type=int, default=1, help="сколько страниц поиска запросить (по 8 кандидатов)")
    ap.add_argument("--max", type=int, default=16, help="максимум кандидатов на резолв")
    ap.add_argument("--timeout", type=float, default=20.0, help="таймаут чтения манифеста, с")
    ap.add_argument("--resolve-timeout", type=float, default=90.0, help="таймаут resolve на кандидата, с")
    ap.add_argument("--json-out", default=str(DEFAULT_OUT), help="папка для JSON-отчёта (или '-' — не писать файл)")
    ap.add_argument("--json-only", action="store_true", help="печатать только JSON-отчёт")
    args = ap.parse_args(argv)

    if (args.season is None) != (args.episode is None):
        ap.error("--season и --episode указываются вместе")
    query = " ".join(args.title).strip()

    candidates = collect_candidates(args.api, query, args.pages, args.resolve_timeout, args.max)
    results: list[dict] = []
    for c in candidates:
        rec = probe_candidate(args.api, c, args.season, args.episode, args.timeout, args.resolve_timeout)
        results.append(rec)
    results.sort(key=rank_key)
    for i, r in enumerate(results, 1):
        r["rank"] = i
    ok_results = [r for r in results if not r.get("error")]
    best = ok_results[0] if ok_results else None
    report = {
        "query": query,
        "season": args.season,
        "episode": args.episode,
        "generated_at": _dt.datetime.now().isoformat(timespec="seconds"),
        "api": args.api,
        "candidate_count": len(candidates),
        "results": results,
        "best": best,
        "above_720p": [r for r in ok_results if int(r.get("max_height") or 0) > 720],
    }

    if args.json_out and args.json_out != "-":
        out_dir = Path(args.json_out)
        if not out_dir.is_absolute():
            out_dir = ROOT / out_dir
        out_dir.mkdir(parents=True, exist_ok=True)
        suffix = f"-s{args.season:02d}e{args.episode:02d}" if args.season is not None and args.episode is not None else ""
        out_file = out_dir / f"{slugify(query)}{suffix}.json"
        out_file.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        report["_file"] = str(out_file)
    else:
        report["_file"] = None

    if args.json_only:
        printable = {k: v for k, v in report.items() if not k.startswith("_")}
        print(json.dumps(printable, ensure_ascii=False, indent=2))
        return 0

    ep = f" · S{args.season}E{args.episode}" if args.season is not None else ""
    print(f"KADR · ресерчер источников — «{query}»{ep}")
    print(f"API: {args.api} · кандидатов: {len(candidates)}")
    print()
    print_table(report)
    print()
    if best:
        print(
            f"Итог: лучшее качество — {best['provider_name']}, "
            f"{best.get('max_height') or '?'}p"
            + (f" ({best['max_bandwidth_kbps']} kbps)" if best.get("max_bandwidth_kbps") else "")
            + (f", озвучек: {best['audio_count']}" if best.get("audio_count") else "")
            + "."
        )
        print(f"Источников выше 720p: {len(report['above_720p'])} из {len(ok_results)}.")
        print(f"Выбрать его в плеере: кнопка «Источник» → строка {best['provider_name']}.")
    else:
        print("Итог: ни один кандидат не разрешился.")
    if report["_file"]:
        print(f"Отчёт: {report['_file']}")
    return 0 if best else 2


if __name__ == "__main__":
    raise SystemExit(main())
