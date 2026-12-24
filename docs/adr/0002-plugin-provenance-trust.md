# ADR 0002. Правовая прослеживаемость плагинов, подпись реестра и безопасные обновления

- Статус: **предложено** (спецификация + схемы + эталонные инструменты; код ядра не изменён)
- Дата: 2026-12-22
- Задача: task-55 · связана с task-56 (ADR 0003) и task-57
- Нормативная база: `docs/plugins-architecture.md` §4, §6, §7, §8, §9, §16; `docs/research/sources-2026.md` §6–§8
- Артефакты: `schemas/plugins/plugin-manifest.v3.schema.json`, `registry-index.schema.json`, `revocation.schema.json`, `source-kind-policy.json`; `plugins/_registry/{index,revocation}.example.json`, `keys/keyring.json`, `fixtures/*`, `tools/{verify_index.py, policy_check.py, sign_index.py, kadr_signing.py}`; процедура — `docs/research/sources-review.md`.

> Нумерация ADR: `0001-non-ui-architecture.md` уже существовал (не-UI архитектура). Следующий свободный номер на момент создания — **0002**; контракт доступности получил номер **0003** (`0003-watch-availability-contract.md`). Номера не переиспользуются.

## 1. Контекст

Плагины KADR — недоверенные данные из интернета (`plugins-architecture.md` §6). Архитектура уже
требует: подпись `index.json`, проверку sha256 пакета, allowlist хостов, карантин, pinned-версии и
rollback. Чего не хватало до сих пор:

1. **Правового паспорта плагина.** Пользователь и ревьюер не могли отличить «официальный канал
   правообладателя / общественное достояние / собственный сервер» от «обёртки пиратского CDN,
   Tubi-скрейпера или DRM-моста».
2. **Формального разделения доверия.** «Скачан из реестра» ≠ «проверено KADR»: локальный плагин,
   community-репозиторий и официальный индекс смешивались бы в одном списке.
3. **Формата подписи.** «Ed25519/minisign-совместимо» надо зафиксировать байт-в-байт, иначе
   Rust-хост и подписывающий скрипт разойдутся.
4. **Безопасных обновлений.** По умолчанию версия должна быть закреплена; автообновление —
   осознанный opt-in; расширение прав/хостов/kind — повторное подтверждение; отзыв и откат —
   детерминированная процедура.
5. **Процедуры ревью источника.** Кто, когда, на каком основании и как часто пересматривает запись.

## 2. Решение (сводно)

1. Манифест v3 (`schema_version: 3`) добавляет к v2 обязательные поля правовой прослеживаемости:
   `source_kind`, `rights_basis`, `terms_url`, `region_allowlist[]`, `reviewed_at`, `reviewed_by`,
   `takedown_url` (+ опциональные `evidence_urls[]`, `comments`). Манифест v1/v2 остаётся
   читаемым хостом, но **не может попасть в verified-индекс** и маркируется как непроверенный.
2. Два уровня доверия, больше не бывает:
   - **`verified`** — запись есть в подписанном ключом KADR индексе; подпись проверена, срок
     действия и отзывы действительны, sha256 архива и `kadr.plugin.json` совпали, провенанс
     манифеста равен провенансу индекса. UI: «Проверено KADR» + подписант (`key_id`/показываемое имя).
   - **`community`** — всё остальное, что установлено из папки/URL/стороннего реестра. UI: жёлтый
     бейдж «Сообщество — не проверено KADR» + предупреждение, разрешения показаны.
     `community` **никогда не повышается до `verified` автоматически** и не понижается до «удалить»
     без отзыва.
3. `source_kind` ∈ `public_domain | official_embed | official_api | own_server | availability_only`
   определяет допустимые `kinds`, `capabilities`, хосты и рантайм (таблица §4).
4. Подпись индекса/отзывов — **Ed25519**, доменное разделение (`KADR-REGISTRY-INDEX-V1\n` и т.д.),
   канонический JSON (RFC 8785-подобный), `key_id` в подписанном теле. `keyring.json` с ролями и
   статусами ключей вшивается в билд. Проверка — fail-closed.
