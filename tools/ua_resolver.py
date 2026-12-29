"""Мини-сервис извлечения HLS для украинских CDN (hdvbua.pro, ashdi.vip).

Зачем: движок KADR декларативный — он умеет JSON-API, но не HTML. Эти сайты
отдают ссылку на поток только внутри HTML страницы плеера. Сервис делает ровно
эту работу: GET страницы → регексп → JSON { "url": "...m3u8" }.

Запуск:  python ua_resolver.py [--port 8790]
Затем:   http://127.0.0.1:8790/resolve?provider=hdvbua&id=74574
         http://127.0.0.1:8790/resolve?provider=ashdi&id=312627
         http://127.0.0.1:8790/search?provider=eneyida&q=matrix
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import os
import queue
import re
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
try:
    import winreg
except Exception:  # noqa: BLE001
    winreg = None
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Cloudflare обходится ТОЛЬКО подменой TLS-отпечатка, не заголовками.
# curl_cffi необязателен: без него uakino/kinoukr просто выпадут из выдачи.
try:
    from curl_cffi import requests as cf_requests
except Exception:  # noqa: BLE001
    cf_requests = None

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

# Детальные страницы тянем параллельно и быстро: движок KADR ждёт ряд
# ограниченное время, а тут до десятка карточек на один запрос.
TIMEOUT = 12

# Минимальная длительность, чтобы считать ролик фильмом, а не трейлером.
# 40 минут: короче — это трейлер, клип, обзор или нарезка.
MIN_TITLE_SECONDS = 40 * 60

# Порог «это не трейлер» для уже найденного потока. Ниже — ролик.
# 10 минут: серия сериала так не выглядит, а трейлер почти всегда короче.
TRAILER_SECONDS = 10 * 60
SEARCH_TIMEOUT = 40
DETAIL_WORKERS = 8
MAX_ITEMS = 8

# provider -> (site origin used as Referer, путь страницы плеера)
PLAYERS = {
    "hdvbua": ("https://hdvbua.pro", "https://hdvbua.pro/vid/{id}"),
    "ashdi": ("https://ashdi.vip", "https://ashdi.vip/vod/{id}"),
}

# provider -> сайт, у которого есть POST-поиск (DLE-форма)
SEARCH = {
    "eneyida": ("https://eneyida.tv", r'<a[^>]+href="(https?://eneyida\.tv/\d+-[^"]+\.html)"'),
    # ashdi-контент ищется через зеркала-каталоги: klonua.com и uafilm.tv
    # (тот же DLE-движок, карточки ведут на klonua.com).
    "ashdi": ("https://klonua.com", r'<a[^>]+href="(https?://klonua\.com/[a-z]+/\d+-[^"]+\.html)"'),
    # uafilm.tv — витрина-редирект: поиск на нём молча отдаёт главную страницу
    # (весь каталог, 268 ссылок), поэтому «Интерстеллар» возвращал случайные
    # фильмы. Ищем на klonua.com — том же движке, но с рабочим поиском.
    "uafilm": ("https://klonua.com", r'<a[^>]+href="(https?://klonua\.com/[a-z]+/\d+-[^"]+\.html)"'),
    # uakino за Cloudflare: нужен TLS-отпечаток (см. cf_fetch), а поиск
    # проходит только POST-ом в прогретой сессии на /ua/.
    "uakino": ("https://uakino.best", r'class="movie-title"\s+href="([^"]+)"'),
    # kinoukr: поиск требует логина, поэтому только каталог.
    "kinoukr": ("https://kinoukr.tv", r'href="(?:https?://kinoukr\.tv)?(/\d+-[^"]+\.html)"'),
}

# Откуда брать id плеера на странице фильма
IFRAME_PATTERNS = {
    "hdvbua": r'<iframe[^>]+src="(https://hdvbua\.pro/vid/\d+[^"]*)"',
    "ashdi": r'<iframe[^>]+src="(https://ashdi\.vip/vod/\d+[^"]*)"',
}


def fetch(
    url: str,
    referer: str | None = None,
    data: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> str:
    headers = {"User-Agent": UA, **(headers or {})}
    if referer:
        headers["Referer"] = referer
    if data is not None:
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    req = urllib.request.Request(url, data=data, headers=headers)
    # Для POST поиска (форма + первая страница) даём больше времени.
    timeout = SEARCH_TIMEOUT if data is not None else TIMEOUT
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", "replace")


def cf_fetch(url: str, referer: str | None = None) -> str:
    """GET через TLS-отпечаток Chrome (curl_cffi) — единственный рабочий
    способ пройти Cloudflare на uakino/kinoukr."""
    if cf_requests is None:
        raise RuntimeError("curl_cffi is not installed")
    headers = {
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "ru-RU,ru;q=0.9,uk;q=0.8,en;q=0.7",
    }
    if referer:
        headers["Referer"] = referer
    session = cf_requests.Session(impersonate="chrome")
    resp = session.get(url, headers=headers, timeout=TIMEOUT, allow_redirects=True)
    if resp.status_code >= 400:
        raise urllib.error.HTTPError(url, resp.status_code, "cf_fetch failed", None, None)
    return resp.text


def smart_fetch(url: str, referer: str | None = None) -> str:
    """Сначала обычный запрос; на 403 — повтор с TLS-отпечатком.

    Так Cloudflare-сайты подхватываются автоматически, а остальные не платят
    за лишний TLS-стек.
    """
    try:
        return fetch(url, referer=referer)
    except urllib.error.HTTPError as e:
        if e.code not in (403, 429, 503) or cf_requests is None:
            raise
        return cf_fetch(url, referer=referer)


def extract_hls(html: str) -> list[str]:
    """Все .m3u8 из HTML, в порядке появления, без дублей."""
    found = re.findall(r'https?://[^\s"\'<>\\]+\.m3u8[^\s"\'<>\\]*', html)
    out: list[str] = []
    for url in found:
        url = url.replace("\\/", "/")
        if url not in out:
            out.append(url)
    # Мастер-плейлист обычно содержит /hls/index.m3u8 или путь без /1080/
    out.sort(key=lambda u: (0 if "index.m3u8" in u else 1, len(u)))
    return out


# Плеер ashdi/hdvbua держит трейлер рядом с фильмом, в отдельной папке вида
# /media1/hls/trailers/<slug>/. Если не отсечь, пользователь вместо фильма
# получает двухминутный ролик — и это неотличимо от «фильма» в интерфейсе.
TRAILER_MARKERS = ("/trailers/", "/trailer/", "trailer_", "_trailer", "/preview/")


def _is_trailer(url: str) -> bool:
    low = url.lower()
    return any(marker in low for marker in TRAILER_MARKERS)


def _drop_trailers(streams: list[str]) -> list[str]:
    kept = [s for s in streams if not _is_trailer(s)]
    return kept


def _playlist_seconds(url: str) -> float | None:
    """Длительность потока по #EXTINF его варианта. None, если не посчитать."""
    try:
        text = fetch(url, referer="https://ashdi.vip/")
    except Exception:  # noqa: BLE001
        return None
    if "#EXTINF" in text:
        return _sum_extinf(text)
    # Это мастер: берём первый вариант и считаем по нему.
    variants = [l.strip() for l in text.splitlines() if l.strip() and not l.startswith("#")]
    if not variants:
        return None
    first = urllib.parse.urljoin(url, variants[0])
    try:
        inner = fetch(first, referer="https://ashdi.vip/")
    except Exception:  # noqa: BLE001
        return None
    return _sum_extinf(inner) if "#EXTINF" in inner else None


def _sum_extinf(text: str) -> float:
    total = 0.0
    for line in text.splitlines():
        if line.startswith("#EXTINF:"):
            try:
                total += float(line[8:].split(",")[0])
            except ValueError:
                continue
    return total


def _pick_real_stream(streams: list[str]) -> tuple[str | None, list[str], str | None]:
    """Первый поток, который тянет на фильм, а не на трейлер.

    Сначала отсекаем по пути (/trailers/), затем проверяем длительность
    плейлиста: ролик короче пары минут фильмом быть не может.
    """
    candidates = _drop_trailers(streams) or streams
    too_short: list[str] = []
    for url in candidates:
        seconds = _playlist_seconds(url)
        # Порог именно трейлера, а не фильма: серия сериала бывает 20 минут,
        # и отсекать её нельзя. Ролик длиннее 10 минут — это уже серия/фильм.
        if seconds is not None and seconds < TRAILER_SECONDS:
            too_short.append(url)
            continue
        return url, [u for u in candidates if u != url][:4], None
    if streams and not candidates:
        return None, [], "trailer_only"
    return None, [], "trailer_only" if too_short else None


def resolve(provider: str, item_id: str) -> dict:
    if provider not in PLAYERS:
        return {"ok": False, "error": "unknown_provider", "reason": provider}
    referer, template = PLAYERS[provider]
    page_url = template.format(id=item_id)
    try:
        html = fetch(page_url, referer=referer + "/")
    except urllib.error.HTTPError as e:
        return {"ok": False, "error": "upstream_status", "status": e.code, "url": page_url}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160], "url": page_url}

    streams = extract_hls(html)
    subs = re.findall(r'https?://[^\s"\'<>\\]+\.vtt', html)
    if not streams:
        return {"ok": False, "error": "no_stream", "url": page_url}
    picked, alt, why = _pick_real_stream(streams)
    if not picked:
        return {
            "ok": False,
            "error": why or "no_stream",
            "reason": "у плеера только трейлер, полного фильма нет",
            "url": page_url,
        }
    streams = [picked] + alt
    return {
        "ok": True,
        "provider": provider,
        # ashdi-сегменты живут на одноразовом CDN-хосте и требуют Referer,
        # поэтому отдаём ссылку через локальный прокси.
        "url": LOCAL_BASE + ASHDI_STREAM_PATH + "?u=" + urllib.parse.quote(streams[0], safe="")
        if provider == "ashdi"
        else streams[0],
        "upstream": streams[0],
        "alt": streams[1:4],
        "subtitles": list(dict.fromkeys(subs))[:2],
        "referer": referer + "/",
    }


def resolve_page(page_url: str) -> dict:
    """Полная цепочка от страницы фильма: iframe плеера → HLS."""
    if not re.match(r"^https://[a-z0-9.\-]+/", page_url):
        return {"ok": False, "error": "bad_request", "reason": "page must be an absolute https URL"}
    origin = "{uri.scheme}://{uri.netloc}".format(uri=urllib.parse.urlparse(page_url))
    try:
        html = smart_fetch(page_url, referer=origin + "/")
    except urllib.error.HTTPError as e:
        return {"ok": False, "error": "upstream_status", "status": e.code, "url": page_url}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160], "url": page_url}

    # Сначала пробуем прямой HLS на самой странице фильма.
    direct = extract_hls(html)
    if direct:
        return {"ok": True, "source": "page", "page": page_url, "url": direct[0], "alt": direct[1:4]}

    # Иначе идём в iframe плеера.
    for name, pattern in IFRAME_PATTERNS.items():
        match = re.search(pattern, html)
        if not match:
            continue
        player_url = match.group(1)
        player_id = re.search(r"/(?:vid|vod)/(\d+)", player_url)
        if not player_id:
            continue
        result = resolve(name, player_id.group(1))
        if result.get("ok"):
            result["source"] = "iframe"
            result["page"] = page_url
            result["iframe"] = player_url
        return result

    return {"ok": False, "error": "no_player", "page": page_url}


def resolve_any(page_url: str) -> dict:
    """Резолв без знания провайдера: если на странице нет HLS, пробуем
    КАЖДЫЙ известный плеер в iframe, а не только первый совпавший."""
    if not re.match(r"^https://[a-z0-9.\-]+/", page_url):
        return {"ok": False, "error": "bad_request", "reason": "page must be an absolute https URL"}
    origin = "{uri.scheme}://{uri.netloc}".format(uri=urllib.parse.urlparse(page_url))
    try:
        html = smart_fetch(page_url, referer=origin + "/")
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160], "page": page_url}

    direct = extract_hls(html)
    if direct:
        return {"ok": True, "source": "page", "page": page_url, "url": direct[0]}

    tried = []
    for name, pattern in IFRAME_PATTERNS.items():
        for player_url in re.findall(pattern, html):
            player_id = re.search(r"/(?:vid|vod)/(\d+)", player_url)
            if not player_id:
                continue
            tried.append(player_url)
            result = resolve(name, player_id.group(1))
            if result.get("ok"):
                result["source"] = "iframe"
                result["page"] = page_url
                result["iframe"] = player_url
                return result

    # uakino держит часть плееров не в iframe, а в AJAX-блоке playlists.php
    for entry in _uakino_players(page_url, html):
        player_url = entry["player"]
        player_id = re.search(r"/(?:vid|vod)/(\d+)", player_url)
        if not player_id:
            continue
        tried.append(player_url)
        result = resolve("ashdi", player_id.group(1))
        if result.get("ok"):
            result["source"] = "uakino-playlists"
            result["page"] = page_url
            result["iframe"] = player_url
            result["voice"] = entry["url"]
            return result

    return {"ok": False, "error": "no_player", "page": page_url, "tried": tried[:4]}


_ua_search_cache: dict[tuple, tuple[float, dict]] = {}
_UA_SEARCH_TTL = 120.0


def search_all(query: str, providers: list[str] | None = None) -> dict:
    """Поиск сразу по всем зеркалам, объединённый список.

    Нужен потому, что движок KADR обрывает параллельный fan-out на первом
    провайдере, вернувшем кандидатов (hub.rs: «first valid candidate →
    abort_all»). Один агрегирующий плагин эту гонку обходит.
    """
    # Кэш на 2 минуты: на холодную агрегатор идёт 1.6–3.9с (сеть + перевод
    # названия на украинский). Повторный запрос должен быть мгновенным.
    cache_key = (query.strip().lower(), tuple(sorted(providers)) if providers else None)
    hit = _ua_search_cache.get(cache_key)
    if hit and time.time() - hit[0] < _UA_SEARCH_TTL:
        return hit[1]

    wanted = providers or list(SEARCH)
    merged: list[dict] = []
    seen_pages: set[str] = set()
    errors: list[dict] = []
    with ThreadPoolExecutor(max_workers=len(wanted) or 1) as pool:
        results = list(pool.map(lambda p: (p, search(p, query)), wanted))

    # Каталоги украинские: на русское название они ничего не находят, хотя
    # фильм у них есть («Интерстеллар» → 0, «Інтерстеллар» → 1). Если по
    # исходному запросу пусто, пробуем настоящий украинский перевод, затем
    # побуквенную замену (дешёвый запасной вариант без сети).
    if not any(r.get("ok") and r.get("items") for _, r in results):
        alternates = [a for a in (_translate_uk(query), _to_ukrainian(query)) if a]
        for alt in alternates:
            if alt.lower() == query.lower():
                continue
            with ThreadPoolExecutor(max_workers=len(wanted) or 1) as pool:
                attempt = list(pool.map(lambda p: (p, search(p, alt)), wanted))
            if any(r.get("ok") and r.get("items") for _, r in attempt):
                results = attempt
                break

    for name, res in results:
        if not res.get("ok"):
            errors.append({"provider": name, "error": res.get("error"), "reason": res.get("reason")})
            continue
        for item in res.get("items", []):
            page = item.get("page") or ""
            if not page or page in seen_pages:
                continue
            seen_pages.add(page)
            player = item.get("player") or {}
            merged.append(
                {
                    "title": item.get("title") or page,
                    "page": page,
                    "catalog": name,
                    "player": player.get("provider"),
                }
            )

    # Каталоги чередуем, иначе первые MAX_ITEMS забирает самый плодовитый
    # (eneyida на «революція» отдавал 40 позиций и забивал весь список).
    buckets: dict[str, list[dict]] = {}
    for entry in merged:
        buckets.setdefault(entry["catalog"], []).append(entry)
    interleaved: list[dict] = []
    while len(interleaved) < len(merged):
        progressed = False
        for name in buckets:
            bucket = buckets[name]
            if bucket:
                interleaved.append(bucket.pop(0))
                progressed = True
        if not progressed:
            break

    # Релевантность: сколько слов запроса реально есть в заголовке.
    # Без неё выдача честно перемешана, но не по теме.
    words = [w for w in re.split(r"\W+", query.lower()) if len(w) > 2]

    def relevance(entry: dict) -> int:
        title = (entry.get("title") or "").lower()
        score = sum(1 for w in words if w in title)
        # плюс за совпадение начала заголовка (обычно там название фильма)
        if words and all(w in title[:60] for w in words):
            score += 2
        return score

    interleaved.sort(key=relevance, reverse=True)

    result = {
        "ok": True,
        "query": query,
        "count": len(merged),
        "items": interleaved[:MAX_ITEMS],
        "errors": errors,
    }
    _ua_search_cache[cache_key] = (time.time(), result)
    return result


