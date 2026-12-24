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
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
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


def search_all(query: str, providers: list[str] | None = None) -> dict:
    """Поиск сразу по всем зеркалам, объединённый список.

    Нужен потому, что движок KADR обрывает параллельный fan-out на первом
    провайдере, вернувшем кандидатов (hub.rs: «first valid candidate →
    abort_all»). Один агрегирующий плагин эту гонку обходит.
    """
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

    return {
        "ok": True,
        "query": query,
        "count": len(merged),
        "items": interleaved[:MAX_ITEMS],
        "errors": errors,
    }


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


def kinobase_search(query: str) -> dict:
    """Поиск по Kinobase: DLE-подобный /search?query= отдаёт ссылки /film/…"""
    url = KINOBASE_ORIGIN + "/search?query=" + urllib.parse.quote(query)
    try:
        html = fetch(url, referer=KINOBASE_ORIGIN + "/")
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160]}
    links = list(
        dict.fromkeys(
            re.findall(r'href="(/(?:film|serial|cartoon|multfilm)/\d+-[^"#]+)"', html)
        )
    )
    items = []
    for href in links[:MAX_ITEMS]:
        title = href.rsplit("/", 1)[-1].replace("-", " ")
        title = re.sub(r"^\d+-", "", title).strip().capitalize()
        items.append(
            {
                "title": title,
                "page": KINOBASE_ORIGIN + href,
                "catalog": "kinobase",
                "player": "kinobase",
            }
        )
    return {"ok": True, "provider": "kinobase", "query": query, "count": len(items), "items": items}


def kinobase_resolve(page_url: str) -> dict:
    """Страница фильма → балансировщик → API → мастер-плейлист.

    Проверено вживую: 5 запросов, ни шага на браузер.
    """
    if not page_url.startswith(KINOBASE_ORIGIN + "/"):
        return {"ok": False, "error": "bad_request", "reason": "kinobase page only"}
    try:
        html = fetch(page_url, referer=KINOBASE_ORIGIN + "/")
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160]}

    balancers = re.findall(r'data-balancer-src="([^"]+)"', html)
    if not balancers:
        return {"ok": False, "error": "no_balancer"}
    balancer = balancers[0].replace("&amp;", "&")

    try:
        player = fetch(balancer, referer=KINOBASE_ORIGIN + "/")
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160]}

    token = re.search(r'DLE-API-TOKEN":"([^"]+)"', player)
    api = re.search(r"window\.ENV_BASE_URL\s*=\s*['\"]([^'\"]+)['\"]", player)
    movie = re.search(r"movie_id=(\d+)", player)
    if not (token and api and movie):
        return {"ok": False, "error": "no_token"}

    router_origin = "{uri.scheme}://{uri.netloc}".format(uri=urllib.parse.urlparse(balancer))
    try:
        raw = fetch(
            f"{api.group(1)}/catalog-api/episodes?content-id={movie.group(1)}",
            referer=router_origin + "/",
            headers={"DLE-API-TOKEN": token.group(1)},
        )
        episodes = json.loads(raw)
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": "upstream", "reason": str(e)[:160]}

    for episode in episodes:
        for variant in episode.get("episodeVariants") or []:
            filepath = variant.get("filepath")
            if not filepath:
                continue
            # Прокси не нужен для мастера, но нужен для сегментов: они требуют
            # Referer и живут на одноразовом хосте.
            proxied = LOCAL_BASE + KINOBASE_STREAM_PATH + "?u=" + urllib.parse.quote(filepath, safe="")
            return {
                "ok": True,
                "url": proxied,
                "upstream": filepath,
                "subtitles": [],
                "referer": router_origin + "/",
                "duration": variant.get("duration"),
                "voice": variant.get("title"),
            }
    return {"ok": False, "error": "no_episode"}


def ks_stream(raw: str, range_header: str | None) -> tuple[int, dict, bytes]:
    """Прокси потока Kinobase: сохраняет префикс content-router и ставит Referer."""
    parsed = urllib.parse.urlparse(raw)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or not host.endswith("tazaromikaz.link"):
        return 400, {"content-type": "text/plain; charset=utf-8"}, b"host not allowed"
    headers = {"User-Agent": UA, "Referer": "https://tazaromikaz.link/", "Accept": "*/*"}
    if range_header:
        headers["Range"] = range_header
    req = urllib.request.Request(raw, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            ctype = resp.headers.get("Content-Type", "application/octet-stream")
            body = resp.read()
            if b"#EXTM3U" in body[:16]:
                text = body.decode("utf-8", "replace")
                return 200, {"content-type": "application/vnd.apple.mpegurl"}, _rewrite_kinobase(
                    text, raw
                ).encode()
            out = {"content-type": ctype}
            if resp.headers.get("Content-Range"):
                out["content-range"] = resp.headers["Content-Range"]
            return resp.status, out, body
    except urllib.error.HTTPError as e:
        return e.code, {"content-type": "text/plain; charset=utf-8"}, f"upstream {e.code}".encode()
    except Exception as e:  # noqa: BLE001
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
        elif parsed.path == KINOBASE_STREAM_PATH:
            raw = one("u")
            if not raw:
                self._send({"ok": False, "error": "bad_request", "reason": "u required"}, 400)
            else:
                status, headers, body = ks_stream(raw, self.headers.get("Range"))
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
        else:
            self._send({"ok": False, "error": "not_found", "path": parsed.path}, 404)

    def log_message(self, fmt: str, *args) -> None:  # noqa: A003
        print("[ua-resolver] " + fmt % args)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8790)
    # 0.0.0.0: KADR принимает plain http только к LAN-адресам или loopback
    # в dev-режиме, поэтому сервис слушает и LAN тоже.
    ap.add_argument("--host", default="0.0.0.0")
    args = ap.parse_args()
    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"ua-resolver on http://{args.host}:{args.port}")
    print(f"  providers: {sorted(PLAYERS)}")
    print(f"  search:    {sorted(SEARCH)}")
    srv.serve_forever()


if __name__ == "__main__":
    main()