5. Обновления: **pinned версия по умолчанию**; автообновление — только явный opt-in; обновление
   допустимо лишь на `pinned_version` из свежего проверенного индекса; любое расширение разрешений
   или смена `kind`/`source_kind` требует повторного подтверждения; rollback — предыдущая версия
   сохраняется; при инциденте — отзыв.
6. Отзывы — отдельный подписанный документ (`revocation.json`) с монотонным `sequence` и
   действиями `block_new | quarantine | disable_and_remove | warn`; при компрометации ключа все
   записи под ним теряют `verified` немедленно.
7. Порядок назначения `verified` — только PR + ревью по чек-листу (`docs/research/sources-review.md`)
   + запись в подписанный индекс; автор плагина статус сам себе назначить не может.

## 3. Поля правовой прослеживаемости

Одни и те же поля и семантика в манифесте v3 (корень документа) и в `plugins[].provenance`
индекса; хост обязан сверить их равенство после проверки digest'ов.

| Поле | Тип | Обяз. | Семантика и правила |
|---|---|---|---|
| `source_kind` | enum, 5 значений | да | Класс правового основания (см. §4). Не «технология», а ответ на вопрос «на каком праве KADR это показывает». |
| `rights_basis` | string 12–2000 | да | Чем подтверждено право: PD/CC + коллекция/лицензия, официальный API/эмбед + его ToS, собственный сервер пользователя. Голословное «всё в открытом доступе» → отказ ревью. Для IA — см. ADR 0002 и `sources-2026.md` §3. |
| `terms_url` | https URL | да | Публичные условия/лицензия/правила API, которые ревьюер реально прочитал (не просто homepage). |
| `region_allowlist` | array of `^[A-Z]{2}$` | да | Регионы, для которых правовое основание проверено. Пустой массив разрешён **только** для `availability_only` (регион задаёт пользователь; справочник формирует TMDB). Для остальных классов ≥ 1 регион. |
| `reviewed_at` | RFC 3339 UTC, `Z` | да | Момент последнего ревью. Используется для расписания re-review (§9). |
| `reviewed_by` | string 3–200 | да | Идентификатор ревьюера/команды и тикет. Для community-плагина в локальном манифесте — кто заявил (не является проверкой KADR). |
| `takedown_url` | https URL | да | Канал жалоб/удаления: для verified-записей — `https://kadr.local/registry/takedown` (единый); для локальных — страница правообладателя/хостинга. |
| `evidence_urls[]` | https URL, ≤32 | нет | Ссылки на первоисточники: ToS, FAQ о правах, документацию эмбеда. |
| `comments` | string ≤4000 | нет | Заметки ревьюера: ограничения, коллекции, почему отклонено. |

Для `official_api` в записи индекса дополнительно обязательно `provenance.verified_hosts[]` —
хосты, лично проверенные ревьюером; хосты манифеста должны быть их подмножеством.

**Глоссарий `source_kind` и допустимые комбинации** (машиночитаемо — `schemas/plugins/source-kind-policy.json`,
исполняется `policy_check.py`):

| source_kind | kinds | capabilities | Хосты | Рантайм | Пример |
|---|---|---|---|---|---|
| `public_domain` | `source-provider`, `metadata` | catalog/search/resolve/stream, meta.* | allowlist класса: `archive.org`, `*.archive.org` | declarative/wasm/sidecar | Internet Archive PD/CC |
| `official_embed` | только `embed` | `catalog`, `search`, `embed.official` | allowlist: `www.youtube.com`, `www.youtube-nocookie.com`, `youtube.com`, `www.googleapis.com`, `i.ytimg.com` | только declarative | официальные YouTube-каналы студий |
| `official_api` | `source-provider`, `metadata` | catalog/search/resolve/stream, meta.* | `verified_hosts` из подписанной записи; wildcard-хосты в манифесте запрещены | declarative/wasm/sidecar | индивидуально проверенный официальный API с открытым потоком |
| `own_server` | `source-provider`, `metadata` | catalog/search/resolve/stream, meta.* | `hosts: []` в манифесте: адрес задаёт пользователь (настройки/`configSchema.base_url`); `local_network` — явный флаг | declarative/wasm/sidecar | Jellyfin/Plex пользователя |
| `availability_only` | только `availability` | только `availability.query` | `api.themoviedb.org`, `image.tmdb.org` (≤2) | только declarative | TMDB Watch Providers / JustWatch |