# --- Dailymotion: публичный поиск + player/metadata -------------------------
# Прямого поля со ссылкой на поток в api.dailymotion.com нет, но
# player/metadata отдаёт qualities.auto[0].url с готовым HLS.


def dm_search(query: str) -> dict:
    api = (
        "https://api.dailymotion.com/videos?search="
        + urllib.parse.quote(query)
        + "&limit=8&fields=id,title,duration,thumbnail_480_url,url,owner"
    )
    try:
        payload = json.loads(fetch(api, referer="https://www.dailymotion.com/"))
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160]}
    items = []
    for v in payload.get("list", []):
        vid = v.get("id")
        if not vid:
            continue
        duration = v.get("duration") or 0
        # Dailymotion по названию фильма отдаёт трейлеры, клипы и разборы —
        # полнометражек там почти нет. Без этого фильтра пользователь жал
        # «Интерстеллар» и получал 45-секундный ролик, считая это фильмом.
        if duration < MIN_TITLE_SECONDS:
            continue
        items.append(
            {
                "title": v.get("title") or vid,
                "id": vid,
                "duration": duration,
                "poster": v.get("thumbnail_480_url"),
                "page": v.get("url") or f"https://www.dailymotion.com/video/{vid}",
            }
        )
    return {"ok": True, "provider": "dailymotion", "query": query, "count": len(items), "items": items}


def dm_resolve(video_id: str) -> dict:
    video_id = video_id.strip()
    if not re.fullmatch(r"[a-zA-Z0-9]{4,20}", video_id):
        return {"ok": False, "error": "bad_request", "reason": "bad dailymotion id"}
    url = f"https://www.dailymotion.com/player/metadata/video/{video_id}"
    try:
        payload = json.loads(fetch(url, referer="https://www.dailymotion.com/"))
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160]}
    qualities = payload.get("qualities") or {}
    auto = qualities.get("auto") or []
    stream = next((q.get("url") for q in auto if q.get("url")), None)
    if not stream:
        return {"ok": False, "error": "no_stream", "id": video_id}
    alts = [q.get("url") for q in auto[1:4] if q.get("url")]
    # CDN отдаёт 403 без Referer, а прокси KADR пропускает только
    # accept/accept-language/range/user-agent (sc_core::ALLOWED_HEADERS).
    # Поэтому поток идёт через собственный pass-through, который Referer ставит.
    proxied = LOCAL_BASE + DMSTREAM_PATH + "?u=" + urllib.parse.quote(stream, safe="")
    # Подпись `sec=` одноразовая, поэтому мастер забираем СРАЗУ здесь и
    # кешируем: иначе первый же запрос плеера съедает токен и второй даёт 403.
    # metadata иногда отдаёт уже израсходованную подпись, поэтому пробуем
    # несколько раз, каждый раз вытягивая свежий токен.
    primed = False
    attempt_url = stream
    for _ in range(4):
        status, _h, _b = dm_stream(attempt_url, None)
        if status == 200:
            primed = True
            break
        refreshed = _dm_refresh_token(attempt_url)
        if not refreshed:
            break
        attempt_url = refreshed
    return {
        "ok": True,
        "provider": "dailymotion",
        "id": video_id,
        "url": proxied,
        "upstream": stream,
        "alt": alts,
        "title": payload.get("title"),
        "duration": payload.get("duration"),
        "primed": primed,
        "via": "local-proxy",
    }


# --- pass-through для источников, которым нужен Referer ---------------------

LOCAL_BASE = "http://127.0.0.1:8790"
DMSTREAM_PATH = "/dmstream"
DM_REFERER = "https://www.dailymotion.com/"
# Подпись `sec=` одноразовая: мастер-плейлист кешируем на 20 минут.
_dm_cache: dict = {}
DM_CACHE_TTL = 1200.0

# --- VidLink: токен генерится Go-WASM, поэтому один headless-хит на id ------
# embed-lab подтвердил: токен ПЕРЕИСПОЛЬЗУЕМЫЙ (5 запросов подряд), CDN
# требует Cookie+Referer и не отдаёт CORS -> только через локальный прокси.

VIDLINK_STREAM_PATH = "/vstream"
_vidlink_cache: dict[str, dict] = {}
VIDLINK_TTL = 1800.0


def _vidlink_extract(ident: str, kind: str = "movie", season: int = 1, episode: int = 1) -> dict:
    """Headless Chromium ловит ответ /api/b/ и достаёт playlist + headers."""
    from playwright.sync_api import sync_playwright

    api_mark = "/api/b/"
    block = (
        "adsco.re", "yandex", "clarity.ms", "google-analytics", "googletagmanager",
        "intellipopup", "usrpubtrck", "yamaexchange", "cloudflareinsights", "doubleclick",
    )
    if kind == "tv":
        page_url = f"https://vidlink.pro/tv/{ident}/{season}/{episode}"
    else:
        page_url = f"https://vidlink.pro/movie/{ident}"

    payload: dict = {}
    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True, args=["--disable-blink-features=AutomationControlled"]
        )
        ctx = browser.new_context(
            user_agent=UA, viewport={"width": 1280, "height": 800}, locale="en-US"
        )
        page = ctx.new_page()
        page.route(
            "**/*",
            lambda route: route.abort()
            if any(d in route.request.url for d in block)
            else route.continue_(),
        )

        def on_response(resp) -> None:
            if api_mark in resp.url and resp.status == 200 and not payload:
                try:
                    payload["data"] = resp.json()
                except Exception:  # noqa: BLE001
                    pass

        page.on("response", on_response)
        try:
            page.goto(page_url, wait_until="domcontentloaded", timeout=25000)
            deadline = time.time() + 25
            while time.time() < deadline and not payload:
                page.wait_for_timeout(200)
        finally:
            browser.close()

    if not payload:
        return {"ok": False, "error": "no_api_response", "id": ident}
    stream = (payload["data"].get("stream") or {})
    playlist = stream.get("playlist")
    qualities = stream.get("qualities") or {}
    if playlist:
        return {
            "ok": True,
            "kind": "hls",
            "playlist": playlist,
            "headers": stream.get("playlistHeaders") or {},
            "expires_at": stream.get("expiresAt"),
        }
    if qualities:
        best = max(qualities, key=lambda k: int(k) if str(k).isdigit() else 0)
        url = (qualities.get(best) or {}).get("url")
        if url:
            return {"ok": True, "kind": "file", "playlist": url, "headers": {}, "quality": best}
    return {"ok": False, "error": "no_stream", "id": ident}


def vl_resolve(ident: str, kind: str = "movie", season: int = 1, episode: int = 1) -> dict:
    """Кешированный резолв VidLink; отдаёт ссылку через локальный прокси."""
    key = f"{kind}:{ident}:{season}:{episode}"
    now = time.time()
    hit = _vidlink_cache.get(key)
    if hit and now - hit["at"] < VIDLINK_TTL:
        data = hit["data"]
    else:
        data = _vidlink_extract(ident, kind, season, episode)
        if not data.get("ok"):
            return data
        _vidlink_cache[key] = {"at": now, "data": data}

    stream = data["playlist"]
    headers = data.get("headers") or {}
    token = urllib.parse.quote(json.dumps(headers, ensure_ascii=False), safe="")
    proxied = (
        LOCAL_BASE + VIDLINK_STREAM_PATH
        + "?u="
        + urllib.parse.quote(stream, safe="")
        + "&h="
        + token
    )
    return {
        "ok": True,
        "provider": "vidlink",
        "id": ident,
        "url": proxied,
        "upstream": stream,
        "kind": data.get("kind"),
        "cached": bool(hit),
    }


def vl_stream(raw: str, headers_json: str, range_header: str | None) -> tuple[int, dict, bytes]:
    """Прокси к CDN VidLink: подставляет Cookie/Referer из заголовков плеера."""
    parsed = urllib.parse.urlparse(raw)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or not (
        host.endswith("hakunaymatata.com")
        or host.endswith("flooderrr.store")
        or host.endswith("vidlink.pro")
    ):
        return 400, {"content-type": "text/plain; charset=utf-8"}, b"host not allowed"
    try:
        extra = json.loads(headers_json) if headers_json else {}
    except Exception:  # noqa: BLE001
        extra = {}
    headers = {"User-Agent": UA, "Accept": "*/*"}
    for name, value in extra.items():
        if name.lower() in ("cookie", "referer", "origin") and isinstance(value, str):
            headers[name] = value[:2048]
    if range_header:
        headers["Range"] = range_header

    req = urllib.request.Request(raw, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            ctype = resp.headers.get("Content-Type", "application/octet-stream")
            body = resp.read()
            if b"#EXTM3U" in body[:16]:
                text = body.decode("utf-8", "replace")
                # Дочерние URI тоже требуют Cookie/Referer — протаскиваем их
                # через `h=` в каждый переписанный адрес.
                carry = "&h=" + urllib.parse.quote(headers_json or "", safe="") if headers_json else ""
                rewritten = _rewrite_generic(text, raw, VLSTREAM_ALIAS, carry)
                return 200, {"content-type": "application/vnd.apple.mpegurl"}, rewritten.encode()
            out = {"content-type": ctype}
            if resp.headers.get("Content-Range"):
                out["content-range"] = resp.headers["Content-Range"]
            return resp.status, out, body
    except urllib.error.HTTPError as e:
        # Токен в `sec=` одноразовый: повторный GET того же адреса даёт 403.
        # На плейлист — переливаем токен из metadata и пробуем ещё раз.
        if e.code == 403 and not range_header and "/video/" in target:
            fresh = _dm_refresh_token(target)
            if fresh and fresh != target:
                return dm_stream(fresh, range_header)
        return e.code, {"content-type": "text/plain; charset=utf-8"}, f"upstream {e.code}".encode()
    except Exception as e:  # noqa: BLE001
        return 502, {"content-type": "text/plain; charset=utf-8"}, str(e)[:160].encode()


def _dm_refresh_token(url: str) -> str | None:
    """Свежий подписанный URL для того же видео (токен живёт один запрос)."""
    match = re.search(r"/video/([a-zA-Z0-9]{4,20})\.m3u8", url)
    if not match:
        return None
    video_id = match.group(1)
    meta = f"https://www.dailymotion.com/player/metadata/video/{video_id}"
    try:
        payload = json.loads(fetch(meta, referer="https://www.dailymotion.com/"))
    except Exception:  # noqa: BLE001
        return None
    for q in (payload.get("qualities") or {}).get("auto") or []:
        if q.get("url"):
            return q["url"]
    return None


# --- RUTUBE: мастер на bl.rutube.ru редиректит сегменты на *.rtbcdn.ru -------
# Прокси KADR пускает только хосты из манифеста, а CDN-инстанс динамический
# (salam-de-rasc-87.rtbcdn.ru и т.п.), поэтому вайлдкард туда не вписать.
# Гоняем поток через собственный pass-through.

RTUBE_STREAM_PATH = "/rstream"
RUTUBE_HOSTS = ("rutube.ru", "rtbcdn.ru")
RUTUBE_REFERER = "https://rutube.ru/"


# --- Ashdi: сегменты уезжают на CDN-хост вида <random>.ashdi.vip -------------
# Хост генерится на каждый фильм, в манифест не вписать; без Referer — 403.

ASHDI_STREAM_PATH = "/astream"
ASHDI_REFERER = "https://ashdi.vip/"

# --- Kinobase -----------------------------------------------------------------
# Русский каталог. Поток живёт на одноразовом хосте tazaromikaz.link, и путь
# сегмента ОБЯЗАН сохранять префикс /content-router/r — иначе 401.
KINOBASE_ORIGIN = "https://kinobase.org"
KINOBASE_STREAM_PATH = "/kstream"
KINOBASE_ROUTER = "https://tazaromikaz.link/content-router/r"
KINOBASE_MARKERS = (
    KINOBASE_ROUTER,
    "tazaromikaz.link",
)


def _norm_title(text: str) -> str:
    """Название для сравнения: нижний регистр, только буквы и цифры."""
    return re.sub(r"[^a-zа-яё0-9]+", " ", text.lower()).strip()


def _title_score(query: str, title: str) -> int:
    """Насколько название похоже на запрос. Выше — точнее."""
    q, t = _norm_title(query), _norm_title(title)
    if not q or not t:
        return 0
    if t == q:
        return 1000                      # точное совпадение — всегда первым
    if t.startswith(q + " ") or t.startswith(q + ":"):
        return 600                       # прямое продолжение: «Матрица: Перезагрузка»
    if q in t:
        return 500
    qwords = set(q.split())
    twords = set(t.split())
    common = qwords & twords
    if common:
        return 100 * len(common)         # частичное совпадение слов
    # слова с общим началом: «матрица»/«матрицы», «начало»/«начала»
    for qw in qwords:
        for tw in twords:
            if len(qw) > 3 and len(tw) > 3 and (qw.startswith(tw[:4]) or tw.startswith(qw[:4])):
                return 50
    return 0


# Kinobase с прямого IP отдаёт капчу «Проверка»; serve.ps1 передаёт сюда
# прокси DSH отдельной переменной (остальным провайдерам прокси вреден).
KINOBASE_PROXY = os.environ.get("SC_KINOBASE_PROXY", "").strip()
# Через DSH-прокси kinobase.org не тянет много параллельных запросов (часть
# зависает до таймаута). Агрегатор KADR резолвит до 8 кандидатов разом —
# пропускаем страницы по две, чтобы все уложились в его 12с.
_KB_PROXY_SEM = threading.Semaphore(2)


def _kb_via_proxy(host: str) -> bool:
    host = host.lower()
    return bool(KINOBASE_PROXY) and (host == "kinobase.org" or host.endswith(".kinobase.org"))


def _kb_open(req: urllib.request.Request, timeout: float = TIMEOUT):
    """Kinobase.org (капча по IP) — через прокси; CDN tazaromikaz — напрямую.

    Через прокси tazaromikaz отвечает ~3с на запрос против 0.15–0.3с напрямую,
    а цепочка резолва делает 4 запроса.
    """
    host = urllib.parse.urlparse(req.full_url).hostname or ""
    if _kb_via_proxy(host):
        handlers = [urllib.request.ProxyHandler({"http": KINOBASE_PROXY, "https": KINOBASE_PROXY})]
    else:
        handlers = [urllib.request.ProxyHandler({})]
    return urllib.request.build_opener(*handlers).open(req, timeout=timeout)


def kb_fetch(
    url: str,
    referer: str | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = TIMEOUT,
) -> str:
    hdrs = {"User-Agent": UA, **(headers or {})}
    if referer:
        hdrs["Referer"] = referer
    req = urllib.request.Request(url, headers=hdrs)
    host = urllib.parse.urlparse(url).hostname or ""
    if _kb_via_proxy(host):
        with _KB_PROXY_SEM:
            with _kb_open(req, timeout=timeout) as resp:
                return resp.read().decode("utf-8", "replace")
    with _kb_open(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", "replace")


_kb_search_cache: dict[str, tuple[float, dict]] = {}
_kb_search_lock = threading.Lock()
KB_SEARCH_TTL = 180.0


def kinobase_search(query: str) -> dict:
    """Поиск по Kinobase: /search?query= отдаёт ссылки /film/…

    Заголовок берём из текста ссылки, а не из слага — иначе «Аркейн»
    приходит как «184907 arkeyn». И сортируем по близости к запросу:
    на «Матрица» первым должно быть «Матрица», а не «Матрица времени».
    """
    key = query.strip().lower()
    with _kb_search_lock:
        hit = _kb_search_cache.get(key)
        if hit and time.time() - hit[0] < KB_SEARCH_TTL:
            return hit[1]

    url = KINOBASE_ORIGIN + "/search?query=" + urllib.parse.quote(query)
    try:
        html = kb_fetch(url, referer=KINOBASE_ORIGIN + "/", timeout=8)
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160]}

    found: list[tuple[str, str]] = []
    seen: set[str] = set()
    pattern = r'<a[^>]+href="(/(?:film|serial|cartoon|multfilm)/\d+-[^"#]+)"[^>]*>([\s\S]{0,400}?)</a>'
    for match in re.finditer(pattern, html):
        href, inner = match.group(1), match.group(2)
        if href in seen:
            continue
        seen.add(href)
        title = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", inner)).strip()
        if not title:
            # Ссылка-картинка: текст лежит в alt/title у <img>.
            alt = re.search(r'(?:alt|title)="([^"]+)"', inner)
            if alt:
                title = alt.group(1)
        if not title:
            title = href.rsplit("/", 1)[-1]
            title = re.sub(r"^\d+-", "", title).replace("-", " ").strip()
        # Чистим «(2014)» в конце — по нему оценка похожести точнее.
        title = re.sub(r"\s*\(\d{4}\)\s*$", "", title).strip()
        found.append((href, title[:120]))
        if len(found) >= 40:
            break

    scored = sorted(
        ((_title_score(query, title), idx, href, title) for idx, (href, title) in enumerate(found)),
        key=lambda row: (-row[0], row[1]),
    )
    # Если есть точное/сильное совпадение — отдаём только его круг.
    # Иначе на «Матрица» прилетают «Матрица времени» и «Секс-матрица».
    best = scored[0][0] if scored else 0
    keep = [row for row in scored if row[0] >= best] if best >= 500 else scored

    items = []
    for score, _idx, href, title in keep[:MAX_ITEMS]:
        items.append(
            {
                "title": title,
                "page": KINOBASE_ORIGIN + href,
                "catalog": "kinobase",
                "player": "kinobase",
                "score": score,
                "kind": "series" if href.startswith("/serial/") else "movie",
            }
        )
    result = {"ok": True, "provider": "kinobase", "query": query, "count": len(items), "items": items}
    with _kb_search_lock:
        _kb_search_cache[key] = (time.time(), result)
        if len(_kb_search_cache) > 128:
            now = time.time()
            for stale in [k for k, (at, _) in _kb_search_cache.items() if now - at >= KB_SEARCH_TTL]:
                _kb_search_cache.pop(stale, None)
            while len(_kb_search_cache) > 128:
                _kb_search_cache.pop(next(iter(_kb_search_cache)), None)
    return result


