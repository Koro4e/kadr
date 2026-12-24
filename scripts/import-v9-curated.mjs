// v9: точечный добор известных фильмов/сериалов (рус. названия, TMDB id).
// Запуск: node scripts/import-v9-curated.mjs
// Требует SC_TMDB_TOKEN в env (User/Machine) и собранный target/debug/sc.exe.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
const ROOT = process.cwd();
const EXE = path.join(ROOT, 'target', 'debug', 'sc.exe');
const DB = path.join(ROOT, 'data', 'superpupercinema.db');
const TOKEN = process.env.SC_TMDB_TOKEN || process.env.TMDB_API_TOKEN || '';
if (!TOKEN) { console.error('SC_TMDB_TOKEN is not set'); process.exit(1); }
const api = async (url) => {
  for (let a = 0; a < 3; a++) {
    try {
      const r = await fetch('https://api.themoviedb.org/3' + url, { headers: { Authorization: 'Bearer ' + TOKEN, Accept: 'application/json' } });
      if (r.status === 429) { await new Promise((s) => setTimeout(s, 1500)); continue; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) { if (a === 2) throw e; await new Promise((s) => setTimeout(s, 700)); }
  }
};
const catalog = await (await fetch('http://127.0.0.1:8788/api/catalog?limit=1000')).json();
const have = new Set();
for (const it of catalog.items || []) { const t = it.external_ids?.tmdb; if (t) have.add(String(t)); }
const wanted = [
  // классика и современные фильмы
  ['movie', 'Интерстеллар'], ['movie', 'Шоу Трумана'], ['movie', 'В поисках Немо'], ['movie', 'ВАЛЛ·И'], ['movie', 'Рататуй'],
  ['movie', 'Гладиатор'], ['movie', 'Прочь'], ['movie', 'Гет-аут'], ['movie', 'Унесённые ветром'], ['movie', 'Касабланка'],
  ['movie', 'Реквием по мечте'], ['movie', 'Бойцовский клуб'], ['movie', 'Звёздные войны'], ['movie', 'Империя наносит ответный удар'],
  ['movie', 'Аватар'], ['movie', 'Титаник'], ['movie', 'Джанго освобождённый'], ['movie', 'Бесславные ублюдки'],
  ['movie', 'Форрест Гамп'], ['movie', 'Матрица'], ['movie', 'Пятый элемент'], ['movie', 'Король Лев'], ['movie', 'Начало'],
  ['movie', 'Тёмный рыцарь'], ['movie', 'Властелин колец: Две крепости'], ['movie', 'Властелин колец: Возвращение короля'],
  ['movie', 'Пираты Карибского моря'], ['movie', 'Человек-паук'], ['movie', 'Железный человек'], ['movie', 'Мстители'],
  ['movie', 'Тор: Рагнарёк'], ['movie', 'Стражи Галактики'], ['movie', 'Бегущий по лезвию'], ['movie', 'Приключение Шерлока Холмса'],
  ['movie', 'Шерлок Холмс'], ['movie', 'Иллюзия обмана'], ['movie', 'Остров проклятых'], ['movie', 'Начало'], ['movie', 'Брат'],
  ['movie', 'Брат 2'], ['movie', 'Джентльмены удачи'], ['movie', 'Иван Васильевич меняет профессию'], ['movie', 'Москва слезам не верит'],
  ['movie', 'Служебный роман'], ['movie', 'Солярис'], ['movie', 'Сталкер'], ['movie', 'Андрей Рублёв'], ['movie', 'Война и мир'],
  // 2023–2026
  ['movie', 'Барби'], ['movie', 'Оппенгеймер'], ['movie', 'Собаки'], ['movie', 'Гарфилд'], ['movie', 'Очень странные дела'],
  ['movie', 'Всё везде и сразу'], ['movie', 'Бруталист'], ['movie', 'Анора'], ['movie', 'Субстанция'], ['movie', 'Эмилия Перес'],
  ['movie', 'Конклав'], ['movie', 'Я всё ещё здесь'], ['movie', 'Семя священного инжира'], ['movie', 'Начало'], ['movie', 'Никто'],
  ['movie', 'Мастер и Маргарита'], ['movie', 'Лохматый патруль'], ['movie', 'Смерть единорога'], ['movie', 'Оружие'],
  ['movie', '28 лет спустя'], ['movie', 'Голос'], ['movie', 'Охота'], ['movie', 'Тихое место'], ['movie', 'Зверополис'],
  ['movie', 'Как приручить дракона'], ['movie', 'Моана 2'], ['movie', 'Гадкий я 4'], ['movie', 'Веном'], ['movie', 'Дэдпул'],
  // сериалы
  ['tv', 'Игра в кальмара'], ['tv', 'Бумажный дом'], ['tv', 'Элита'], ['tv', 'Очень странные дела'], ['tv', 'Пингвин'],
  ['tv', 'Половое воспитание'], ['tv', 'Карточный домик'], ['tv', 'Форс-мажоры'], ['tv', 'Клиника'], ['tv', 'Друзья'],
  ['tv', 'Теория большого взрыва'], ['tv', 'Как я встретил вашу маму'], ['tv', 'Доктор Хаус'], ['tv', 'Доктор Кто'],
  ['tv', 'Шерлок'], ['tv', 'Настоящий детектив'], ['tv', 'Острые козырьки'], ['tv', 'Прослушка'], ['tv', 'Твин Писк'],
  ['tv', 'Секретные материалы'], ['tv', 'Звёздный путь'], ['tv', 'Ведьмак'], ['tv', 'Карнивал Роу'], ['tv', 'Силиконовая долина'],
  ['tv', 'Разработчики'], ['tv', 'Пространство'], ['tv', 'Экспансия'], ['tv', 'Вавилон 5'], ['tv', 'Блудливая Калифорния'],
  ['tv', 'Клан Сопрано'], ['tv', 'Слуга народа'], ['tv', 'Метод'], ['tv', 'Мажор'], ['tv', 'Кибердеревня'], ['tv', 'Кухня'],
  ['tv', 'Вампиры средней полосы'], ['tv', 'Пищеблок'], ['tv', 'Топи'], ['tv', 'Хрустальный'], ['tv', 'Шаман'],
];
let imported = 0, skipped = 0, failed = 0;
for (const [kind, query] of wanted) {
  try {
    const res = await api(`/search/${kind}?query=${encodeURIComponent(query)}&language=ru-RU&page=1`);
    const best = (res.results || []).find((r) => r.poster_path && (r.vote_count || 0) > 20);
    if (!best) { failed++; console.log('NOT FOUND', kind, query); continue; }
    const id = String(best.id);
    if (have.has(id)) { skipped++; continue; }
    const nameRu = best.title || best.name || '';
    const orig = best.original_title || best.original_name || '';
    // импорт
    const r = spawnSync(EXE, ['metadata', 'import', '--db', DB, '--language', 'ru', `${kind === 'tv' ? 'tv' : 'movie'}:${best.id}`], { encoding: 'utf8', env: { ...process.env, SC_TMDB_TOKEN: TOKEN }, timeout: 60000 });
    if (r.status !== 0) { failed++; console.log('IMPORT FAIL', kind, nameRu, orig, (r.stderr || '').slice(0, 120)); continue; }
    have.add(id); imported++;
    console.log('OK', kind, '|', nameRu, '|', orig, '|', best.release_date || best.first_air_date || '');
    await new Promise((s) => setTimeout(s, 120));
  } catch (e) { failed++; console.log('ERR', kind, query, String(e).slice(0, 100)); }
}
console.log(JSON.stringify({ imported, skipped, failed }));