**Запреты (жёсткие ошибки парсинга/политики):**
- capability/kind `drm`, `torrent`, `p2p`, `exec`, `eval`, `filesystem`, `script`, `scrape`, `extractor`
  отсутствуют в строгом enum и в `additionalProperties: false` → схема их не пропускает;
- в структурных полях (permissions, entry, configSchema, availability, evidence, конфиг) запрещены
  токены `magnet:`, `.torrent`, `widevine`, `playready`, `fairplay`, `clearkey`, `licenseUrl`,
  `ContentProtection`, `googlevideo`, `torrserver`, `lampac` и т. п. (список — `policy_check.py`);
  свободный текст `rights_basis`/`comments` может упоминать запрет описательно;
- для `availability_only` и `official_embed` — никаких `resolve`/`stream`, никаких `.m3u8`/`.mpd`,
  никаких секретов; iframe — только в официальном embed-виджете разрешённого домена;
- секретоподобные поля конфигурации (`api_key`, `token`, `password`, …) в манифесте запрещены:
  секреты выдаёт хост (`secrets.read`), значения не логируются и не попадают в индекс/ответы;
- `entry.runtime=wasm` требует `module`, `sha256`, `wit`; `sidecar` требует `command`.

**Два уровня доверия — способ назначения:**

1. Автор открывает PR в репозиторий реестра: манифест v3, архива `id@version.zip` (или ссылка на
   релиз), changelog, evidence. Статус автора не учитывается.
2. Ревьюер проходит `docs/research/sources-review.md` (чек-лист §9), заполняет тикет `SR-…`,
   проверяет права/ToS/API, отсутствие скрейпинга/DRM/P2P, вычисляет `sha256` архива и
   `manifest_sha256`.
3. Запись попадает в `index.src.json` с `trust: "verified"` и `pinned_version`. CI прогоняет
   `policy_check.py`, `verify_index.py --allow-test-keys` (для примеров) / production-keyring,
   и публикация подписывает канонический документ ключом `kadr-registry-YYYY`.
4. Хост при установке проверяет подпись, срок, отзывы, digest'ы и совпадение провенанса манифеста
   с индексом → только тогда присваивает `verified`.
5. Любое отклонение (нет публичного API/эмбеда, закрытая экосистема, гео-обход, собственный CDN)
   → запись не попадает в индекс; сообщество может распространять плагин само, и хост покажет его
   как `community`.

## 4. Формат индекса и отзывов

Схема — `schemas/plugins/registry-index.schema.json`. Индекс этого ADR заменяет эскиз
`registryVersion: 1` из `plugins-architecture.md` §8 (он не был реализован): вместо неподписанных
`legal.declared`/`downloads`/`rating` — `schema_version: 1` + `sequence` + `valid_until` +
`revocations` + `plugins[].provenance` + `plugins[].versions[]` (у каждой версии `download_url`,
`sha256` архива, `manifest_sha256`, `api_version`, `kinds`, `size_bytes`, `changelog`,
`api_compatible`, `yanked`). Рейтинги/скачивания в эту схему намеренно не входят (MVP §8).

Ключевые правила:
- `trust` может быть только `verified`; community-плагинов в подписанном индексе нет.
- `pinned_version` ∈ `versions`, не `yanked`, `api_compatible: true` (плюс локальная проверка MAJOR/MINOR хостом).
- `download_url` — только https; `sha256` — 64 hex; `size_bytes` ≤ 16 МиБ.
- `valid_until − generated_at ≤ 31 дня`; `generated_at ≤ now ≤ valid_until` (±5 мин skew).
- `sequence` строго возрастает; хост помнит `last_sequence` и отвергает старые/равные индексы
  (anti-rollback). Исключение — ручной откат на сохранённую предыдущую версию **самого плагина**, не индекса.