def _kb_pick_master(filepath: str) -> str:
    """filepath из catalog-api: parsed.json с sources[].link / links[] или
    прямой поток (.m3u8/.mp4). JSON разбираем, медиа возвращаем как есть:
    чтение .mp4 как JSON вешало резолв на скачивании всего фильма."""
    if not urllib.parse.urlparse(filepath).path.lower().endswith(".json"):
        return filepath
    raw = kb_fetch(filepath, referer="https://tazaromikaz.link/", timeout=6)
    data = json.loads(raw)
    sources = data.get("sources") if isinstance(data, dict) else None
    ordered = sorted(
        (s for s in (sources or []) if isinstance(s, dict) and (s.get("link") or s.get("links"))),
        key=lambda s: 0 if s.get("isDefault") else 1,
    )
    for src in ordered:
        if src.get("link"):
            return urllib.parse.urljoin(filepath, src["link"])
        best_url, best_q = None, -1
        for ln in src.get("links") or []:
            if not isinstance(ln, dict) or not ln.get("src"):
                continue
            try:
                q = int(re.sub(r"\D", "", str(ln.get("quality") or "")) or 0)
            except ValueError:
                q = 0
            if q > best_q:
                best_url, best_q = ln["src"], q
        if best_url:
            return urllib.parse.urljoin(filepath, best_url)
    raise ValueError("kinobase: no master link in metadata")


_kb_resolve_cache: dict[str, tuple[float, dict]] = {}
KB_RESOLVE_TTL = 120.0
# Сырой ответ catalog-api/episodes по базовой странице (общий для resolve и списка серий).
_kb_episodes_cache: dict[str, tuple[float, str, list]] = {}
KB_EPISODES_TTL = 300.0


def _kb_load_episodes(base_page: str) -> tuple[str, list] | dict:
    """Страница → балансировщик → API. Возвращает (router_origin, episodes) или error-ответ."""
    hit = _kb_episodes_cache.get(base_page)
    if hit and time.time() - hit[0] < KB_EPISODES_TTL:
        return hit[1], hit[2]
    try:
        html = kb_fetch(base_page, referer=KINOBASE_ORIGIN + "/", timeout=6)
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160]}

    balancers = re.findall(r'data-balancer-src="([^"]+)"', html)
    if not balancers:
        return {"ok": False, "error": "no_balancer"}
    balancer = balancers[0].replace("&amp;", "&")

    try:
        player = kb_fetch(balancer, referer=KINOBASE_ORIGIN + "/", timeout=6)
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160]}

    token = re.search(r'DLE-API-TOKEN":"([^"]+)"', player)
    api = re.search(r"window\.ENV_BASE_URL\s*=\s*['\"]([^'\"]+)['\"]", player)
    movie = re.search(r"movie_id=(\d+)", player)
    if not (token and api and movie):
        return {"ok": False, "error": "no_token"}

    router_origin = "{uri.scheme}://{uri.netloc}".format(uri=urllib.parse.urlparse(balancer))
    ep_url = f"{api.group(1)}/catalog-api/episodes?content-id={movie.group(1)}"
    try:
        raw = kb_fetch(
            ep_url,
            referer=router_origin + "/",
            headers={"DLE-API-TOKEN": token.group(1)},
            timeout=6,
        )
        episodes = json.loads(raw)
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160]}
    if not isinstance(episodes, list):
        return {"ok": False, "error": "upstream", "reason": "episodes is not a list"}
    _kb_episodes_cache[base_page] = (time.time(), router_origin, episodes)
    if len(_kb_episodes_cache) > 32:
        oldest = min(_kb_episodes_cache, key=lambda k: _kb_episodes_cache[k][0])
        _kb_episodes_cache.pop(oldest, None)
    return router_origin, episodes


def kinobase_episodes(page_url: str) -> dict:
    """Список сезонов и серий сериала Kinobase из catalog-api/episodes."""
    raw_key = (page_url or "").strip()
    base_page, _s, _e = _split_ep_suffix(raw_key)
    if not base_page.startswith(KINOBASE_ORIGIN + "/"):
        return {"ok": False, "error": "bad_request", "reason": "kinobase page only"}
    loaded = _kb_load_episodes(base_page)
    if isinstance(loaded, dict):
        return loaded
    _origin, episodes = loaded
    seasons: dict[int, list[dict]] = {}
    for ep in episodes:
        if not isinstance(ep, dict):
            continue
        s_raw = (ep.get("season") or {}).get("order")
        e_raw = ep.get("order")
        try:
            s_num, e_num = int(s_raw), int(e_raw)
        except (TypeError, ValueError):
            continue
        variants = [v for v in (ep.get("episodeVariants") or []) if isinstance(v, dict)]
        voices = [str(v.get("title")) for v in variants if v.get("title")]
        durations = [_lf_int(v.get("duration")) for v in variants if v.get("duration") is not None]
        seasons.setdefault(s_num, []).append(
            {
                "episode": e_num,
                "title": str(ep.get("title") or f"{e_num} серия").strip(),
                "duration": durations[0] if durations else None,
                "voices": voices,
            }
        )
    seasons_out = [
        {"season": s_num, "episodes": sorted(eps, key=lambda e: e["episode"])}
        for s_num, eps in sorted(seasons.items())
    ]
    if not seasons_out:
        return {"ok": False, "error": "no_episodes"}
    return {"ok": True, "provider": "kinobase", "page": base_page, "seasons": seasons_out}


def kinobase_resolve(page_url: str) -> dict:
    """Страница фильма/сериала → балансировщик → API → мастер-плейлист.

    Для сериалов `page|s=1|e=2` выбирает серию из catalog-api/episodes.
    Проверено вживую: 5 запросов, ни шага на браузер.
    """
    raw_key = (page_url or "").strip()
    base_page, want_season, want_episode = _split_ep_suffix(raw_key)
    if not base_page.startswith(KINOBASE_ORIGIN + "/"):
        return {"ok": False, "error": "bad_request", "reason": "kinobase page only"}
    hit = _kb_resolve_cache.get(raw_key)
    if hit and time.time() - hit[0] < KB_RESOLVE_TTL:
        return hit[1]

    loaded = _kb_load_episodes(base_page)
    if isinstance(loaded, dict):
        return loaded
    router_origin, episodes = loaded

    chosen: list[dict] = []
    if want_season is not None or want_episode is not None:
        for episode in episodes:
            season_order = (episode.get("season") or {}).get("order")
            if want_season is not None and season_order != want_season:
                continue
            if want_episode is not None and episode.get("order") != want_episode:
                continue
            chosen = [episode]
            break
        if not chosen:
            return {"ok": False, "error": "no_episode"}
    else:
        chosen = episodes[:1]

    for episode in chosen:
        picked_season = _lf_int((episode.get("season") or {}).get("order")) if episode.get("season") else None
        picked_episode = _lf_int(episode.get("order")) if episode.get("order") is not None else None
        for variant in episode.get("episodeVariants") or []:
            filepath = variant.get("filepath")
            if not filepath:
                continue
            try:
                master = _kb_pick_master(filepath)
            except Exception as e:  # noqa: BLE001
                return {"ok": False, "error": "upstream", "reason": str(e)[:160]}
            # Прокси не нужен для мастера, но нужен для сегментов: они требуют
            # Referer и живут на одноразовом хосте.
            proxied = LOCAL_BASE + KINOBASE_STREAM_PATH + "?u=" + urllib.parse.quote(master, safe="")
            result = {
                "ok": True,
                "url": proxied,
                "upstream": master,
                "subtitles": [],
                "referer": router_origin + "/",
                "duration": variant.get("duration"),
                "voice": variant.get("title"),
                "season": picked_season,
                "episode": picked_episode,
            }
            _kb_resolve_cache[raw_key] = (time.time(), result)
            return result
    return {"ok": False, "error": "no_episode"}


def _kb_ctype(raw: str, ctype: str) -> str:
    path = urllib.parse.urlparse(raw).path.lower()
    if path.endswith((".mp4", ".m4v")) and ctype in ("", "application/octet-stream", "binary/octet-stream"):
        return "video/mp4"
    return ctype or "application/octet-stream"


def ks_stream(
    raw: str, range_header: str | None, head_only: bool = False
) -> tuple[int, dict, object]:
    """Прокси потока Kinobase: сохраняет префикс content-router и ставит Referer.

    Для не-плейлистов (сегменты, прямой .mp4) возвращает открытый upstream-ответ:
    Handler отдаёт его чанками, чтобы фильм на гигабайты не читался в память.
    """
    parsed = urllib.parse.urlparse(raw)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or not host.endswith("tazaromikaz.link"):
        return 400, {"content-type": "text/plain; charset=utf-8"}, b"host not allowed"
    headers = {"User-Agent": UA, "Referer": "https://tazaromikaz.link/", "Accept": "*/*"}
    if range_header:
        headers["Range"] = range_header

    if head_only:
        # Прямой .mp4 — гигабайты: HEAD обязан уйти методом HEAD, иначе
        # движок KADR, проверяя поток перед GET, скачивал бы весь фильм.
        req = urllib.request.Request(raw, headers=headers, method="HEAD")
        try:
            with _kb_open(req) as resp:
                out = {"content-type": _kb_ctype(raw, resp.headers.get("Content-Type", ""))}
                for name in ("content-length", "content-range", "accept-ranges"):
                    if resp.headers.get(name):
                        out[name] = resp.headers[name]
                return resp.status, out, b""
        except urllib.error.HTTPError as e:
            if e.code not in (405, 501):
                return e.code, {"content-type": "text/plain; charset=utf-8"}, f"upstream {e.code}".encode()
        except Exception as e:  # noqa: BLE001
            return 502, {"content-type": "text/plain; charset=utf-8"}, str(e)[:160].encode()
        headers["Range"] = "bytes=0-0"

    req = urllib.request.Request(raw, headers=headers)
    try:
        resp = _kb_open(req)
    except urllib.error.HTTPError as e:
        return e.code, {"content-type": "text/plain; charset=utf-8"}, f"upstream {e.code}".encode()
    except Exception as e:  # noqa: BLE001
        return 502, {"content-type": "text/plain; charset=utf-8"}, str(e)[:160].encode()

    try:
        ctype = _kb_ctype(raw, resp.headers.get("Content-Type", ""))
        is_playlist = parsed.path.lower().endswith(".m3u8") or "mpegurl" in ctype.lower()
        if head_only:
            # HEAD upstream не поддержан (405/501): берём размер из Range 0-0.
            with resp:
                body = resp.read()
            cr = resp.headers.get("Content-Range", "")
            total = cr.rsplit("/", 1)[-1] if "/" in cr else None
            out = {
                "content-type": ctype,
                "content-length": total or resp.headers.get("Content-Length") or str(len(body)),
            }
            return 200, out, b""
        if is_playlist:
            with resp:
                body = resp.read()
            if b"#EXTM3U" in body[:16]:
                text = body.decode("utf-8", "replace")
                return 200, {"content-type": "application/vnd.apple.mpegurl"}, _rewrite_kinobase(
                    text, raw
                ).encode()
            # Не плейлист, несмотря на расширение: отдаём как есть.
            return resp.status, {"content-type": ctype}, body
        out = {"content-type": ctype}
        for name in ("content-range", "accept-ranges", "content-length"):
            if resp.headers.get(name):
                out[name] = resp.headers[name]
        return resp.status, out, resp
    except Exception as e:  # noqa: BLE001
        try:
            resp.close()
        except Exception:  # noqa: BLE001
            pass
        return 502, {"content-type": "text/plain; charset=utf-8"}, str(e)[:160].encode()


def _rewrite_kinobase(text: str, base_url: str) -> str:
    """Переписать HLS так, чтобы URI шли через /kstream с сохранением префикса.

    Здесь нельзя брать обычный urljoin: плейлист отдаёт пути вида
    /1798…/…/index.m3u8, а рабочий адрес — /content-router/r/1798…/…. Поэтому
    префикс подставляется вручную.
    """
    out_lines = []
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            out_lines.append(line)
            continue

        def wrap(target: str) -> str:
            if target.startswith("/") and not target.startswith("/content-router/"):
                target = KINOBASE_ROUTER + target
            elif not target.startswith("http"):
                target = urllib.parse.urljoin(base_url, target)
            return LOCAL_BASE + KINOBASE_STREAM_PATH + "?u=" + urllib.parse.quote(target, safe="")

        if stripped.startswith("#"):
            def repl(match: re.Match[str]) -> str:
                return 'URI="' + wrap(match.group(1)) + '"'

            out_lines.append(re.sub(r'URI="([^"]+)"', repl, line))
            continue
        out_lines.append(wrap(stripped))
    return "\n".join(out_lines) + "\n"


