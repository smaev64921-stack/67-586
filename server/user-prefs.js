/**
 * Личные мелочи покупателя, общие для всех его устройств.
 *
 * Товары, заказы и сами отзывы и так лежат на сервере. А корзина,
 * избранное, выбранный пункт выдачи и отметки «отзыв полезен» жили
 * только в localStorage — то есть у каждого устройства свои. Человек
 * складывал корзину на телефоне, открывал сайт на компьютере — пусто.
 *
 * Храним одной строкой JSON на пользователя: набор мелкий, меняется
 * часто, отдельные таблицы под него городить незачем.
 */
const { db } = require('./db');

db.exec(`
  CREATE TABLE IF NOT EXISTS user_prefs (
    user_id    INTEGER PRIMARY KEY,
    data_json  TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

/* Потолок на всякий случай: корзина покупателя — это десятки позиций,
   а не мегабайты. Без него один кривой клиент раздует базу. */
const MAX_BYTES = 64 * 1024;
const MAX_LIST = 300;

function clampList(v) {
  return Array.isArray(v) ? v.slice(0, MAX_LIST) : [];
}

/* ---- строки корзины и избранное ----
   Раньше сюда клали любые объекты как есть, а витрина вставляла размер из
   строки в HTML: <img onerror=…> в «размере» исполнялся у того, кому
   подсунули такую корзину (аудит 2026-12-09). Теперь только знакомые поля
   своих типов и длин; лишнее молча отбрасываем, запрос не отклоняем. */
const CUSTOM_SIZE = 'По меркам';      // тот же, что в products.js и витрине
const SIZE_RE = /^[A-Za-z0-9 \/+-]{1,12}$/;
const KEY_RE = /^[0-9]{1,9}-[0-9A-Za-zА-Яа-яЁё #\/+-]{0,90}$/;
const str = (v, n) => (typeof v === 'string' || typeof v === 'number' ? String(v).slice(0, n) : '');
/* подпись для экрана: без управляющих символов и угловых скобок */
const label = (v, n) => str(v, n).replace(/[\u0000-\u001f\u007f<>]/g, ' ').trim();
/* номер товара или отзыва: целое > 0 (дробное — мусор, а не «округлить») */
const posInt = (v) => {
  const n = typeof v === 'string' || typeof v === 'number' ? +v : NaN;
  return Number.isInteger(n) && n > 0 && n < 1e9 ? n : 0;
};

/* Мерки «По меркам»: числа и короткое пожелание — как ownMeasure() на
   витрине; пределы роста и обхватов проверит оформление (orders.cleanMeasure). */
function cleanCartMeasure(m) {
  if (!m || typeof m !== 'object') return null;
  const num = (v) => {
    const n = Math.round(+String(v == null ? '' : v).replace(',', '.'));
    return Number.isFinite(n) && n > 0 && n < 1000 ? n : 0;
  };
  const out = { height: num(m.height), chest: num(m.chest), sleeve: num(m.sleeve) };
  const note = str(m.note, 400).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (note) out.note = note;
  return out;
}

function cleanCartLine(i) {
  if (!i || typeof i !== 'object') return null;
  const id = posInt(i.id);
  const size = str(i.size, 40);
  /* размер: латиница, цифры, пробел и / + - (S, XL, ONESIZE, 48-50), или «По меркам» */
  if (!id || !(size === '' || size === CUSTOM_SIZE || SIZE_RE.test(size))) return null;
  const key = typeof i.key === 'string' ? i.key : '';
  if (!KEY_RE.test(key)) return null;
  const color = typeof i.color === 'string' && /^#[0-9A-Fa-f]{3,8}$/.test(i.color) ? i.color : '';
  const gone = typeof i.gone === 'string' ? label(i.gone, 120) : '';
  const price = +i.price;
  const qty = Math.round(+i.qty);
  const out = {
    key,
    id,
    sku: label(i.sku, 40),
    name: label(i.name, 120),
    /* фото — только своя ссылка /media/…; витрина и так берёт фото,
       название и цену из каталога при каждой сверке корзины */
    img: typeof i.img === 'string' && /^\/[A-Za-z0-9._~\/-]{1,200}$/.test(i.img) && !i.img.startsWith('//') ? i.img : '',
    price: Number.isFinite(price) ? Math.max(0, Math.min(1e7, price)) : 0,
    size,
    color,
    colorName: label(i.colorName, 40),
    /* 1..99; 0 — строка, срезанная сверкой корзины: его не трогаем, даже без
       пометки gone (так сохраняла корзину прежняя витрина) — витрина покажет
       её «закончившейся», как в гостевой корзине (safeCartLines), а не
       вернёт молча 1 шт. Отрицательное (−1 и меньше) — по-прежнему 1. */
    qty: Number.isFinite(qty) ? Math.min(99, Math.max(gone || qty === 0 ? 0 : 1, qty)) : 1
  };
  if (i.mto === true) out.mto = true;
  if (i.days != null && label(i.days, 20)) out.days = label(i.days, 20);
  if (gone) out.gone = gone;
  if (size === CUSTOM_SIZE) {
    const m = cleanCartMeasure(i.measure);
    if (m) out.measure = m;
  }
  return out;
}

function cleanCart(list) {
  return clampList(list).map(cleanCartLine).filter(Boolean);
}

/* Избранное и голоса за отзывы — номера, без повторов. */
function cleanIds(list) {
  return [...new Set(clampList(list).map(posInt).filter(Boolean))];
}

/* Пункт выдачи: плоский объект — строки, числа, да/нет; вложенное и
   длинное отбрасываем. */
function cleanFlat(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const out = {};
  for (const [k, v] of Object.entries(o).slice(0, 40)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,30}$/.test(k)) continue;
    if (typeof v === 'boolean' || v === null) out[k] = v;
    else if (typeof v === 'number') { if (Number.isFinite(v)) out[k] = v; }
    else if (typeof v === 'string') out[k] = v.slice(0, 300);
  }
  return out;
}

/* Адрес курьера: только строки разумной длины и координаты точки. */
function cleanCourier(c) {
  if (!c || typeof c !== 'object') return null;
  const str = (v, n) => String(v == null ? '' : v).slice(0, n);
  const num = (v) => (Number.isFinite(+v) ? +v : 0);
  return {
    city: str(c.city, 120),
    /* область выбранной подсказки — различает тёзок («Бор») */
    region: str(c.region, 100),
    street: str(c.street, 200),
    flat: str(c.flat, 40),
    entrance: str(c.entrance, 10),
    floor: str(c.floor, 10),
    intercom: str(c.intercom, 20),
    comment: str(c.comment, 300),
    lat: num(c.lat),
    lng: num(c.lng)
  };
}

/** Пускаем только знакомые поля — клиент не должен класть сюда что попало. */
function sanitize(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {
    cart: cleanCart(src.cart),
    favs: cleanIds(src.favs),
    rvVotes: cleanIds(src.rvVotes),
    pvz: cleanFlat(src.pvz),
    defaultPvz: cleanFlat(src.defaultPvz),
    courier: cleanCourier(src.courier),
    delivery: src.delivery === 'courier' ? 'courier' : 'pickup'
  };
  const text = JSON.stringify(out);
  if (text.length > MAX_BYTES) {
    throw Object.assign(new Error('Слишком много данных'), { status: 413 });
  }
  return { out, text };
}

function getPrefs(userId) {
  const row = db.prepare('SELECT data_json FROM user_prefs WHERE user_id = ?').get(userId);
  if (!row) return { cart: [], favs: [], rvVotes: [], pvz: null, defaultPvz: null };
  try {
    return sanitize(JSON.parse(row.data_json)).out;
  } catch (_) {
    return { cart: [], favs: [], rvVotes: [], pvz: null, defaultPvz: null };
  }
}

function savePrefs(userId, raw) {
  const { out, text } = sanitize(raw);
  db.prepare(`
    INSERT INTO user_prefs (user_id, data_json, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(user_id) DO UPDATE SET data_json = excluded.data_json, updated_at = datetime('now')
  `).run(userId, text);
  return out;
}

module.exports = { getPrefs, savePrefs };