- В примере (`plugins/_registry/index.example.json`) три verified-записи: ARCHIVE `public_domain`,
  YouTube `official_embed`, TMDB `availability_only`; у ARCHIVE есть старая версия и prerelease,
  которые не выбираются по умолчанию.

Отзывы — `schemas/plugins/revocation.schema.json` (`plugins/_registry/revocation.example.json`):
`entries[]` с `scope ∈ {plugin, version, package, key}`, `action ∈ {block_new, quarantine,
disable_and_remove, warn}`, `reason_code` (белый список, включая `rights_claim`, `takedown_request`,
`pirated_source_detected`, `drm_or_p2p_violation`, `malware_or_sandbox_escape`, `compromised_key`,
`compromised_package`, `key_rotation`), `message`, `revoked_at`, `evidence_url?`,
`replacement_version?`. Документ монотонен по `sequence`, живёт не дольше 31 дня; индекс ссылается
на его `url` + `sha256` + `sequence`. **Yanked ≠ revoked**: yanked скрывает версию из новых
установок/автообновлений, но не отключает уже установленную; revocation — отключает.

## 5. Подпись Ed25519: каноническая форма

(Реализация: `plugins/_registry/tools/kadr_signing.py`; проверка — `verify_index.py`.)

1. Взять документ (index или revocation) **без** верхнеуровневого `signature`.
2. Канонизировать: UTF-8 без BOM, без пробелов (`separators=(",",":")`), ключи объектов
   отсортированы по code point, `ensure_ascii=false` (кириллица — как есть), без HTML-экранирования,
   числа с плавающей точкой запрещены (только целые), переводы строк запрещены.
3. Приклеить доменный префикс (exact bytes):
   - индекс: `KADR-REGISTRY-INDEX-V1\n`
   - отзывы: `KADR-REVOCATION-V1\n`
   - пакет (опционально, будущая подпись автора): `KADR-PACKAGE-V1\n<sha256 zip hex>\n<sha256 kadr.plugin.json hex>`
4. `signature = Ed25519_sign(seed, payload)`; `value = base64_standard(sig64)` (с падингом `==`, длина 88).
5. Положить в документ `"signature": {"algo":"ed25519","key_id":"kadr-registry-2026","value":"…"}`.
   `signature` в подпись не входит, но `key_id` указан также в keyring с ролью и статусом.

**Совместимость с minisign.** Используется тот же примитив и тот же Ed25519 (minisign `Ed`, не
prehashed `ED`); но wire-формат отличается: minisign подписывает сырые байты файла и добавляет
2-байтовый префикс алгоритма + 8-байтовый key id к бинарной подписи. Поэтому `minisign -S`/`-V`
напрямую не применить к JSON: наш верификатор — нормативный (`verify_index.py`). Для внешнего
аудитора: бинарь ключа = raw 32-byte Ed25519 public key из `keyring.json`; подпись — 64 байта
`value`, проверенная над `payload`. (Проверено в этой сессии только нашей реализацией `cryptography 50.0.0`;
утилиты `minisign` в окружении нет — сам флаг бинарной совместимости с `minisign -V` не проверялся.)

**Keyring** (`plugins/_registry/keys/keyring.json`): `{key_id, role: index|revocation|author,
algo, public_key (base64 raw 32 B), status: active|next|retired|revoked|test-example, created_at,
not_after, note}`, плюс `revoked_key_ids[]`. В примере оба ключа — `test-example`: одноразовые ключи, созданные только для этих примеров и
**непригодные для продакшена**; приватные половины в репозиторий не коммитятся и никуда не
передаются. Для продакшена keyring собирается отдельно (офлайн-генерация, секреты — в хранилище
релизов). `verify_index.py` отвергает `test-example` без явного `--allow-test-keys`.