def at_stream(raw: str, range_header: str | None) -> tuple[int, dict, bytes]:
    parsed = urllib.parse.urlparse(raw)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or not (host == "ashdi.vip" or host.endswith(".ashdi.vip")):
        return 400, {"content-type": "text/plain; charset=utf-8"}, b"host not allowed"
    headers = {"User-Agent": UA, "Referer": ASHDI_REFERER, "Accept": "*/*"}
    if range_header:
        headers["Range"] = range_header
    req = urllib.request.Request(raw, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            ctype = resp.headers.get("Content-Type", "application/octet-stream")
            body = resp.read()
            if b"#EXTM3U" in body[:16]:
                text = body.decode("utf-8", "replace")
                return 200, {"content-type": "application/vnd.apple.mpegurl"}, _rewrite_generic(
                    text, raw, ASHDI_STREAM_PATH
                ).encode()
            out = {"content-type": ctype}
            if resp.headers.get("Content-Range"):
                out["content-range"] = resp.headers["Content-Range"]
            return resp.status, out, body
    except urllib.error.HTTPError as e:
        return e.code, {"content-type": "text/plain; charset=utf-8"}, f"upstream {e.code}".encode()
    except Exception as e:  # noqa: BLE001
        return 502, {"content-type": "text/plain; charset=utf-8"}, str(e)[:160].encode()


LF_ORIGIN = "https://gw.lordfilm5.pro"
# Зеркала страниц/плеера перескакивают (rg. → rh. → …), поэтому Referer
# для страницы фильма берётся из её же origin в lf_resolve, а не из константы.
LF_EMBED_REFERER = "https://api.datavex.ws/"
LF_M3U8_HOSTS = ("interkh.com",)


class _LfWorker:
    """Один headless-браузер на процесс.

    Раньше каждый запрос поднимал Playwright (start 0.55с + launch 0.88с).
    Теперь браузер живёт между запросами, а поиск идёт в отдельной вкладке
    того же контекста — 0.9с вместо 5.2с на запрос.
    """

    def __init__(self) -> None:
        self._queue: "queue.Queue" = queue.Queue()
        self._ready = threading.Event()
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()
        self._generation = 0

    def _spawn(self) -> None:
        self._generation += 1
        generation = self._generation

        def run() -> None:
            from playwright.sync_api import sync_playwright

            p = sync_playwright().start()
            browser = p.chromium.launch(
                headless=True,
                args=["--disable-blink-features=AutomationControlled"],
            )
            ctx = browser.new_context(
                user_agent=UA,
                locale="ru-RU",
                viewport={"width": 1280, "height": 800},
            )
            self._ready.set()
            try:
                while True:
                    item = self._queue.get()
                    if item is None:
                        break
                    fn, box, event, item_generation = item
                    if item_generation != self._generation:
                        box["error"] = RuntimeError("stale browser")
                        event.set()
                        continue
                    try:
                        box["result"] = fn(ctx)
                    except Exception as e:  # noqa: BLE001
                        box["error"] = e
                    finally:
                        event.set()
            finally:
                try:
                    browser.close()
                except Exception:  # noqa: BLE001
                    pass
                p.stop()

        self._thread = threading.Thread(target=run, daemon=True)
        self._thread.start()
        self._ready.wait(30)

    def call(self, fn, timeout: float = 90.0):
        with self._lock:
            if self._thread is None or not self._thread.is_alive():
                self._ready.clear()
                self._spawn()
        box: dict = {}
        event = threading.Event()
        self._queue.put((fn, box, event, self._generation))
        if not event.wait(timeout):
            with self._lock:
                self._generation += 1
                self._ready.clear()
                self._spawn()
            raise TimeoutError("lordfilm browser timeout")
        if "error" in box:
            raise box["error"]
        return box.get("result")


_lf_worker = _LfWorker()


def _lf_headless(actions):
    """Выполнить действие в общем браузере на новой вкладке."""

    def run(ctx):
        page = ctx.new_page()
        try:
            return actions(page)
        finally:
            try:
                page.close()
            except Exception:  # noqa: BLE001
                pass

    return _lf_worker.call(run)


_lf_search_cache: dict[str, tuple[float, dict]] = {}
LF_SEARCH_TTL = 180.0


def lf_search(query: str) -> dict:
    """Поиск LordFilm. Возвращает ссылки вида /filmy/16167-interstellar-2014.html."""
    key = query.strip().lower()
    hit = _lf_search_cache.get(key)
    if hit and time.time() - hit[0] < LF_SEARCH_TTL:
        return hit[1]

    url = LF_ORIGIN + "/index.php?do=search&subaction=search&story=" + urllib.parse.quote(query)

    def act(page):
        page.goto(url, wait_until="domcontentloaded", timeout=30000)
        try:
            # Ждём карточки, а не фиксированные 4.5с: на быстрых ответах
            # выигрываем 3–4 секунды, на медленных не рвём выдачу.
            page.wait_for_selector("div.th-title", timeout=10000, state="attached")
        except Exception:  # noqa: BLE001
            pass
        return page.content()

    try:
        html = _lf_headless(act)
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160]}

    items = []
    seen = set()
    for match in re.finditer(r'<a[^>]+href="(https?://[^"]+/\d+-[^"]+\.html)"[^>]*>', html):
        link = match.group(1)
        if link in seen:
            continue
        seen.add(link)
        tail = html[match.end():match.end() + 1200]
        title_match = re.search(r'class="th-title[^"]*"[^>]*>\s*([^<]+)', tail)
        title = title_match.group(1).strip() if title_match else link.rsplit("/", 1)[-1]
        items.append(
            {
                "title": title[:120],
                "page": link,
                "catalog": "lordfilm",
                "player": "lordfilm",
                "kind": "series" if "/serialy/" in link else "movie",
            }
        )
    # Сортируем по близости названия: на «Матрица» первым должно быть
    # «Матрица», а не «Сбой в матрице» или «Матрица времени».
    scored = sorted(
        ((_title_score(query, it["title"]), idx, it) for idx, it in enumerate(items)),
        key=lambda row: (-row[0], row[1]),
    )
    best = scored[0][0] if scored else 0
    if best >= 500:
        # Есть прямое попадание — оставляем только этот круг, иначе
        # «Матрица» приносит «Матрица времени» и «Секс-матрицу».
        scored = [row for row in scored if row[0] >= best]
    items = [row[2] for row in scored[:MAX_ITEMS]]
    result = {"ok": True, "provider": "lordfilm", "query": query, "count": len(items), "items": items}
    _lf_search_cache[key] = (time.time(), result)
    return result


_lf_resolve_cache: dict[str, tuple[float, dict]] = {}
LF_RESOLVE_TTL = 300.0
# Человекочитаемые названия дорожек из embed-плеера LordFilm (datavex):
# ключ — upstream master.m3u8, значение — {индекс дорожки: название}.
_lf_audio_labels: dict[str, tuple[float, dict[int, str]]] = {}
LF_AUDIO_LABELS_TTL = 3600.0


def _lf_parse_audio_labels(player_html: str) -> dict[int, str]:
    """Достать `audio: {names:[...], order:[...]}` из HTML embed-плеера."""
    m = re.search(
        r'audio:\s*\{\s*"names":\s*(\[[^\]]*\])\s*,\s*"order":\s*(\[[^\]]*\])',
        player_html,
    )
    if not m:
        return {}
    try:
        names = json.loads(m.group(1))
        order = json.loads(m.group(2))
    except Exception:  # noqa: BLE001
        return {}
    if not isinstance(names, list) or not isinstance(order, list):
        return {}
    out: dict[int, str] = {}
    for name, idx in zip(names, order):
        try:
            key = int(idx)
        except (TypeError, ValueError):
            continue
        if isinstance(name, str) and name.strip():
            out[key] = name.strip()
    return out


def _lf_audio_mapping(raw: str) -> dict[int, str]:
    hit = _lf_audio_labels.get(raw)
    if hit and time.time() - hit[0] < LF_AUDIO_LABELS_TTL:
        return hit[1]
    base = raw.split("?", 1)[0]
    for key, (at, mapping) in _lf_audio_labels.items():
        if key.split("?", 1)[0] == base and time.time() - at < LF_AUDIO_LABELS_TTL:
            return mapping
    return {}


def _lf_label_audio_tracks(text: str, mapping: dict[int, str]) -> str:
    """Подменить технические NAME="rus0"/"ukr5" на названия озвучек."""
    fallback = {
        "rus": "Русская",
        "ukr": "Украинская",
        "eng": "Оригинал (ENG)",
    }
    out = []
    for line in text.splitlines():
        if line.startswith("#EXT-X-MEDIA:") and "TYPE=AUDIO," in line:
            def repl(m: re.Match[str]) -> str:
                name = m.group(1)
                mm = re.fullmatch(r"(rus|ukr|eng)(\d+)", name)
                if not mm:
                    return m.group(0)
                idx = int(mm.group(2))
                label = mapping.get(idx)
                if not label:
                    prefix = mm.group(1)
                    label = fallback[prefix] if prefix != "rus" else f"{fallback['rus']} {idx + 1}"
                return 'NAME="' + label.replace('"', "'") + '"'

            line = re.sub(r'NAME="([^"]+)"', repl, line)
        out.append(line)
    return "\n".join(out) + "\n"


_EP_SUFFIX_RE = re.compile(r"^(https?://.+?)\|s=(\d+)\|e=(\d+)$")
# Кеш embed-страницы сериала: base page → (время, embed url, html embed-плеера).
_lf_page_cache: dict[str, tuple[float, str, str]] = {}


def _split_ep_suffix(raw: str) -> tuple[str, int | None, int | None]:
    """`page|s=1|e=2` → (page, 1, 2); без суффикса — (page, None, None)."""
    m = _EP_SUFFIX_RE.match((raw or "").strip())
    if m:
        return m.group(1), int(m.group(2)), int(m.group(3))
    return (raw or "").strip(), None, None


def _lf_parse_seasons(player_html: str) -> list[dict]:
    """Достать `playlist.seasons` из embed-плеера (список сезонов с сериями и hls)."""
    idx = player_html.find("seasons: [")
    if idx < 0:
        return []
    start = player_html.find("[", idx)
    if start < 0:
        return []
    depth = 0
    in_str = False
    esc = False
    end = -1
    for pos in range(start, len(player_html)):
        ch = player_html[pos]
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
        else:
            if ch == '"':
                in_str = True
            elif ch == "[":
                depth += 1
            elif ch == "]":
                depth -= 1
                if depth == 0:
                    end = pos + 1
                    break
    if end < 0:
        return []
    try:
        seasons = json.loads(player_html[start:end])
    except Exception:  # noqa: BLE001
        return []
    return seasons if isinstance(seasons, list) else []


def _lf_audio_from_obj(obj) -> dict[int, str]:
    if not isinstance(obj, dict):
        return {}
    names, order = obj.get("names"), obj.get("order")
    if not isinstance(names, list) or not isinstance(order, list):
        return {}
    out: dict[int, str] = {}
    for name, idx in zip(names, order):
        try:
            key = int(idx)
        except (TypeError, ValueError):
            continue
        if isinstance(name, str) and name.strip():
            out[key] = name.strip()
    return out


def _lf_int(value, fallback: int = 0) -> int:
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return fallback


def _lf_sorted_seasons(seasons: list[dict]) -> list[dict]:
    """Сезоны и серии по возрастанию номера (embed отдаёт сезоны вперемешку)."""
    out: list[dict] = []
    for se in seasons:
        if not isinstance(se, dict):
            continue
        eps = [e for e in (se.get("episodes") or []) if isinstance(e, dict) and e.get("hls")]
        eps.sort(key=lambda e: _lf_int(e.get("episode"), 9999))
        out.append({**se, "episodes": eps})
    out.sort(key=lambda se: _lf_int(se.get("season"), 9999))
    return [se for se in out if se.get("episodes")]


def _lf_pick_episode(
    seasons: list[dict], season: int | None, episode: int | None
) -> tuple[int, dict] | None:
    """Выбрать серию из playlist.seasons: (номер сезона, объект серии) или None."""
    flat: list[tuple[int, dict]] = []
    for se in _lf_sorted_seasons(seasons):
        se_num = _lf_int(se.get("season"))
        for ep in se.get("episodes") or []:
            flat.append((se_num, ep))
            if season is None and episode is None:
                continue
            if season is not None and se_num != int(season):
                continue
            if episode is not None and _lf_int(ep.get("episode")) != int(episode):
                continue
            return se_num, ep
    if season is None and episode is None:
        return flat[0] if flat else None
    return None


def _lf_clean_ep_title(raw, fallback: str) -> str:
    """«Во все тяжкие (1 сезон) - 1 серия» → «1 серия»."""
    title = re.sub(r"\s+", " ", str(raw or "")).strip()
    if " - " in title:
        tail = title.rsplit(" - ", 1)[-1].strip()
        if tail:
            title = tail
    return title or fallback


def _lf_fetch_embed_html(embed: str, page_origin: str) -> str:
    """HTML embed-плеера: обычный fetch, при 410/пустом ответе — headless."""
    try:
        html = fetch(embed, referer=page_origin + "/")
        if ".m3u8" in html or "seasons: [" in html:
            return html
    except Exception:  # noqa: BLE001
        pass

    def act(page):
        try:
            page.set_extra_http_headers({"Referer": page_origin + "/", "Origin": page_origin})
            page.goto(embed, wait_until="domcontentloaded", timeout=25000)
            return page.content()
        except Exception:  # noqa: BLE001
            return ""

    try:
        return _lf_headless(act) or ""
    except Exception:  # noqa: BLE001
        return ""


def _lf_load_page(base_page: str) -> tuple[str, str, dict | None]:
    """(embed, html, error): страница LordFilm → embed-плеер → HTML с playlist.

    Кешируется в _lf_page_cache на LF_RESOLVE_TTL; при ошибке error — готовый ответ API.
    """
    cached = _lf_page_cache.get(base_page)
    if cached and time.time() - cached[0] < LF_RESOLVE_TTL:
        return cached[1], cached[2], None
    parsed = urllib.parse.urlparse(base_page)
    page_origin = f"{parsed.scheme}://{parsed.netloc}"

    def act(page):
        caught: list[str] = []
        page.on(
            "request",
            lambda r: caught.append(r.url)
            if ("datavex" in r.url or "corevia" in r.url) and "/embed/" in r.url
            else None,
        )
        page.goto(base_page, wait_until="domcontentloaded", timeout=30000)
        # Плеер подставляется скриптом через ~1–2с; ждём сам запрос опросом.
        deadline = time.time() + 15.0
        while time.time() < deadline:
            if caught:
                return caught[0]
            # Запрос не перехватили (например, плеер уже вставился из кеша) —
            # пробуем достать iframe из готового DOM.
            try:
                src = page.evaluate(
                    "() => { const f = document.querySelector("
                    "'iframe[src*=\"datavex\"], iframe[src*=\"corevia\"]'); "
                    "return f && f.src && f.src !== 'about:blank' ? f.src : null; }"
                )
                if src and ("datavex" in src or "corevia" in src):
                    return src
            except Exception:  # noqa: BLE001
                pass
            time.sleep(0.25)
        return caught[0] if caught else None

    try:
        embed = _lf_headless(act)
    except Exception as e:  # noqa: BLE001
        return "", "", {"ok": False, "error": "upstream", "reason": str(e)[:160]}
    if not embed:
        return "", "", {"ok": False, "error": "no_player"}
    player_html = _lf_fetch_embed_html(embed, page_origin)
    if not player_html:
        return "", "", {"ok": False, "error": "upstream", "reason": "embed fetch failed"}
    _lf_page_cache[base_page] = (time.time(), embed, player_html)
    if len(_lf_page_cache) > 32:
        oldest = min(_lf_page_cache, key=lambda k: _lf_page_cache[k][0])
        _lf_page_cache.pop(oldest, None)
    return embed, player_html, None


