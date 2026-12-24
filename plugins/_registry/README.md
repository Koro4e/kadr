# KADR registry — примеры реестра, подписи, отзывы и политика провенанса (task-55)

Спецификация — `docs/adr/0002-plugin-provenance-trust.md`. Процедура ревью —
`docs/research/sources-review.md`. Схемы — `schemas/plugins/*.json`. Код ядра не изменён.

## Состав

| Файл | Что это |
|---|---|
| `index.example.json` | Подписанный Ed25519 пример официального (verified) индекса: три записи — ARCHIVE `public_domain`, YouTube `official_embed`, TMDB `availability_only`; pinned-версии, старые/prerelease версии, `revocations.url/sha256`. |
| `revocation.example.json` | Подписанный список отзывов (5 записей, все действия: `block_new`, `quarantine`, `disable_and_remove`, `warn`, `scope: key`). |
| `keys/keyring.json` | Пример keyring: два **тестовых** (`status: test-example`) ключа — `kadr-registry-2026` (роль index) и `kadr-registry-revocation-2026` (роль revocation) — только публичные половины. Приватные ключи примеров в репозиторий не попали. |
| `fixtures/positive-*.kadr.plugin.json` | 4 валидных манифеста v3: ARCHIVE public_domain, YouTube official_embed, Jellyfin own_server, TMDB availability_only. |
| `fixtures/negative-*.kadr.plugin.json` | 6 отклоняемых: Tubi-обёртка, Pluto TV-скрейпер, неизвестный CDN под видом PD, DRM/Widevine, P2P/torrent, availability-плагин с resolve/stream. |
| `fixtures/expectations.json` | Ожидания для валидатора (valid / invalid + маркеры причины). |
| `tools/policy_check.py` | Офлайн-валидатор: JSON Schema 2020-12 + семантика `source_kind` + фикстуры + Ed25519 примеров + tamper-матрица. |
| `tools/verify_index.py` | Эталонная проверка подписи индекса/отзывов (keyring, роль, срок, sequence/pin) и применение отзывов к installed-состоянию. |
| `tools/sign_index.py` | Подпись канонического документа (ключ в env `KADR_SIGNING_KEY_B64` или `--key-file`; не коммитить!). |
| `tools/kadr_signing.py` | Канонизация (RFC 8785-подобная) + доменные теги + Ed25519 обёртка (`cryptography`). |

## Команды

```powershell
# 1) Политика + схемы + фикстуры + подписи (офлайн)
python plugins/_registry/tools/policy_check.py
# 2) Подпись и срок (примеры — с --allow-test-keys, т.к. ключи тестовые)
python plugins/_registry/tools/verify_index.py --index plugins/_registry/index.example.json `
    --revocation plugins/_registry/revocation.example.json --now 2026-12-22T16:00:00Z --allow-test-keys
# 3) Проверка произвольного манифеста v3 / индекса
python plugins/_registry/tools/policy_check.py --manifest plugins/org.kadr.watch-availability/kadr.plugin.json
python plugins/_registry/tools/policy_check.py --registry plugins/_registry/index.example.json
# 4) Подписать свой индекс (приватный ключ — только из секрета)
$env:KADR_SIGNING_KEY_B64 = "<base64 raw 32-byte Ed25519 seed>"
python plugins/_registry/tools/sign_index.py --kind index --input unsigned-index.json --output signed.json --key-id kadr-registry-2026
# 5) Отказы уже установленным плагинам (пример semantics из ADR §6)
python plugins/_registry/tools/verify_index.py --index plugins/_registry/index.example.json `
    --revocation plugins/_registry/revocation.example.json --now 2026-12-22T16:00:00Z --allow-test-keys --json
```

Требуется Python 3.10+ и пакеты `cryptography` (>= 41) и `jsonschema` (>= 4.18, Draft 2020-12).
`minisign` в окружении отсутствует; формат подписи — Ed25519 с доменным тегом, детерминированной
канонизацией JSON и `key_id` внутри подписанного тела; **wire-совместимости с `minisign -V` нет**
(подробности — `kadr_signing.py` docstring и ADR 0002 §5).

## Формат подписи (кратко)

`payload = domain + canonical_json(doc without top-level "signature")`, где
`domain` = `KADR-REGISTRY-INDEX-V1\n` для индекса и `KADR-REVOCATION-V1\n` для отзывов;
`canonical_json` = UTF-8, без пробелов, ключи отсортированы, без escaping не-ASCII, только целые числа.
`signature = {"algo":"ed25519","key_id":"<id>","value":"<standard base64 of 64-byte Ed25519 sig>"}`.

## Что осталось ядру

См. ADR 0002 §8: парсер манифеста v3, встроенный keyring, `ed25519-dalek` verify_strict,
канонизация signed JSON, сверка `sha256`/`manifest_sha256`, состояние `pinned/autoUpdate/previousVersion`,
применение revocation и откат; API `/api/registry*`, `/api/plugins/{id}/update|rollback|configure`;
бейджи доверия и баннер приостановки в UI.