## 6. Ротация ключей, срок действия, отзыв, компрометация

- **Периодичность:** подпись индекса/отзывов действует ≤ 31 дня, затем перевыпускается (рекомендуется
  еженедельный `sequence`). Просроченный индекс → установка/обновление из реестра блокируются;
  установленные плагины продолжают работать в своих последних подтверждённых статусах до истечения
  grace-периода (рекомендация хосту: не менее 14 дней), после — `verified` приостанавливается до
  получения свежего индекса (не отключать сам плагин).
- **Ротация:** в keyring одновременно живут `active` и `next` ключи индекса (и отдельный `revocation`-ключ).
  Новый индекс подписывается `next`; затем старый переводится в `retired` (проверка подписанных им
  ранее документов в пределах срока — допустима), новый становится `active`. `key_id` входит в
  подписанное тело, поэтому подмена `key_id` ломает подпись.
- **Отзыв ключа (`scope: key`):** издатель выпускает revocation, подписанный revocation-ключом (он
  в отдельном доверенном домене), с `key_id` и `sha256` скомпрометированного материала. Хост
  немедленно: (1) исключает ключ из доверенных, (2) переводит все плагины, чей `verified` опирался
  на индекс под этим ключом, в состояние «доверие приостановлено» (запись в карантин без запуска
  обновлений), (3) показывает баннер с инструкцией и ждёт индекс, подписанный новым ключом.
  Индекс с отозванным `key_id` не принимается даже формально валидный.
- **Компрометация плагина:** отзыв `scope: version` или `package` с точным `sha256` +
  `disable_and_remove`/`quarantine` (сохранить пользовательские данные/kv для экспорта; удалить
  исполняемые файлы версии; при `malware_or_sandbox_escape` — также удалить кэши и рекомендовать
  ротацию секретов, к которым плагин имел доступ). Новые установки блокируются всегда (`block_new`
  применяется и к `warn`-записям, и к `yanked`).
- **Права/жалобы:** `rights_claim`/`takedown_request` → `block_new` немедленно, затем
  `quarantine`/`disable_and_remove` по решению ревьюера; запись в takedown-журнал; см.
  `docs/research/sources-review.md` §6.
- **Порядок применения на хосте** (референс — `verify_index.apply_revocations`): отозванные
  версии/пакеты → действие из записи; `yanked` → предупреждение; иначе `ok`.

## 7. Безопасные обновления

Состояние установленного плагина расширяет `state.json` из `plugins-architecture.md` §7:
`activeVersion`, `pinnedVersion`, `autoUpdate: false` (по умолчанию), `lastSequence`, `trust`,
`permissionsFingerprint`, `previousVersion`.

1. **Pinned по умолчанию.** Установка из реестра ставит `pinned_version`. Без явного
   `autoUpdate: true` хост никогда не меняет версию сам; пользователь видит доступные обновления
   в карточке и обновляет вручную.
2. **Opt-in автообновление** (`POST /api/plugins/{id}/configure {autoUpdate:true}` или чекбокс в
   карточке; дефолт выключен; для плагинов с `secrets.read`/`local_network` рекомендуется
   отдельное подтверждение). Даже при включённом автообновлении кандидат — только новая
   `pinned_version` из **свежего проверенного индекса** (не prerelease, не yanked, не из отозванного пакета).
3. **Кандидат отклоняется**, если:
   - подпись/срок/`sequence` индекса или отзывы невалидны; версия отозвана или `yanked`;
   - `apiVersion` несовместим с хостом: `MAJOR` плагина ∉ поддерживаемых `MAJOR` хоста; при равном
     `MAJOR` требуемый `MINOR` плагина > `MINOR`, объявленного хостом (`supports`); либо `apiVersion`
     изменился так, что нарушает semver-совместимость с установленной версией хоста;
   - semver-кандидат ⩽ установленного (downgrade возможен только ручным **откатом** на
     `previousVersion`, сохранённый локально);
   - `sha256`/`manifest_sha256` не совпали, или провенанс/хосты/`kinds` манифеста расходятся с записью;
   - произошло **расширение привилегий**: добавлены хосты, `local_network`, `secrets.read`,
     capability или kind; сменён `source_kind`; рантайм стал wasm/sidecar. Такое обновление
     превращается в «предложение» с diff'ом разрешений и требует повторного подтверждения
     пользователем (и повторного ревью ревьюером для `verified`).