def lf_resolve(page_url: str) -> dict:
    """Страница фильма/сериала → плеер datavex/corevia → master.m3u8.

    Для сериалов `page|s=1|e=2` выбирает серию из playlist.seasons embed-плеера.
    """
    raw_key = (page_url or "").strip()
    base_page, want_season, want_episode = _split_ep_suffix(raw_key)
    if not base_page.startswith("https://") or ".lordfilm" not in base_page:
        return {"ok": False, "error": "bad_request", "reason": "lordfilm page only"}

    hit = _lf_resolve_cache.get(raw_key)
    if hit and time.time() - hit[0] < LF_RESOLVE_TTL:
        return hit[1]

    _embed, player_html, load_err = _lf_load_page(base_page)
    if load_err:
        return load_err

    seasons = _lf_parse_seasons(player_html)
    audio_names: dict[int, str] = {}
    picked_season: int | None = None
    picked_episode: int | None = None
    if seasons:
        picked = _lf_pick_episode(seasons, want_season, want_episode)
        if not picked:
            return {"ok": False, "error": "no_episode"}
        picked_season, chosen = picked
        picked_episode = _lf_int(chosen.get("episode"))
        master = str(chosen.get("hls") or "")
        audio_names = _lf_audio_from_obj(chosen.get("audio"))
    else:
        if want_season is not None or want_episode is not None:
            return {"ok": False, "error": "no_episode"}
        audio_names = _lf_parse_audio_labels(player_html)
        found = re.search(r'https://[^\s"\']+\.m3u8[^\s"\']*', player_html)
        if not found:
            return {"ok": False, "error": "no_stream"}
        master = found.group(0)
    if not master:
        return {"ok": False, "error": "no_stream"}
    proxied = LOCAL_BASE + "/lfstream?u=" + urllib.parse.quote(master, safe="")
    result = {
        "ok": True,
        "provider": "lordfilm",
        "url": proxied,
        "upstream": master,
        "subtitles": [],
        "referer": LF_EMBED_REFERER,
        "season": picked_season,
        "episode": picked_episode,
    }
    _lf_resolve_cache[raw_key] = (time.time(), result)
    if len(_lf_resolve_cache) > 256:
        oldest = min(_lf_resolve_cache, key=lambda k: _lf_resolve_cache[k][0])
        _lf_resolve_cache.pop(oldest, None)
    if audio_names:
        _lf_audio_labels[master] = (time.time(), audio_names)
        if len(_lf_audio_labels) > 512:
            oldest = min(_lf_audio_labels, key=lambda k: _lf_audio_labels[k][0])
            _lf_audio_labels.pop(oldest, None)
    return result


_lf_episodes_cache: dict[str, tuple[float, dict]] = {}
LF_EPISODES_TTL = 600.0


def lf_episodes(page_url: str) -> dict:
    """Список сезонов и серий сериала LordFilm из embed playlist.seasons."""
    raw_key = (page_url or "").strip()
    base_page, _s, _e = _split_ep_suffix(raw_key)
    if not base_page.startswith("https://") or ".lordfilm" not in base_page:
        return {"ok": False, "error": "bad_request", "reason": "lordfilm page only"}
    hit = _lf_episodes_cache.get(base_page)
    if hit and time.time() - hit[0] < LF_EPISODES_TTL:
        return hit[1]
    _embed, player_html, load_err = _lf_load_page(base_page)
    if load_err:
        return load_err
    seasons_out: list[dict] = []
    for se in _lf_sorted_seasons(_lf_parse_seasons(player_html)):
        se_num = _lf_int(se.get("season"))
        eps_out: list[dict] = []
        for ep in se.get("episodes") or []:
            ep_num = _lf_int(ep.get("episode"))
            audio = _lf_audio_from_obj(ep.get("audio"))
            voices = [audio[k] for k in sorted(audio)]
            cc = [
                str(c.get("url"))
                for c in (ep.get("cc") or [])
                if isinstance(c, dict) and c.get("url")
            ]
            duration = ep.get("duration")
            eps_out.append(
                {
                    "episode": ep_num,
                    "title": _lf_clean_ep_title(ep.get("title"), f"{ep_num} серия"),
                    "duration": _lf_int(duration) if duration is not None else None,
                    "voices": voices,
                    "subtitles": cc,
                }
            )
        if eps_out:
            seasons_out.append({"season": se_num, "episodes": eps_out})
    if not seasons_out:
        return {"ok": False, "error": "no_episodes"}
    result = {"ok": True, "provider": "lordfilm", "page": base_page, "seasons": seasons_out}
    _lf_episodes_cache[base_page] = (time.time(), result)
    if len(_lf_episodes_cache) > 64:
        oldest = min(_lf_episodes_cache, key=lambda k: _lf_episodes_cache[k][0])
        _lf_episodes_cache.pop(oldest, None)
    return result


def lf_stream(raw: str, range_header: str | None) -> tuple[int, dict, bytes]:
    """Прокси LordFilm: CDN interkh.com требует Referer плеера."""
    parsed = urllib.parse.urlparse(raw)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or not any(host.endswith(h) for h in LF_M3U8_HOSTS):
        return 400, {"content-type": "text/plain; charset=utf-8"}, b"host not allowed"
    headers = {"User-Agent": UA, "Referer": LF_EMBED_REFERER, "Accept": "*/*"}
    if range_header:
        headers["Range"] = range_header
    req = urllib.request.Request(raw, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            ctype = resp.headers.get("Content-Type", "application/octet-stream")
            body = resp.read()
            if b"#EXTM3U" in body[:16]:
                text = body.decode("utf-8", "replace")
                if "#EXT-X-STREAM-INF" in text and "#EXT-X-MEDIA:" in text:
                    text = _lf_label_audio_tracks(text, _lf_audio_mapping(raw))
                rewritten = _rewrite_generic(text, raw, LOCAL_BASE + "/lfstream")
                return 200, {"content-type": "application/vnd.apple.mpegurl"}, rewritten.encode()
            out = {"content-type": ctype}
            if resp.headers.get("Content-Range"):
                out["content-range"] = resp.headers["Content-Range"]
            return resp.status, out, body
    except urllib.error.HTTPError as e:
        return e.code, {"content-type": "text/plain; charset=utf-8"}, f"upstream {e.code}".encode()
    except Exception as e:  # noqa: BLE001
        return 502, {"content-type": "text/plain; charset=utf-8"}, str(e)[:160].encode()


def rt_search(query: str) -> dict:
    """RUTUBE: только то, что тянет на фильм, а не на обзор или трейлер.

    Сайт на запрос названия фильма отдаёт в основном «разбор», «трейлер» и
    «музыка из фильма». Отсекаем по длительности и по словам в заголовке.
    """
    url = (
        "https://rutube.ru/api/search/video/?query="
        + urllib.parse.quote(query)
        + "&limit=24"
    )
    try:
        payload = json.loads(fetch(url, referer=RUTUBE_REFERER))
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160]}

    noise = (
        "трейлер", "trailer", "обзор", "разбор", "реакция", "клип",
        "саундтрек", "музыка", "интервью", "нарезка", "моменты", "теории",
        "факты", "как снимали", "смотрит", "мнение",
    )
    items = []
    for video in payload.get("results", []):
        vid = video.get("id")
        if not vid:
            continue
        duration = video.get("duration") or 0
        if duration < MIN_TITLE_SECONDS:
            continue
        title = (video.get("title") or "").strip()
        if any(word in title.lower() for word in noise):
            continue
        items.append(
            {
                "title": title or vid,
                "id": vid,
                "duration": duration,
                "poster": video.get("thumbnail_url"),
                "page": f"https://rutube.ru/video/{vid}/",
                "author": (video.get("author") or {}).get("name"),
            }
        )
    return {"ok": True, "provider": "rutube", "query": query, "count": len(items), "items": items}


def rt_resolve(video_id: str) -> dict:
    video_id = video_id.strip()
    if not re.fullmatch(r"[a-zA-Z0-9]{8,40}", video_id):
        return {"ok": False, "error": "bad_request", "reason": "bad rutube id"}
    url = f"https://rutube.ru/api/play/options/{video_id}/"
    try:
        payload = json.loads(fetch(url, referer=RUTUBE_REFERER))
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160]}
    balancer = payload.get("video_balancer") or {}
    master = balancer.get("m3u8") or balancer.get("default")
    if not master:
        return {"ok": False, "error": "no_stream", "id": video_id}
    return {
        "ok": True,
        "provider": "rutube",
        "id": video_id,
        "url": LOCAL_BASE + RTUBE_STREAM_PATH + "?u=" + urllib.parse.quote(master, safe=""),
        "upstream": master,
        "title": payload.get("title"),
        "duration": payload.get("duration"),
    }


def rt_stream(raw: str, range_header: str | None) -> tuple[int, dict, bytes]:
    parsed = urllib.parse.urlparse(raw)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or not any(
        host == h or host.endswith("." + h) for h in RUTUBE_HOSTS
    ):
        return 400, {"content-type": "text/plain; charset=utf-8"}, b"host not allowed"
    headers = {"User-Agent": UA, "Referer": RUTUBE_REFERER, "Accept": "*/*"}
    if range_header:
        headers["Range"] = range_header
    req = urllib.request.Request(raw, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            ctype = resp.headers.get("Content-Type", "application/octet-stream")
            body = resp.read()
            if b"#EXTM3U" in body[:16]:
                text = body.decode("utf-8", "replace")
                rewritten = _rewrite_generic(text, raw, RTUBE_STREAM_PATH)
                return 200, {"content-type": "application/vnd.apple.mpegurl"}, rewritten.encode()
            out = {"content-type": ctype}
            if resp.headers.get("Content-Range"):
                out["content-range"] = resp.headers["Content-Range"]
            return resp.status, out, body
    except urllib.error.HTTPError as e:
        return e.code, {"content-type": "text/plain; charset=utf-8"}, f"upstream {e.code}".encode()
    except Exception as e:  # noqa: BLE001
        return 502, {"content-type": "text/plain; charset=utf-8"}, str(e)[:160].encode()


VLSTREAM_ALIAS = VIDLINK_STREAM_PATH


def _proxy_target(raw: str) -> str:
    """Разрешаем только dailymotion-CDN: сервис не должен быть открытым форвард-прокси."""
    parsed = urllib.parse.urlparse(raw)
    host = (parsed.hostname or "").lower()
    allowed = (
        host == "dailymotion.com"
        or host.endswith(".dailymotion.com")
        or host == "dmcdn.net"
        or host.endswith(".dmcdn.net")
    )
    if parsed.scheme != "https" or not allowed:
        raise ValueError(f"host '{host}' is not an allowed dailymotion CDN")
    return raw


def _rewrite_generic(body: str, base_url: str, alias: str, extra_query: str = "") -> str:
    """Переписать HLS-плейлист так, чтобы все URI шли через `alias`."""
    out_lines = []
    for line in body.splitlines():
        stripped = line.strip()
        if not stripped:
            out_lines.append(line)
            continue
        if stripped.startswith("#"):
            def repl(match: re.Match[str]) -> str:
                target = urllib.parse.urljoin(base_url, match.group(1))
                return 'URI="' + alias + "?u=" + urllib.parse.quote(target, safe="") + extra_query + '"'

            out_lines.append(re.sub(r'URI="([^"]+)"', repl, line))
            continue
        target = urllib.parse.urljoin(base_url, stripped)
        out_lines.append(alias + "?u=" + urllib.parse.quote(target, safe="") + extra_query)
    return "\n".join(out_lines) + "\n"


def _rewrite_playlist(body: str, base_url: str) -> str:
    out_lines = []
    for line in body.splitlines():
        stripped = line.strip()
        if not stripped:
            out_lines.append(line)
            continue
        if stripped.startswith("#"):
            # Подменяем URI="..." внутри тегов (ключи, медиа-плейлисты).
            def repl(match: re.Match[str]) -> str:
                target = urllib.parse.urljoin(base_url, match.group(1))
                return 'URI="' + DMSTREAM_PATH + "?u=" + urllib.parse.quote(target, safe="") + '"'

            out_lines.append(re.sub(r'URI="([^"]+)"', repl, line))
            continue
        target = urllib.parse.urljoin(base_url, stripped)
        out_lines.append(DMSTREAM_PATH + "?u=" + urllib.parse.quote(target, safe=""))
    return "\n".join(out_lines) + "\n"


def dm_stream(raw: str, range_header: str | None) -> tuple[int, dict, bytes]:
    """GET из dailymotion-CDN с Referer. HLS-плейлисты переписываются на себя."""
    try:
        target = _proxy_target(raw)
    except ValueError as e:
        return 400, {"content-type": "text/plain; charset=utf-8"}, str(e).encode()

    # Плейлист кешируем: подпись `sec=` одноразовая, а плеер запрашивает
    # мастер повторно (перемотка, повторное открытие, hls.js retry).
    cache_key = target.split("?")[0]
    cached = _dm_cache.get(cache_key)
    if cached and time.time() - cached["at"] < DM_CACHE_TTL:
        text = cached["text"]
        return 200, {"content-type": "application/vnd.apple.mpegurl"}, _rewrite_playlist(text, target).encode()

    # CDN требует одновременно Referer и Accept: с одним Referer urllib
    # получает 403 (curl проходит, у него Accept по умолчанию).
    headers = {"User-Agent": UA, "Referer": DM_REFERER, "Accept": "*/*"}
    if range_header:
        headers["Range"] = range_header
    req = urllib.request.Request(target, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            status = resp.status
            ctype = resp.headers.get("Content-Type", "application/octet-stream")
            body = resp.read()
            extra = {}
            if ctype.startswith("application/vnd.apple.mpegurl") or target.split("?")[0].endswith(".m3u8"):
                text = body.decode("utf-8", "replace")
                if text.lstrip().startswith("#EXTM3U"):
                    _dm_cache[cache_key] = {"at": time.time(), "text": text}
                    rewritten = _rewrite_playlist(text, target)
                    return 200, {"content-type": "application/vnd.apple.mpegurl"}, rewritten.encode()
            if resp.headers.get("Content-Range"):
                extra["content-range"] = resp.headers["Content-Range"]
            if resp.headers.get("Content-Length"):
                extra["content-length"] = resp.headers["Content-Length"]
            return status, {"content-type": ctype, **extra}, body
    except urllib.error.HTTPError as e:
        return e.code, {"content-type": "text/plain; charset=utf-8"}, f"upstream {e.code}".encode()
    except Exception as e:  # noqa: BLE001
        return 502, {"content-type": "text/plain; charset=utf-8"}, str(e)[:200].encode()


def _uakino_players(page_url: str, page_html: str) -> list[dict]:
    """uakino: часть тайтлов держит плеер не в iframe, а в AJAX-блоке
    /engine/ajax/playlists.php (mod=dle). Он отдаёт data-file на ashdi.vip
    с озвучками — это и есть источники для «Матриці» и подобных.
    """
    if cf_requests is None:
        return []
    match = re.search(r'id="pre"[^>]*data-news_id="(\d+)"', page_html)
    if not match:
        return []
    news_id = match.group(1)
    ajax = "https://uakino.best/engine/ajax/playlists.php"
    try:
        session = cf_requests.Session(impersonate="chrome")
        resp = session.get(
            ajax,
            params={"news_id": news_id, "xfield": "playlist"},
            headers={
                "Referer": page_url,
                "X-Requested-With": "XMLHttpRequest",
                "Accept": "application/json, text/javascript, */*; q=0.01",
            },
            timeout=TIMEOUT,
        )
        payload = json.loads(resp.text)
    except Exception:  # noqa: BLE001
        return []
    inner = payload.get("response") or ""
    out = []
    for url, voice in re.findall(
        r'data-file="([^"]+)"\s+data-id="[^"]*"\s+data-voice="([^"]*)"', inner
    ):
        if not url.startswith("https://"):
            continue
        out.append({"url": html_unescape(voice) or "UA", "player": url})
    return out


def html_unescape(text: str) -> str:
    return (
        text.replace("&amp;", "&")
        .replace("&quot;", '"')
        .replace("&#039;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .strip()
    )


def search(provider: str, query: str) -> dict:
    if provider not in SEARCH:
        return {"ok": False, "error": "unknown_provider", "reason": provider}
    origin, pattern = SEARCH[provider]

    # --- uakino: поиск живёт только POST-ом в прогретой сессии на /ua/ ---
    if provider == "uakino":
        return _uakino_search(origin, pattern, query)

    # --- kinoukr: поиск требует логина, поэтому только каталог ---
    if provider == "kinoukr":
        return _catalog_search(origin, pattern, query, ["content", "films"])

    body = urllib.parse.urlencode(
        {"do": "search", "subaction": "search", "story": query}
    ).encode()
    try:
        html = fetch(origin + "/index.php?do=search", referer=origin + "/", data=body)
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160]}

    links = list(dict.fromkeys(re.findall(pattern, html)))[:MAX_ITEMS]

    # Фильтрация по релевантности — в _describe_links (там есть заголовки).
    def describe(link: str) -> dict | None:
        try:
            page = smart_fetch(link, referer=origin + "/")
        except Exception:  # noqa: BLE001
            return None
        title_m = re.search(r"<title>([^<]*)</title>", page)
        title = (title_m.group(1) if title_m else link).strip()
        title = re.sub(r"\s*скачати.*$", "", title, flags=re.I)[:120]
        player_id = None
        for name, pat in IFRAME_PATTERNS.items():
            m = re.search(pat, page)
            if m:
                player_id = {"provider": name, "url": m.group(1)}
                break
        return {"title": title, "page": link, "player": player_id}

    with ThreadPoolExecutor(max_workers=DETAIL_WORKERS) as pool:
        described = list(pool.map(describe, links))
    items = [d for d in described if d]
    items = _only_relevant(items, query)
    return {"ok": True, "provider": provider, "query": query, "count": len(items), "items": items}


def _uk_spellings(word: str) -> list[str]:
    """Русское слово -> украинские варианты написания, встречающиеся в адресах."""
    pairs = [("и", "і"), ("ы", "и"), ("э", "е"), ("ё", "йо"), ("ъ", "")]
    out: list[str] = []
    for ru, uk in pairs:
        if ru in word:
            out.append(word.replace(ru, uk))
    return out


def _to_ukrainian(text: str) -> str:
    """Грубая транслитерация написания ru -> uk для поиска по каталогам.

    Не перевод: каталоги ищут по названию, а названия в украинской локализации
    отличаются в основном буквами. Этого хватает, чтобы «Интерстеллар» нашёл
    «Інтерстеллар», а «Побег из Шоушенка» — «Втеча з Шоушенка» по общим словам.
    """
    # По буквам, одним проходом: последовательные replace давали каскад
    # (и→і, затем ы→и превращало уже переведённое).
    single = {"и": "і", "ы": "и", "э": "е", "ъ": ""}
    out = []
    for ch in text:
        low = ch.lower()
        if low in single:
            rep = single[low]
            out.append(rep.upper() if ch.isupper() and rep else rep)
        elif low == "ё":
            out.append("ЙО" if ch.isupper() else "йо")
        else:
            out.append(ch)
    word = "".join(out)
    # Названия, где одного набора букв мало.
    for ru, uk in (("Побег", "Втеча"), ("побег", "втеча"), ("Из ", "Із "), ("из ", "із ")):
        word = word.replace(ru, uk)
    return word


def _translate_uk(text: str) -> str | None:
    """Русское название -> украинское через бесплатный Memory API.

    Побуквенная замена не спасает: «Матрица» надо искать как «Матриця»,
    «Начало» — как «Початок», «Во все тяжкие» — как «Пуститися берега».
    """
    try:
        url = (
            "https://api.mymemory.translated.net/get?q="
            + urllib.parse.quote(text)
            + "&langpair=ru|uk"
        )
        payload = json.loads(fetch(url))
        out = (payload.get("responseData") or {}).get("translatedText") or ""
    except Exception:  # noqa: BLE001
        return None
    out = re.sub(r"^[XХ]\s*[-–—]\s*", "", out.strip())      # «X- матриця»
    out = out.strip(" .,;:!?\"'«»").strip()
    if not out or out.lower() == text.lower():
        return None
    if len(out) > 120:
        return None
    return out


def _uakino_search(origin: str, pattern: str, query: str) -> dict:
    """uakino.best: CF пропускает POST только внутри прогретой сессии,
    и результат приходит как 200 на /ua/, а не на /index.php?do=search."""
    if cf_requests is None:
        return {"ok": False, "error": "no_curl_cffi", "reason": "pip install curl_cffi"}
    headers = {
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "ru-RU,ru;q=0.9,uk;q=0.8,en;q=0.7",
    }
    try:
        session = cf_requests.Session(impersonate="chrome")
        base = origin + "/ua/"
        session.get(base, headers=headers, timeout=SEARCH_TIMEOUT)
        resp = session.post(
            base,
            data={"do": "search", "subaction": "search", "story": query},
            headers={
                **headers,
                "Referer": base,
                "Origin": origin,
                "Content-Type": "application/x-www-form-urlencoded",
            },
            timeout=SEARCH_TIMEOUT,
        )
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160]}
    if resp.status_code != 200:
        return {"ok": False, "error": "upstream_status", "status": resp.status_code}
    links = list(dict.fromkeys(re.findall(pattern, resp.text)))[:MAX_ITEMS]
    return _describe_links(origin, links, query, "uakino")


