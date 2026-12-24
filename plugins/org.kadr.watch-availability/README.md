# org.kadr.watch-availability.tmdb — «Где официально смотреть» (TMDB / JustWatch)

Декларативный плагин KADR вида **`availability`** (контракт `kadr.availability.v1`):
показывает, где тайтл официально доступен в регионе пользователя, и ведёт обычной внешней
ссылкой на страницу TMDB watch. **Никаких медиапотоков, iframe и HTML-скрейпинга.**

- `kadr.plugin.json` — манифест v3 (`schema_version: 3`, `apiVersion: 1.0`, `version: 0.1.0`),
  `source_kind: availability_only`, `kinds: ["availability"]`, `capabilities: ["availability.query"]`,
  рантайм `declarative`, хосты `api.themoviedb.org` и `image.tmdb.org` (только для логотипов).
- Контракт и обоснование — `docs/adr/0003-watch-availability-contract.md`.
  Схемы — `schemas/plugins/availability-query.schema.json` (запрос) и
  `schemas/plugins/availability-response.schema.json` (ответ).

## Что показывает

| Поле | Значение |
|---|---|
| `tmdb_id`, `media_type` (`movie`\|`series`) | идентификатор TMDB; для несопоставленного тайтла `tmdb_id: null`, `status: not_matched` |
| `region` | ISO 3166-1 alpha-2 **из настроек пользователя**; плагин не определяет гео и не обходит гео-ограничения |
| `provider_name` | название провайдера ровно как в TMDB (TvIgle, Netflix, HBO Max, More TV, Amazon Video, …) |
| `offer_type` | `flatrate` (подписка), `free` (бесплатно), `ads` (с рекламой), `rent` (аренда), `buy` (покупка) |
| `link` | только `https://www.themoviedb.org/{movie|tv}/{tmdb_id}[-slug]/watch?locale={REGION}` — страница TMDB watch для этого региона |
| `attribution` | `JustWatch / TMDB` в каждом оффере; глобально `label: «Данные о доступности: JustWatch / TMDB»`, официальная оговорка TMDB, `terms_url` |
| `fetched_at` | UTC-время получения данных; в UI показывать строку атрибуции вместе с регионом и датой |

`status`: `offers` · `no_offers` (TMDB ответил, но для региона ничего нет — честное пустое
состояние) · `not_matched` (тайтл не сопоставлен с TMDB) · `provider_unavailable`
(`reason`: `missing_credential`/`invalid_credential`/`provider_error`/`rate_limited`/`demo_mode`).

Данные берутся из TMDB Watch Providers API (данные партнёрства TMDB с JustWatch; обязательна
атрибуция JustWatch — `docs/research/sources-2026.md` §4–§5). Публичного API у Tubi, Pluto TV,
Plex Free, Samsung TV Plus, Rakuten TV Free, ViX, Кинопоиска, Okko, START нет — они **не**
подключаются как потоки; в этом контракте от них нет ни ссылок-догадок, ни stream-URL.
Кинопоиск/Okko/START могут появляться только как обычные провайдеры, если их отдаёт сам TMDB
для выбранного региона, и всегда со ссылкой на страницу TMDB.

## Живые данные (снято 2026-12-22T16:06:28Z)

Прод `:8788` в момент снятия не работал (connection refused). Использован локальный dev-инстанс
KADR `:8793` (`GET /api/health` → `ok:true, demo:false, metadata:{available:true, provider:"tmdb"}`),
read-only `GET /api/titles/{local_id}/watch-providers?region=XX`; ключа TMDB в env сессии нет,
наружу ходил сам KADR. Сырые ответы — `fixtures/live/*.json`.

| Тайтл | TMDB | Тип | Регион | status | Провайдеры |
|---|---|---|---|---|---|
| Во все тяжкие (`local-title:6733d5f6c52cf890`) | 1396 | series | RU | offers | ads: TvIgle |
| Во все тяжкие | 1396 | series | DE / FR / GB / US | offers | Netflix (подписка/реклама) + покупка (Apple TV Store, Amazon Video, …); US: 6 офферов |
| Матрица (`local-title:f039b141029325bb`) | 603 | movie | RU | offers | ads: More TV |
| Матрица | 603 | movie | DE / FR | offers | HBO Max (flatrate) + rent (11 / 13 офферов) |
| Начало (`local-title:a329604f324925cf`) | 27205 | movie | RU | **no_offers** | — (TMDB: `available:true, total:0`) |
| Начало | 27205 | movie | DE | offers | flatrate: Amazon Prime Video, HBO Max, …; rent: 9 провайдеров (15 всего) |
| Побег из Шоушенка (`local-title:4714415dcd1b5a84`) | 278 | movie | RU / DE | **not_matched** | — (в каталоге KADR нет `external_ids.tmdb`; TMDB-ответ KADR: `available:false, reason:not_matched`) |

Полные таблицы — в ADR 0003 §6. «Во все тяжкие» и «Матрица» в RU: только `ads`, Кинопоиска/Okko/START
в ответах TMDB для RU нет — UI не должен их придумывать.

## Проверка

```powershell
python plugins/org.kadr.watch-availability/tools/availability_check.py
# manifest PASS · requests 12/12 · snapshots 11/11 (10 live + synthetic unavailable) · live consistency 10/10 · invalid 14/14 REJECTED · RESULT: OK
python plugins/_registry/tools/policy_check.py --manifest plugins/org.kadr.watch-availability/kadr.plugin.json
```

Валидатор есть **reference-реализация**; обязанность enforcement — на хосте (схема + политика до UI),
UI не передаёт `link` в плеер и открывает только браузер (`target=_blank rel=noopener`).
Файлы `fixtures/invalid/bad-*.json` — негативные кейсы (m3u8, mpd, HTML-страница кинотеатра,
YouTube-iframe, `media_url`, `stream`, `offer_type: stream`, строчный регион, без атрибуции,
прямая ссылка Okko, `no_offers` со ссылкой, чужой `locale`, HTML в имени провайдера, `embed_url`).