4. **Атомарность и откат.** Скачать во временную папку → проверить digest'ы и подпись → распаковать
   в `versions/{new}/` → health-check в карантине → переключить `activeVersion` → перезапустить.
   Предыдущая версия сохраняется до успешного health. При провале health, падении или
   `policy_violation` — **авто-rollback** на `previousVersion` в `activeVersion`, новая версия
   помечается `quarantined` с причиной; ручной откат доступен всегда, пока версия не удалена
   (`POST /api/plugins/{id}/rollback`), и не является понижением security: отозванные версии
   не откатываются. При откате восстанавливается и прежний снимок `permissionsFingerprint`.
5. **Несовместимость `apiVersion`** при ручной установке — понятная ошибка хоста, установка
   заблокирована (совпадает с `plugins-architecture.md` §7 п.7 и §9).

## 8. Что уже создано и что осталось ядру

Создано (только данные/спецификации/скрипты, без изменений `crates/` и `ui/src/`):
схемы, политика, примеры индекса/отзывов/подписи, 4 положительные и 6 отрицательных фикстур,
`policy_check.py` (валидация всех фикстур + подписей + tamper-матрица), `verify_index.py`
(подпись, keyring, срок, pin, применение отзывов), `sign_index.py` (подпись), `kadr_signing.py`.

Осталось интегрировать:
- `sc-plugin-host`: парсер манифеста v3 (serde `deny_unknown_fields`), загрузка keyring из билда
  (embed `include_bytes!`), `ed25519-dalek::VerifyingKey::verify_strict`, каноническая сериализация
  (детерминированный `serde_json` по BTreeMap либо `serde_jcs`), проверка digest'ов, состояние
  `pinned/autoUpdate/previousVersion/lastSequence`, применение revocation-действий и откат;
- `sc-cli`: ручки `GET /api/registry`, `POST /api/plugins/{id}/update|rollback|configure {autoUpdate}`,
  `GET /api/registry/status` (sequence, valid_until, key_id, отзывы);
- `ui`: бейджи «Проверено KADR» / «Сообщество — не проверено», карточка провенанса (source_kind,
  права, ToS, регион, ревьюер/дата, takedown), баннер приостановки доверия, diff разрешений при обновлении;
- `sc-plugin-host` политика: встроить `source-kind-policy.json` в проверку установки (не только CI).

## 9. Процедура ревью источника

Полный чек-лист — `docs/research/sources-review.md`: публичные ToS/API/эмбеды; кому принадлежит
контент; не обход ли это DRM/геоблока/лицензий; наличие takedown-канала; периодический re-review
(рекомендация: `public_domain` — 6 месяцев и по жалобам; `official_embed`/`official_api` — 3 месяца
или при смене ToS/каналов; `availability_only` — 6 месяцев или при смене условий TMDB/JustWatch);
реакция на жалобы — снятие `verified`/отзыв в течение 24 часов после подтверждения.
Короткая версия чек-листа дублируется здесь, чтобы ADR был самодостаточен:

- [ ] Есть публичные ToS/лицензия/правила API или эмбеда, и они разрешают такой способ показа/клиента?
- [ ] Кому принадлежит контент и совпадает ли канал/источник с официальным (сайт/пресс-релиз)?
- [ ] Не требуется ли логин/подписка/DRM/обход гео/эмуляция клиента? Если да — только внешняя ссылка (`availability_only`).
- [ ] Не является ли «API» неофициальной обёрткой/скрейпингом (Tubi, Pluto TV, Samsung TV Plus, Кинопоиск, Okko, START — нет)?
- [ ] Есть ли takedown-канал и журнал?
- [ ] Заполнены `rights_basis`, `terms_url`, `region_allowlist`, `reviewed_at/by`, `evidence_urls`?
- [ ] Назначена дата следующего re-review?