def _catalog_search(origin: str, pattern: str, query: str, sections: list[str]) -> dict:
    """Сайт без рабочего поиска: берём каталог и фильтруем по подстроке."""
    links: list[str] = []
    for section in sections:
        try:
            html = smart_fetch(f"{origin}/{section}/", referer=origin + "/")
        except Exception:  # noqa: BLE001
            continue
        for found in re.findall(pattern, html):
            link = found if found.startswith("http") else origin + found
            if link not in links:
                links.append(link)
    if not links:
        return {"ok": False, "error": "no_catalog", "provider": "kinoukr"}
    needle = query.strip().lower()
    # Без совпадений возвращаем пусто, а не весь каталог: иначе в выдачу
    # попадают случайные фильмы и вытесняют релевантные из других каталогов.
    filtered = [l for l in links if needle and needle in l.lower()]
    if not filtered:
        return {"ok": True, "provider": "kinoukr", "query": query, "count": 0, "items": []}
    return _describe_links(origin, filtered[:MAX_ITEMS], query, "kinoukr")


def _describe_links(origin: str, links: list[str], query: str, provider: str) -> dict:
    def describe(link: str) -> dict | None:
        try:
            page = smart_fetch(link, referer=origin + "/")
        except Exception:  # noqa: BLE001
            return None
        title_m = re.search(r"<title>([^<]*)</title>", page)
        title = (title_m.group(1) if title_m else link).strip()
        title = re.sub(r"\s*скачати.*$", "", title, flags=re.I)[:120]
        player_id = None
        for name, pat in IFRAME_PATTERNS.items():
            m = re.search(pat, page)
            if m:
                player_id = {"provider": name, "url": m.group(1)}
                break
        return {"title": title, "page": link, "player": player_id}

    with ThreadPoolExecutor(max_workers=DETAIL_WORKERS) as pool:
        described = list(pool.map(describe, links))
    items = [d for d in described if d]
    items = _only_relevant(items, query)
    return {"ok": True, "provider": provider, "query": query, "count": len(items), "items": items}


def _query_tokens(query: str) -> list[str]:
    """Слова запроса плюс их украинские варианты написания."""
    tokens: list[str] = []
    for word in re.split(r"\W+", query.lower()):
        if len(word) > 2:
            tokens.append(word)
            tokens.extend(_uk_spellings(word))
    return tokens


def _only_relevant(items: list[dict], query: str) -> list[dict]:
    """Оставляет только то, что действительно про запрос.

    DLE-поиск на этих сайтах умеет «широкий» режим: на русский запрос он
    молча отдаёт главную страницу, и в выдачу попадают случайные фильмы.
    Лучше вернуть пусто, чем подсунуть пользователю чужое кино.
    """
    tokens = _query_tokens(query)
    if not tokens:
        return items
    kept = [
        item
        for item in items
        if any(t in (item.get("title") or "").lower() for t in tokens)
        or any(t in (item.get("page") or "").lower() for t in tokens)
    ]
    return kept


# ===========================================================================
# Collaps — серый HLS-балансер. Название → TMDB → Kinopoisk/IMDb ID →
# embed-HTML с мастер-плейлистом. Кэш и ограничение частоты обязательны:
# после ~15 быстрых запросов API временно отвечает 404 (отходит ~25 с).
# ===========================================================================
COLLAPS_API = "https://api.luxembd.ws"
COLLAPS_TOKEN = "eedefb541aeba871dcfc756e6b31c02e"
COLLAPS_REFERER = "https://kinokrad.my/"
COLLAPS_TTL = 1800.0            # кэш результатов поиска (название → ID)
COLLAPS_RESOLVE_TTL = 3600.0    # кэш мастер-плейлиста
COLLAPS_NEG_TTL = 20.0          # негативный кэш (404/ошибка)
COLLAPS_GAP = 1.15              # минимальный интервал между запросами к API

_collaps_search_cache: dict[str, tuple[float, dict]] = {}
_collaps_search_lock = threading.Lock()
_collaps_cache: dict[str, tuple[float, dict]] = {}
_collaps_lock = threading.Lock()
_collaps_rate_lock = threading.Lock()
_collaps_last_call = 0.0
_collaps_suffix_re = re.compile(r"^(.*?)\|s=(\d+)\|e=(\d+)$")


def _collaps_tmdb_token() -> str:
    """Токен TMDB: из окружения, иначе из пользовательской переменной Windows.

    Резолвер может быть запущен отдельно от sc.exe, поэтому читаем реестр.
    """
    tok = os.environ.get("SC_TMDB_TOKEN", "").strip()
    if tok:
        return tok
    if winreg is not None:
        for root in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
            try:
                with winreg.OpenKey(root, r"Environment") as key:
                    value, _ = winreg.QueryValueEx(key, "SC_TMDB_TOKEN")
                    if isinstance(value, str) and value.strip():
                        return value.strip()
            except OSError:
                continue
    return ""


def _collaps_tmdb_get(path: str, token: str, timeout: float = 7.0) -> dict:
    req = urllib.request.Request(
        "https://api.themoviedb.org/3" + path,
        headers={"Authorization": "Bearer " + token, "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", "replace"))


def _collaps_wikidata_kp(qids: list[str], timeout: float = 6.0) -> dict[str, str]:
    """Wikidata P2603 (ID Кинопоиска) для набора Q-id одним запросом."""
    out: dict[str, str] = {}
    if not qids:
        return out
    url = (
        "https://www.wikidata.org/w/api.php?action=wbgetentities&props=claims&format=json&ids="
        + urllib.parse.quote("|".join(qids[:40]))
    )
    req = urllib.request.Request(url, headers={"User-Agent": "KADR-media-resolver/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8", "replace"))
    except Exception:  # noqa: BLE001
        return out
    for qid, ent in (data.get("entities") or {}).items():
        for claim in ((ent or {}).get("claims") or {}).get("P2603", []):
            try:
                value = claim["mainsnak"]["datavalue"]["value"]
            except (KeyError, TypeError):
                continue
            if isinstance(value, str) and value.strip().isdigit():
                out[qid] = value.strip()
                break
    return out


def _collaps_key_id(ident: str, kind: str, title: str = "") -> str:
    """Компактный ключ item_id: collaps|kp=..|imdb=..|kind=..|title=.."""
    safe_title = re.sub(r"[|]+", " ", (title or "").strip())[:120]
    parts = [f"kp={ident}"] if ident else []
    parts.append(f"kind={kind}")
    if safe_title:
        parts.append(f"title={safe_title}")
    return "collaps|" + "|".join(parts)


def collaps_search(query: str) -> dict:
    q = (query or "").strip()
    if not q:
        return {"ok": True, "provider": "collaps", "query": q, "count": 0, "items": []}
    key = q.lower()
    with _collaps_search_lock:
        hit = _collaps_search_cache.get(key)
        if hit and time.time() - hit[0] < COLLAPS_TTL:
            return hit[1]
    token = _collaps_tmdb_token()
    if not token:
        return {"ok": False, "error": "not_configured", "reason": "SC_TMDB_TOKEN is missing"}
    try:
        found = _collaps_tmdb_get(
            "/search/multi?query=" + urllib.parse.quote(q) + "&language=ru&include_adult=false&page=1",
            token,
        )
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160]}
    raw = [r for r in (found.get("results") or []) if r.get("media_type") in ("movie", "tv")][:5]

    def _ext(item: dict) -> dict:
        mt, tid = item["media_type"], item.get("id")
        info = {"mt": mt, "tid": tid, "imdb": "", "wd": ""}
        try:
            ext = _collaps_tmdb_get("/%s/%s/external_ids" % (mt, tid), token, timeout=5.0)
            info["imdb"] = ext.get("imdb_id") or ""
            info["wd"] = ext.get("wikidata_id") or ""
        except Exception:  # noqa: BLE001
            pass
        return info

    with ThreadPoolExecutor(max_workers=4) as pool:
        infos = list(pool.map(_ext, raw))
    wd_ids = [i["wd"] for i in infos if i["wd"]]
    kp_by_wd = _collaps_wikidata_kp(wd_ids)

    items: list[dict] = []
    seen: set[str] = set()
    for item, info in zip(raw, infos):
        kp = kp_by_wd.get(info["wd"], "")
        imdb = info["imdb"]
        if not kp and not imdb:
            continue
        kind = "series" if info["mt"] == "tv" else "movie"
        title = item.get("title") or item.get("name") or q
        date = item.get("release_date") or item.get("first_air_date") or ""
        year = _lf_int(date[:4], 0) or None
        dedupe = f"{kind}:{kp or imdb}"
        if dedupe in seen:
            continue
        seen.add(dedupe)
        parts = []
        if kp:
            parts.append("kp=" + kp)
        if imdb:
            parts.append("imdb=" + imdb)
        parts.append("kind=" + kind)
        parts.append("title=" + re.sub(r"[|]+", " ", title)[:120])
        items.append(
            {
                "title": title,
                "page": "collaps|" + "|".join(parts),
                "kind": kind,
                "year": year,
                "kp": kp,
                "imdb": imdb,
            }
        )
    result = {"ok": True, "provider": "collaps", "query": q, "count": len(items), "items": items}
    with _collaps_search_lock:
        _collaps_search_cache[key] = (time.time(), result)
    return result


def _collaps_parse_key(raw: str) -> tuple[dict, int | None, int | None]:
    """`collaps|kp=..|kind=..|title=..|s=1|e=2` → (поля, сезон, серия)."""
    want_s = want_e = None
    base = (raw or "").strip()
    m = _collaps_suffix_re.match(base)
    if m:
        base = m.group(1)
        want_s, want_e = int(m.group(2)), int(m.group(3))
    fields: dict[str, str] = {}
    for part in base.split("|")[1:]:
        if "=" in part:
            k, v = part.split("=", 1)
            fields[k.strip()] = v.strip()
    return fields, want_s, want_e


def _collaps_parse_seasons(player_html: str) -> list[dict]:
    idx = player_html.find("seasons:")
    if idx < 0:
        return []
    start = player_html.find("[", idx)
    if start < 0:
        return []
    # внутри массива бывают строки с '[' и ']' — ищем конец по балансу, как в _lf_parse_seasons
    tail = player_html[idx:]
    try:
        return _lf_parse_seasons("seasons: " + tail[tail.find("[") :][:400000])
    except Exception:  # noqa: BLE001
        return []


def _collaps_audio_names(obj) -> list[str]:
    if isinstance(obj, dict):
        names = obj.get("names")
        if isinstance(names, list):
            return [str(n).strip() for n in names if str(n).strip()]
    return []


def _collaps_fetch_embed(ident_kind: str, ident: str) -> tuple[int, str]:
    """Один запрос embed-HTML с глобальным ограничением частоты."""
    global _collaps_last_call
    url = f"{COLLAPS_API}/embed/{ident_kind}/{urllib.parse.quote(str(ident))}?token={COLLAPS_TOKEN}"
    with _collaps_rate_lock:
        wait = _collaps_last_call + COLLAPS_GAP - time.time()
        if wait > 0:
            time.sleep(wait)
        _collaps_last_call = time.time()
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": UA,
            "Referer": COLLAPS_REFERER,
            "Origin": COLLAPS_REFERER.rstrip("/"),
            "Accept": "text/html,application/xhtml+xml,*/*;q=0.8",
        },
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=12) as resp:
            return resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        try:
            body = e.read().decode("utf-8", "replace")[:200]
        except Exception:  # noqa: BLE001
            body = ""
        return e.code, body


def collaps_resolve(page_key: str, local_base: str = "http://127.0.0.1:8790") -> dict:
    raw_key = (page_key or "").strip()
    if not raw_key:
        return {"ok": False, "error": "bad_request", "reason": "page required"}
    if not raw_key.startswith("collaps|"):
        return {"ok": False, "error": "bad_request", "reason": "collaps key expected"}
    with _collaps_lock:
        hit = _collaps_cache.get(raw_key)
        if hit and time.time() - hit[0] < (COLLAPS_RESOLVE_TTL if hit[1].get("ok") else COLLAPS_NEG_TTL):
            return hit[1]
    fields, want_s, want_e = _collaps_parse_key(raw_key)
    kp, imdb = fields.get("kp", ""), fields.get("imdb", "")
    attempts: list[tuple[str, str]] = []
    if kp:
        attempts.append(("kp", kp))
    if imdb:
        attempts.append(("imdb", imdb))
    if not attempts:
        return {"ok": False, "error": "bad_request", "reason": "no kp/imdb id"}

    html = ""
    used: tuple[str, str] | None = None
    last_code = 0
    for kind_id, ident in attempts:
        try:
            status, body = _collaps_fetch_embed(kind_id, ident)
        except Exception as e:  # noqa: BLE001
            last_code = 0
            html = ""
            continue
        last_code = status
        if status == 200 and ("makePlayer" in body or "seasons:" in body):
            html, used = body, (kind_id, ident)
            break
    if not html or used is None:
        result = {"ok": False, "error": "not_found", "reason": f"embed HTTP {last_code}"}
        with _collaps_lock:
            _collaps_cache[raw_key] = (time.time(), result)
        return result

    page_title_m = re.search(r"<title>([^<]+)</title>", html)
    page_title = page_title_m.group(1).strip() if page_title_m else fields.get("title", "")
    series = "seasons:" in html
    chosen: dict | None = None
    picked_season: int | None = None
    picked_episode: int | None = None
    audio_names: list[str] = []
    master = ""
    if series:
        seasons = _collaps_parse_seasons(html)
        ordered: list[tuple[int, dict, list[dict]]] = []
        for se in seasons:
            if not isinstance(se, dict):
                continue
            eps = [e for e in (se.get("episodes") or []) if isinstance(e, dict)]
            if eps:
                ordered.append((_lf_int(se.get("season"), 0), se, eps))
        ordered.sort(key=lambda row: row[0])
        if ordered:
            season_no, _se, eps = ordered[0]
            if want_s is not None:
                for row in ordered:
                    if row[0] == want_s:
                        season_no, _se, eps = row
                        break
            eps_sorted = sorted(eps, key=lambda e: _lf_int(e.get("episode"), 9999))
            ep = eps_sorted[0]
            if want_e is not None:
                for candidate in eps_sorted:
                    if _lf_int(candidate.get("episode"), -1) == want_e:
                        ep = candidate
                        break
            picked_season = season_no
            picked_episode = _lf_int(ep.get("episode"), 0)
            chosen = ep
        if chosen is None:
            result = {"ok": False, "error": "no_stream", "reason": "no episodes in embed"}
            with _collaps_lock:
                _collaps_cache[raw_key] = (time.time(), result)
            return result
        master = str(chosen.get("hls") or chosen.get("dasha") or chosen.get("dash") or "").strip()
        audio_names = _collaps_audio_names(chosen.get("audio"))
    else:
        m = re.search(r'hls:\s*"([^"]+)"', html) or re.search(r'dasha?:\s*"([^"]+)"', html)
        master = m.group(1).strip() if m else ""
        am = re.search(r'audio:\s*\{[^{}]*?"names"\s*:\s*\[([^\]]*)\]', html, re.S)
        if am:
            try:
                audio_names = [str(x).strip() for x in json.loads("[" + am.group(1) + "]") if str(x).strip()]
            except Exception:  # noqa: BLE001
                audio_names = []

    if not master or not master.startswith("http"):
        result = {"ok": False, "error": "no_stream", "reason": "master playlist not found"}
        with _collaps_lock:
            _collaps_cache[raw_key] = (time.time(), result)
        return result
    proxied = local_base.rstrip("/") + "/cstream?u=" + urllib.parse.quote(master, safe="")
    result = {
        "ok": True,
        "provider": "collaps",
        "url": proxied,
        "upstream": master,
        "referer": COLLAPS_REFERER,
        "title": re.sub(r"\s*\(\d+ сезон\).*?серия\)?\)?\s*$", "", page_title).strip() or fields.get("title", ""),
        "voice": audio_names[0] if audio_names else None,
        "audio": audio_names,
        "kind": "series" if series else "movie",
        "season": picked_season,
        "episode": picked_episode,
        "source_id": used[1],
    }
    with _collaps_lock:
        _collaps_cache[raw_key] = (time.time(), result)
    return result


def _collaps_host_allowed(host: str) -> bool:
    host = (host or "").lower().strip("[]")
    if not host or host in ("localhost",):
        return False
    try:
        infos = socket.getaddrinfo(host, None)
    except Exception:  # noqa: BLE001
        return False
    for info in infos:
        try:
            ip = ipaddress.ip_address(info[4][0])
        except ValueError:
            return False
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            return False
    return True


def _collaps_wrap_uri(target: str, base_url: str, local_base: str) -> str:
    absu = urllib.parse.urljoin(base_url, target.strip())
    return local_base.rstrip("/") + "/cstream?u=" + urllib.parse.quote(absu, safe="")


def _collaps_rewrite(text: str, base_url: str, local_base: str) -> str:
    out: list[str] = []
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            out.append(line)
            continue
        if stripped.startswith("#"):
            out.append(
                re.sub(
                    r'URI="([^"]+)"',
                    lambda m: 'URI="' + _collaps_wrap_uri(m.group(1), base_url, local_base) + '"',
                    line,
                )
            )
            continue
        out.append(_collaps_wrap_uri(stripped, base_url, local_base))
    return "\n".join(out) + "\n"


def collaps_stream(raw: str, range_header: str | None, head_only: bool, local_base: str):
    """Прокси HLS/сегментов Collaps: переписывает плейлисты, стримит сегменты чанками."""
    parsed = urllib.parse.urlparse(raw)
    if parsed.scheme != "https" or not _collaps_host_allowed(parsed.hostname or ""):
        return 400, {"content-type": "text/plain; charset=utf-8"}, b"host not allowed"
    headers = {
        "User-Agent": UA,
        "Accept": "*/*",
        "Accept-Encoding": "identity",
        "Referer": COLLAPS_REFERER,
    }
    if range_header:
        headers["Range"] = range_header
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(raw, headers=headers, method="HEAD" if head_only else "GET")
    try:
        resp = opener.open(req, timeout=12)
    except urllib.error.HTTPError as e:
        code = e.code
        if head_only and code in (405, 501):
            return collaps_stream(raw, range_header, False, local_base)
        return code, {"content-type": "text/plain; charset=utf-8"}, f"upstream {code}".encode()
    except Exception as e:  # noqa: BLE001
        return 502, {"content-type": "text/plain; charset=utf-8"}, str(e)[:160].encode()
    try:
        ctype = resp.headers.get("Content-Type", "") or "application/octet-stream"
        is_playlist = parsed.path.lower().endswith((".m3u8", ".m3u")) or "mpegurl" in ctype.lower()
        if head_only:
            with resp:
                length = resp.headers.get("Content-Length")
            out = {"content-type": ctype}
            if length:
                out["content-length"] = length
            return 200, out, b""
        if is_playlist:
            with resp:
                body = resp.read()
            text = body.decode("utf-8", "replace")
            if "#EXTM3U" in text[:32]:
                rewritten = _collaps_rewrite(text, raw, local_base).encode("utf-8")
                return 200, {"content-type": "application/vnd.apple.mpegurl"}, rewritten
            return resp.status, {"content-type": ctype}, body
        out = {"content-type": ctype}
        for name in ("content-range", "accept-ranges", "content-length"):
            if resp.headers.get(name):
                out[name] = resp.headers[name]
        status = getattr(resp, "status", 200)
        return status, out, resp
    except Exception as e:  # noqa: BLE001
        try:
            resp.close()
        except Exception:  # noqa: BLE001
            pass
        return 502, {"content-type": "text/plain; charset=utf-8"}, str(e)[:160].encode()


# --- VideoHUB (CDNvideohub) — Python-порт нативного Rust-резолвера (crates/ua-resolver/src/videohub.rs).
# Публичный API без ключа: plapi.cdnvideohub.com; отвечает только на браузерные UA/Origin/Referer.
# Ссылки VK CDN привязаны к IP запрашивающего, поэтому весь поток идёт через локальный /vhstream.
VH_API = "https://plapi.cdnvideohub.com"
VH_PUB = "12"
VH_ORIGIN = "https://cinema-hd.tv"
VH_REFERER = "https://cinema-hd.tv/"
_VH_HEADERS = {"User-Agent": UA, "Origin": VH_ORIGIN, "Referer": VH_REFERER, "Accept": "application/json"}
_vh_cache: dict[str, tuple[float, object]] = {}
_vh_lock = threading.Lock()


def _vh_cached(key: str, ttl: float, fn):
    now = time.time()
    with _vh_lock:
        hit = _vh_cache.get(key)
    if hit and now - hit[0] < ttl:
        return hit[1]
    val = fn()
    with _vh_lock:
        _vh_cache[key] = (time.time(), val)
    return val