## 10. Согласованность с существующими решениями и последствия

- **`plugins-architecture.md` §4:** v3 — надмножество v2-эскиза; те же `id` (3–6 сегментов),
  semver `version`, `apiVersion: MAJOR.MINOR`, строгий парсинг; добавлены провенанс и `kind: embed`.
- **§6:** модель угроз/карантин/allowlist сохранены; подпись стала нормативной (keyring, срок,
  отзывы); добавились `embed.official` и `availability` без потока.
- **§7:** жизненный цикл дополнен `pinned/autoUpdate/previousVersion/rollback` без изменения шагов.
- **§8:** формат `index.json` уточнён (см. §4); принцип «рейтинг/скачивания не важны для доверия» сохранён.
- **§9:** `schema_version` (ось схемы манифеста) и `apiVersion` (ось контракта хоста) — разные оси;
  v1/v2 манифесты остаются валидными для декларативного рантайма, но не для `verified`.
- **§16 (решения лида):** секреты — отложенное решение v1.5; в v3 секреты доступны только
  `own_server` (и потенциально `official_api`) через `secrets.read`, в манифестах/примерах секретов нет.
  Прокси/метрики/F0-демо не затрагиваются.
- **`sources-2026.md` §6–§8:** рекомендации «реестр с уровнями доверия», «курация — данные, а не
  код», «безопасные обновления — pinned + opt-in + повторное подтверждение», «политика по умолчанию»
  реализованы в формате и инструментах. Ничего из §8.8 п.3–4 (YouTube/availability) не противоречит.
- **Риски:** (а) сообщество может публиковать пиратские плагины вне реестра — они всегда
  `community` с предупреждением и подпадают под хост-политику (m3u8 из закрытых сервисов не
  отличить по URL от открытого — здесь помогает только allowlist хостов + ревью + жалобы);
  (б) секьюрити by policy: `source_kind` — заявление, а не криптографическое доказательство; его
  подкрепляет только подпись реестра и ревью; (в) ключ в билде можно извлечь, но это ключ
  *проверки*, не подписи; (г) `minisign`-совместимость — на уровне примитива, не формата.
- **Альтернативы, отвергнутые:** JWS/cose целиком (тяжелее для оффлайн-хоста без зависимостей);
  minisign-файл рядом с JSON (две точки загрузки, рассинхрон); неподписанный `legal.declared` (дыра,
  через которую прошёл бы любой «бесплатный HD»); автообновление по умолчанию (противоречит §16 и
  сценарию расширения прав из `sources-2026.md` §8.4).

## 11. Проверка (выполнено в этой сессии)

```powershell
python plugins/_registry/tools/policy_check.py
# -> 4 positive PASS (0 schema/policy errors), 6 negative PASS (rejected with intended reasons),
#    index.example.json / revocation.example.json schema+Ed25519 OK, 3 tamper checks rejected. RESULT: OK
python plugins/_registry/tools/verify_index.py --index plugins/_registry/index.example.json `
  --revocation plugins/_registry/revocation.example.json --now 2026-12-22T16:00:00Z --allow-test-keys
# -> VALID / VALID; без --allow-test-keys -> INVALID (test-example key); --now 2027-01-15 -> INVALID (expired)
python plugins/_registry/tools/policy_check.py --manifest plugins/org.kadr.watch-availability/kadr.plugin.json
# -> manifest v3 валиден, политика availability_only соблюдена
```

Подпись примеров: `python plugins/_registry/tools/sign_index.py --kind index --input unsigned.json --output signed.json --key-id kadr-registry-2026`
(ключ — `KADR_SIGNING_KEY_B64` или `--key-file`, оба варианта требуют raw 32-byte Ed25519 seed в base64).