def _vh_get_json(url: str, timeout: float = 12.0) -> dict:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(url, headers=dict(_VH_HEADERS))
    with opener.open(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", "replace"))


def videohub_search(query: str) -> dict:
    text = (query or "").strip()
    if not text:
        return {"ok": True, "provider": "videohub", "count": 0, "items": []}

    def run() -> dict:
        found = collaps_search(text)
        if not found.get("ok"):
            return {"ok": False, "provider": "videohub", "error": found.get("error"), "reason": found.get("reason")}
        items, seen = [], set()
        for it in found.get("items") or []:
            kp = str(it.get("kp") or "").strip()
            if not kp.isdigit():
                continue
            kind = "series" if it.get("kind") == "series" else "movie"
            if (kind, kp) in seen:
                continue
            seen.add((kind, kp))
            title = re.sub(r"\s*\|\s*", " ", str(it.get("title") or "")).strip()
            year = it.get("year")
            parts = [f"kp={kp}", f"kind={kind}"]
            if year:
                parts.append(f"year={year}")
            parts.append("title=" + title[:120])
            items.append({"id": f"{kind}:{kp}", "title": title or text, "page": "videohub|" + "|".join(parts),
                          "kind": kind, "kp": kp, **({"year": year} if year else {})})
        return {"ok": True, "provider": "videohub", "query": text, "count": len(items), "items": items}

    return _vh_cached("search:" + text.lower(), 1800, run)


def videohub_resolve(page_key: str, local_base: str = "http://127.0.0.1:8790") -> dict:
    raw_key = (page_key or "").strip()
    if not raw_key.startswith("videohub|"):
        return {"ok": False, "provider": "videohub", "error": "bad_request", "reason": "videohub key expected"}
    base = re.sub(r"\|s=\d+\|e=\d+$", "", raw_key)
    fields = {}
    for part in base.split("|")[1:]:
        if "=" in part:
            k, v = part.split("=", 1)
            fields[k.strip()] = v.strip()

    def fail(code: str, reason: str) -> dict:
        return {"ok": False, "provider": "videohub", "error": code, "reason": reason[:240]}

    kp = fields.get("kp", "")
    if not kp.isdigit():
        return fail("bad_request", "videohub key needs numeric kp")
    m = re.search(r"\|s=(\d+)\|e=(\d+)$", raw_key)
    want_s, want_e = (int(m.group(1)), int(m.group(2))) if m else (None, None)
    try:
        def load() -> dict:
            return _vh_get_json(f"{VH_API}/api/v1/player/sv/playlist?pub={VH_PUB}&aggr=kp&id={kp}")
        playlist = _vh_cached("cat:" + kp, 3600, load)
    except Exception as e:  # noqa: BLE001
        return fail("upstream", str(e)[:160])
    items = [i for i in (playlist.get("items") or []) if isinstance(i, dict)]
    if not items:
        return fail("not_found", "no playlist items for this kinopoisk id")
    title = str(playlist.get("titleName") or fields.get("title") or "").strip()
    is_series = bool(playlist.get("isSerial")) or any(i.get("season") is not None and i.get("episode") is not None for i in items)

    def num(i: dict, key: str) -> int | None:
        try:
            return int(i.get(key))
        except (TypeError, ValueError):
            return None

    if is_series:
        ep_items = [i for i in items if num(i, "season") is not None and num(i, "episode") is not None]
        seasons = sorted({num(i, "season") for i in ep_items})
        season = want_s if want_s in seasons else min(seasons, key=lambda s: (abs(s - (want_s if want_s is not None else seasons[0])), s))
        eps = sorted({num(i, "episode") for i in ep_items if num(i, "season") == season})
        episode = want_e if want_e in eps else min(eps, key=lambda e: (abs(e - (want_e if want_e is not None else eps[0])), e))
        group = [i for i in ep_items if num(i, "season") == season and num(i, "episode") == episode]
        picked_s, picked_e = season, episode
    else:
        group = items
        picked_s, picked_e = None, None

    want_voice = fields.get("voice", "").lower()
    if want_voice:
        for pos, it in enumerate(group):
            if want_voice in str(it.get("voiceStudio") or it.get("voiceType") or "").lower():
                if pos:
                    group.insert(0, group.pop(pos))
                break
    audio = []
    for it in group:
        name = str(it.get("voiceStudio") or it.get("voiceType") or "").strip()
        if name and name.lower() not in {a.lower() for a in audio}:
            audio.append(name)

    master, used, errors = "", "", []
    for it in [i for i in group if i.get("vkId")][:3]:
        vk = str(it["vkId"])
        try:
            video = _vh_get_json(f"{VH_API}/api/v1/player/sv/video/{urllib.parse.quote(vk, safe='')}")
            status = str(video.get("status") or "")
            if status and status != "STATUS_OK":
                raise ValueError("status " + status)
            hls = str(((video.get("sources") or {}).get("hlsUrl")) or video.get("hlsUrl") or "").strip()
            if not hls.startswith(("http://", "https://")):
                raise ValueError("no hlsUrl")
            master, used = hls, vk
            break
        except Exception as e:  # noqa: BLE001
            errors.append(f"{vk}: {e}")
    if not master:
        return fail("no_stream", "video lookup failed (" + "; ".join(errors) + ")")
    return {
        "ok": True, "provider": "videohub", "url": local_base.rstrip("/") + "/vhstream?u=" + urllib.parse.quote(master, safe=""),
        "upstream": master, "referer": VH_REFERER, "title": title,
        "voice": str(group[0].get("voiceStudio") or group[0].get("voiceType") or ""), "audio": audio,
        "kind": "series" if is_series else "movie", "season": picked_s, "episode": picked_e, "source_id": used,
    }


def _vh_host_allowed(host: str) -> bool:
    return _collaps_host_allowed(host)


def _vh_wrap(target: str, base_url: str, local_base: str) -> str:
    absu = urllib.parse.urljoin(base_url, target.strip())
    return local_base.rstrip("/") + "/vhstream?u=" + urllib.parse.quote(absu, safe="")


def _vh_rewrite(text: str, base_url: str, local_base: str) -> str:
    out = []
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            out.append(line)
        elif stripped.startswith("#"):
            out.append(re.sub(r'URI="([^"]+)"', lambda m: 'URI="' + _vh_wrap(m.group(1), base_url, local_base) + '"', line))
        else:
            out.append(_vh_wrap(stripped, base_url, local_base))
    return "\n".join(out) + "\n"


def videohub_stream(raw: str, range_header: str | None, head_only: bool, local_base: str):
    parsed = urllib.parse.urlparse(raw)
    if parsed.scheme != "https" or not _vh_host_allowed(parsed.hostname or ""):
        return 400, {"content-type": "text/plain; charset=utf-8"}, b"host not allowed"
    headers = {"User-Agent": UA, "Accept": "*/*", "Accept-Encoding": "identity", "Referer": VH_REFERER}
    if range_header:
        headers["Range"] = range_header
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(raw, headers=headers, method="HEAD" if head_only else "GET")
    try:
        resp = opener.open(req, timeout=12)
    except urllib.error.HTTPError as e:
        code = e.code
        if head_only and code in (405, 501):
            return videohub_stream(raw, range_header, False, local_base)
        return code, {"content-type": "text/plain; charset=utf-8"}, f"upstream {code}".encode()
    except Exception as e:  # noqa: BLE001
        return 502, {"content-type": "text/plain; charset=utf-8"}, str(e)[:160].encode()
    try:
        ctype = resp.headers.get("Content-Type", "") or "application/octet-stream"
        is_playlist = parsed.path.lower().endswith((".m3u8", ".m3u")) or "mpegurl" in ctype.lower() or "/video.m3u8" in resp.geturl().lower()
        if head_only:
            with resp:
                length = resp.headers.get("Content-Length")
            out = {"content-type": ctype}
            if length:
                out["content-length"] = length
            return 200, out, b""
        if is_playlist:
            with resp:
                body = resp.read()
            text = body.decode("utf-8", "replace")
            if "#EXTM3U" in text[:32]:
                return 200, {"content-type": "application/vnd.apple.mpegurl"}, _vh_rewrite(text, resp.geturl(), local_base).encode("utf-8")
            return resp.status, {"content-type": ctype}, body
        out = {"content-type": ctype}
        for name in ("content-range", "accept-ranges", "content-length"):
            if resp.headers.get(name):
                out[name] = resp.headers[name]
        return getattr(resp, "status", 200), out, resp
    except Exception as e:  # noqa: BLE001
        try:
            resp.close()
        except Exception:  # noqa: BLE001
            pass
        return 502, {"content-type": "text/plain; charset=utf-8"}, str(e)[:160].encode()


class Handler(BaseHTTPRequestHandler):
    server_version = "kadr-ua-resolver/1.0"

    def do_HEAD(self) -> None:  # noqa: N802
        """HEAD нужен движку KADR: перед GET он проверяет размер и тип потока.

        Без этого метода BaseHTTPRequestHandler отвечает 501, и прокси KADR
        считает сегмент недоступным (502 upstream_status) — видео не играет.
        """
        self.do_GET()

    def _send(self, payload: dict, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)
        one = lambda k: (qs.get(k) or [""])[0]  # noqa: E731

        if parsed.path == "/health":
            self._send({"ok": True, "providers": sorted(PLAYERS), "search": sorted(SEARCH)})
        elif parsed.path == "/resolve":
            provider, item_id, page, any_mode = one("provider"), one("id"), one("page"), one("any")
            if page:
                self._send(resolve_any(page) if any_mode else resolve_page(page))
            elif not provider or not item_id:
                self._send({"ok": False, "error": "bad_request", "reason": "provider and id required"}, 400)
            elif not item_id.isdigit():
                self._send({"ok": False, "error": "bad_request", "reason": "id must be numeric"}, 400)
            else:
                self._send(resolve(provider, item_id))
        elif parsed.path == "/search":
            provider, query = one("provider"), one("q")
            if not query:
                self._send({"ok": False, "error": "bad_request", "reason": "q required"}, 400)
            elif provider == "all" or not provider:
                self._send(search_all(query))
            elif provider == "dailymotion":
                self._send(dm_search(query))
            elif provider not in SEARCH:
                self._send({"ok": False, "error": "unknown_provider", "reason": provider}, 400)
            else:
                self._send(search(provider, query))
        elif parsed.path == "/dm":
            video_id = one("id")
            if not video_id:
                self._send({"ok": False, "error": "bad_request", "reason": "id required"}, 400)
            else:
                self._send(dm_resolve(video_id))
        elif parsed.path == "/rt-search":
            query = one("q")
            if not query:
                self._send({"ok": True, "count": 0, "items": []})
            else:
                self._send(rt_search(query))
        elif parsed.path == "/kb-search":
            query = one("q")
            if not query:
                self._send({"ok": True, "count": 0, "items": []})
            else:
                self._send(kinobase_search(query))
        elif parsed.path == "/kb":
            page = one("page")
            if not page:
                self._send({"ok": False, "error": "bad_request", "reason": "page required"}, 400)
            else:
                self._send(kinobase_resolve(page))
        elif parsed.path == "/kb-episodes":
            page = one("page")
            if not page:
                self._send({"ok": False, "error": "bad_request", "reason": "page required"}, 400)
            else:
                self._send(kinobase_episodes(page))
        elif parsed.path == KINOBASE_STREAM_PATH:
            raw = one("u")
            if not raw:
                self._send({"ok": False, "error": "bad_request", "reason": "u required"}, 400)
            else:
                head = self.command == "HEAD"
                status, headers, body = ks_stream(raw, self.headers.get("Range"), head)
                self.send_response(status)
                for name, value in headers.items():
                    if name != "content-length":
                        self.send_header(name, value)
                self.send_header("Access-Control-Allow-Origin", "*")
                if head:
                    self.send_header("Content-Length", headers.get("content-length", "0"))
                    self.end_headers()
                elif isinstance(body, (bytes, bytearray)):
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    if headers.get("content-length"):
                        self.send_header("Content-Length", headers["content-length"])
                    self.end_headers()
                    try:
                        while True:
                            chunk = body.read(65536)
                            if not chunk:
                                break
                            self.wfile.write(chunk)
                    except OSError:
                        pass
                    finally:
                        body.close()
        elif parsed.path == "/lf-search":
            query = one("q")
            if not query:
                self._send({"ok": True, "count": 0, "items": []})
            else:
                self._send(lf_search(query))
        elif parsed.path == "/lf":
            page = one("page")
            if not page:
                self._send({"ok": False, "error": "bad_request", "reason": "page required"}, 400)
            else:
                self._send(lf_resolve(page))
        elif parsed.path == "/lf-episodes":
            page = one("page")
            if not page:
                self._send({"ok": False, "error": "bad_request", "reason": "page required"}, 400)
            else:
                self._send(lf_episodes(page))
        elif parsed.path == "/lfstream":
            raw = one("u")
            if not raw:
                self._send({"ok": False, "error": "bad_request", "reason": "u required"}, 400)
            else:
                status, headers, body = lf_stream(raw, self.headers.get("Range"))
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.send_header("Access-Control-Allow-Origin", "*")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
        elif parsed.path == DMSTREAM_PATH:
            raw = one("u")
            if not raw:
                self._send({"ok": False, "error": "bad_request", "reason": "u required"}, 400)
            else:
                status, headers, body = dm_stream(raw, self.headers.get("Range"))
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(body)
        elif parsed.path == "/rt":
            video_id = one("id")
            if not video_id:
                self._send({"ok": False, "error": "bad_request", "reason": "id required"}, 400)
            else:
                self._send(rt_resolve(video_id))
        elif parsed.path == ASHDI_STREAM_PATH:
            raw = one("u")
            if not raw:
                self._send({"ok": False, "error": "bad_request", "reason": "u required"}, 400)
            else:
                status, headers, body = at_stream(raw, self.headers.get("Range"))
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(body)
        elif parsed.path == RTUBE_STREAM_PATH:
            raw = one("u")
            if not raw:
                self._send({"ok": False, "error": "bad_request", "reason": "u required"}, 400)
            else:
                status, headers, body = rt_stream(raw, self.headers.get("Range"))
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(body)
        elif parsed.path == VIDLINK_STREAM_PATH:
            raw, hjson = one("u"), one("h")
            if not raw:
                self._send({"ok": False, "error": "bad_request", "reason": "u required"}, 400)
            else:
                status, headers, body = vl_stream(raw, hjson, self.headers.get("Range"))
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(body)
        elif parsed.path == "/vidlink":
            ident, kind, season, episode = one("id"), one("kind") or "movie", one("s") or "1", one("e") or "1"
            if not ident:
                self._send({"ok": False, "error": "bad_request", "reason": "id required"}, 400)
            else:
                self._send(vl_resolve(ident, kind, int(season), int(episode)))
        elif parsed.path == "/vidlink-search":
            # Ряд манифеста ждёт массив: id приходит строкой запроса, поэтому
            # превращаем один идентификатор в список из одного элемента.
            # Кандидат отдаётся ТОЛЬКО когда запрос похож на идентификатор:
            # иначе движок честно идёт за ним и запускает headless-браузер
            # на произвольный текст (25 с в пустоту).
            ident, kind, season, episode = one("q"), one("kind") or "movie", one("s") or "1", one("e") or "1"
            ident = ident.strip()
            looks_like_id = bool(
                re.fullmatch(r"tt\d{5,10}", ident, re.I)
                or re.fullmatch(r"\d{2,10}", ident)
            )
            if not ident or not looks_like_id:
                self._send({"ok": True, "count": 0, "items": []})
            else:
                label = f"{ident} ({kind}"
                label += f" s{season}e{episode})" if kind == "tv" else ")"
                self._send(
                    {
                        "ok": True,
                        "count": 1,
                        "items": [{"id": ident, "title": label, "page": ident, "kind": kind}],
                    }
                )
        elif parsed.path == "/collaps-search":
            query = one("q")
            if not query:
                self._send({"ok": True, "count": 0, "items": []})
            else:
                self._send(collaps_search(query))
        elif parsed.path == "/collaps":
            page = one("page")
            if not page:
                self._send({"ok": False, "error": "bad_request", "reason": "page required"}, 400)
            else:
                local = "http://127.0.0.1:%d" % self.server.server_address[1]
                self._send(collaps_resolve(page, local_base=local))
        elif parsed.path == "/cstream":
            raw = one("u")
            if not raw:
                self._send({"ok": False, "error": "bad_request", "reason": "u required"}, 400)
            else:
                head = self.command == "HEAD"
                local = "http://127.0.0.1:%d" % self.server.server_address[1]
                status, headers, body = collaps_stream(raw, self.headers.get("Range"), head, local)
                self.send_response(status)
                for name, value in headers.items():
                    if name.lower() != "content-length":
                        self.send_header(name, value)
                self.send_header("Access-Control-Allow-Origin", "*")
                if head:
                    self.send_header("Content-Length", headers.get("content-length", "0"))
                    self.end_headers()
                elif isinstance(body, (bytes, bytearray)):
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    if headers.get("content-length"):
                        self.send_header("Content-Length", headers["content-length"])
                    self.end_headers()
                    try:
                        while True:
                            chunk = body.read(65536)
                            if not chunk:
                                break
                            self.wfile.write(chunk)
                    except OSError:
                        pass
                    finally:
                        body.close()
        elif parsed.path == "/vh-search":
            query = one("q")
            if not query:
                self._send({"ok": True, "provider": "videohub", "count": 0, "items": []})
            else:
                self._send(videohub_search(query))
        elif parsed.path == "/vh":
            page = one("page")
            if not page:
                self._send({"ok": False, "error": "bad_request", "reason": "page required"}, 400)
            else:
                local = "http://127.0.0.1:%d" % self.server.server_address[1]
                self._send(videohub_resolve(page, local_base=local))
        elif parsed.path == "/vhstream":
            raw = one("u")
            if not raw:
                self._send({"ok": False, "error": "bad_request", "reason": "u required"}, 400)
            else:
                head = self.command == "HEAD"
                local = "http://127.0.0.1:%d" % self.server.server_address[1]
                status, headers, body = videohub_stream(raw, self.headers.get("Range"), head, local)
                self.send_response(status)
                for name, value in headers.items():
                    if name.lower() != "content-length":
                        self.send_header(name, value)
                self.send_header("Access-Control-Allow-Origin", "*")
                if head:
                    self.send_header("Content-Length", headers.get("content-length", "0"))
                    self.end_headers()
                elif isinstance(body, (bytes, bytearray)):
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    if headers.get("content-length"):
                        self.send_header("Content-Length", headers["content-length"])
                    self.end_headers()
                    try:
                        while True:
                            chunk = body.read(65536)
                            if not chunk:
                                break
                            self.wfile.write(chunk)
                    except OSError:
                        pass
                    finally:
                        body.close()
        else:
            self._send({"ok": False, "error": "not_found", "path": parsed.path}, 404)

    def log_message(self, fmt: str, *args) -> None:  # noqa: A003
        print("[ua-resolver] " + fmt % args)


class _Server(ThreadingHTTPServer):
    # KADR резолвит до 8 кандидатов разом; дефолтная очередь listen=5
    # теряла лишние SYN, и клиент висел до таймаута (KADR — 12с → timeout).
    request_queue_size = 64


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8790)
    # 0.0.0.0: KADR принимает plain http только к LAN-адресам или loopback
    # в dev-режиме, поэтому сервис слушает и LAN тоже.
    ap.add_argument("--host", default="0.0.0.0")
    args = ap.parse_args()
    srv = _Server((args.host, args.port), Handler)
    print(f"ua-resolver on http://{args.host}:{args.port}")
    print(f"  providers: {sorted(PLAYERS)}")
    print(f"  search:    {sorted(SEARCH)}")

    # Прогрев LordFilm-браузера: его запуск занимает ~1.4с, и первый
    # пользовательский поиск платил это из своего бюджета. Греем в фоне,
    # чтобы к первому запросу браузер уже был готов.
    def _warm() -> None:
        try:
            _lf_headless(lambda page: page.goto(LF_ORIGIN, timeout=20000))
            print("  lordfilm browser: warmed")
        except Exception as e:  # noqa: BLE001
            print(f"  lordfilm browser: warmup failed {str(e)[:80]}")

    threading.Thread(target=_warm, daemon=True).start()
    srv.serve_forever()


if __name__ == "__main__":
    main()
