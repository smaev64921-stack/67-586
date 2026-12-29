/**
 * Картинки лежат в БД строками `data:image/...;base64,...` — товары в
 * products.img/gal_json, слайды главной в cms.data_json, фото отзывов в
 * reviews.photos_json.
 *
 * Отдавать их внутри JSON дорого: витрина опрашивает каталог и CMS постоянно,
 * и каждый опрос тянул сотни килобайт одних и тех же байтов, которые браузер
 * не может закэшировать. Поэтому наружу вместо base64 уходит короткая ссылка
 * /media/..., а по ней отдаётся настоящий бинарник с вечным кэшем.
 *
 * Адрес содержит хэш содержимого, поэтому:
 *  — ссылку можно кэшировать immutable: сменилось фото — сменился адрес;
 *  — восстановление при сохранении не зависит от порядка (админ может
 *    переставить слайды местами, ссылка всё равно найдёт своё фото).
 */
const crypto = require('crypto');
const { db } = require('./db');
const hiPhotos = require('./hi-photos');
/* счётчики записей товаров и отзывов — по ним сбрасывается кэш фото ниже */
const rev = require('./rev');

const RE_DATA = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i;
/* /media/v/ (видео главной) сюда нарочно не входит: ролики лежат файлами, а не
   base64 в БД, и при сохранении CMS их ссылки должны пройти как есть. */
const RE_MEDIA = /^\/media\/(?:p\/(\d+)|cms|rv\/([A-Za-z0-9_-]+)|o\/([A-Za-z0-9_-]+))\/([0-9a-f]{16})\.[a-z0-9]+$/;

const EXT = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
  'image/svg+xml': 'svg'
};

function isDataImage(s) {
  return typeof s === 'string' && s.length > 32 && RE_DATA.test(s);
}

function isMediaUrl(s) {
  return typeof s === 'string' && RE_MEDIA.test(s);
}

function hashOf(dataUrl) {
  return crypto.createHash('sha1').update(String(dataUrl)).digest('hex').slice(0, 16);
}

function decode(dataUrl) {
  const m = RE_DATA.exec(String(dataUrl || ''));
  if (!m) return null;
  const mime = m[1].toLowerCase();
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!buf.length) return null;
  return { mime, buf };
}

function urlFor(prefix, dataUrl) {
  const d = decode(dataUrl);
  if (!d) return dataUrl;
  return `${prefix}/${hashOf(dataUrl)}.${EXT[d.mime] || 'bin'}`;
}

/* ---------- обход произвольных структур ---------- */

function mapStrings(node, fn) {
  if (typeof node === 'string') return fn(node);
  if (Array.isArray(node)) return node.map((v) => mapStrings(v, fn));
  if (node && typeof node === 'object') {
    const out = {};
    for (const k of Object.keys(node)) out[k] = mapStrings(node[k], fn);
    return out;
  }
  return node;
}

/** hash → исходная data-строка, по всему поддереву. */
function collectImages(node, out = new Map()) {
  if (typeof node === 'string') {
    if (isDataImage(node)) out.set(hashOf(node), node);
    return out;
  }
  if (Array.isArray(node)) {
    node.forEach((v) => collectImages(v, out));
    return out;
  }
  if (node && typeof node === 'object') {
    Object.keys(node).forEach((k) => collectImages(node[k], out));
    return out;
  }
  return out;
}

/** base64 → ссылки. */
function toUrls(node, prefix) {
  return mapStrings(node, (s) => (isDataImage(s) ? urlFor(prefix, s) : s));
}

/**
 * ссылки → base64, по карте hash → data из того, что уже лежит в БД.
 *
 * Если ссылку разрешить не удалось (снимок страницы устарел: фото успели
 * удалить или заменить из другой вкладки), НЕ сохраняем её как есть — иначе
 * в БД вместо картинки навсегда остался бы путь, отдающий 404. Такие ссылки
 * собираем в lost, а вызывающий решает, что делать.
 */
function restore(node, stored, lost) {
  const byHash = collectImages(stored);
  return mapStrings(node, (s) => {
    const m = RE_MEDIA.exec(s);
    if (!m) return s;
    const hit = byHash.get(m[4]);
    if (hit) return hit;
    if (lost) lost.push(s);
    return s;
  });
}

/* ---------- товары ---------- */

function productToPublic(p) {
  if (!p) return p;
  const out = Object.assign({}, p);
  const prefix = `/media/p/${p.id}`;
  if (isDataImage(out.img)) out.img = urlFor(prefix, out.img);
  if (Array.isArray(out.gal)) {
    out.gal = out.gal.map((g) => (isDataImage(g) ? urlFor(prefix, g) : g));
  }
  if (Array.isArray(out.colors)) {
    out.colors = out.colors.map(c => ({ ...c, gal: Array.isArray(c.gal)
      ? c.gal.map(g => isDataImage(g) ? urlFor(prefix, g) : g) : [] }));
  }
  /* Большие версии снимков для увеличения: { обычный адрес: большой }
     (server/hi/, см. hi-photos.js). В базу это поле не попадает: сохранение
     товара берёт только свои поля (products.upsertProduct). */
  const hi = hiPhotos.forProduct(out) || {};
  const addHd = (gal, full) => {
    if (!Array.isArray(gal) || !Array.isArray(full)) return;
    gal.forEach((g, i) => { if (full[i]) hi[g] = full[i]; });
  };
  addHd(out.gal, out.galHd);
  (out.colors || []).forEach(c => addHd(c.gal, c.galHd));
  if (Object.keys(hi).length) out.hi = hi;
  return out;
}

function productsToPublic(list) {
  return (list || []).map(productToPublic);
}

/**
 * Публичный каталог с кэшем.
 *
 * SELECT * из products тянет вместе с товарами все base64-фото: на 60 товарах
 * это уже больше сотни мегабайт на КАЖДЫЙ запрос, плюс SHA1 по ним ради
 * адресов. Поэтому готовый (лёгкий, без base64) вид товара кэшируем в памяти,
 * а из БД читаем только те строки, которых в кэше ещё нет. Кэш сбрасывает
 * products.bumpRev() при любой записи, так что устареть он не может.
 */
const catalogCache = new Map();

function invalidateCatalog() {
  catalogCache.clear();
  photoIndex.clear();
  photoBufs.clear();
  photoBytes = 0;
}

/* ---------- готовые байты фото для /media/p и /media/rv ----------
   Раньше каждый запрос снимка читал из базы ВСЕ фото товара (у пуховика это
   ≈3 МБ base64), разбирал gal_json и считал SHA1 строк, пока не найдёт
   нужную: до 20–30 мс занятого сервера на КАЖДЫЙ снимок, а первая загрузка
   витрины — это десятки снимков подряд. Выдуманный хеш стоил столько же.

   Теперь:
   — готовые байты спрошенных снимков лежат в памяти по хешу и отдаются сразу.
     Хеш — от самого содержимого, так что найденное по нему устареть не может;
   — для каждого товара (отзыва) запомнено, какие хеши у него есть и под каким
     номером. Неизвестный хеш — сразу 404 без базы; снимок, вытесненный из
     памяти, читается одной строкой с одной сверкой SHA1;
   — сброс — invalidateCatalog() (её зовут при любой записи товара:
     products.bumpRev, photo-swap) и счётчик отзывов (rev 'reviews').
     Неизвестный хеш всё же перепроверяем в базе раз в 30 секунд на товар:
     запись могла прийти от второго контейнера во время выката;
   — память под байты — MEDIA_CACHE_MB (по умолчанию 48 МБ, все фото
     витрины сейчас примерно 20–30): сверх неё вытесняются давно не
     спрошенные снимки, а не товары целиком. */
const PHOTO_HASH = /^[0-9a-f]{16}$/;
const PHOTO_RECHECK_MS = 30 * 1000;
const PHOTO_CACHE_MAX = Math.max(8, +process.env.MEDIA_CACHE_MB || 48) * 1024 * 1024;
const photoIndex = new Map();  // 'p:<id>' | 'rv:<id>' → { at, ver, pos: Map<хеш, номер строки> }
const photoBufs = new Map();   // '<ключ>/<хеш>' → { mime, buf }; порядок Map — от давних к свежим
let photoBytes = 0;

function photoForget(bk) {
  const old = photoBufs.get(bk);
  if (!old) return;
  photoBytes -= old.buf.length;
  photoBufs.delete(bk);
}

function photoKeep(bk, found) {
  if (!found || found.buf.length > PHOTO_CACHE_MAX) return found;
  photoForget(bk);
  photoBufs.set(bk, found);
  photoBytes += found.buf.length;
  for (const [k, v] of photoBufs) {
    if (photoBytes <= PHOTO_CACHE_MAX) break;
    photoBytes -= v.buf.length;
    photoBufs.delete(k);
  }
  return found;
}

/** load() → все строки владельца фото (img + галерея) или null, если его нет в базе. */
function photoLookup(key, hash, ver, load) {
  if (!PHOTO_HASH.test(String(hash))) return null;
  const bk = key + '/' + hash;
  const prev = photoIndex.get(key);
  const idx = prev && prev.ver === ver ? prev : null;
  if (idx) {
    const hit = photoBufs.get(bk);
    if (hit) {
      photoBufs.delete(bk);                        // свежеспрошенный — в конец очереди
      photoBufs.set(bk, hit);
      return hit;
    }
    if (!idx.pos.has(hash) && Date.now() - idx.at < PHOTO_RECHECK_MS) return null;
  }
  const strings = load();
  if (!strings) {
    if (prev) prev.pos.forEach((_i, h) => photoForget(key + '/' + h));
    photoIndex.delete(key);
    return null;
  }
  /* номер строки уже известен — хватит одной сверки SHA1 */
  const at = idx ? idx.pos.get(hash) : undefined;
  if (at !== undefined && isDataImage(strings[at]) && hashOf(strings[at]) === hash) {
    return photoKeep(bk, decode(strings[at]));
  }
  const pos = new Map();
  strings.forEach((s, i) => {
    if (!isDataImage(s)) return;
    const h = hashOf(s);
    if (!pos.has(h)) pos.set(h, i);
  });
  /* снимков, которых у товара больше нет, не отдаём и из памяти */
  if (prev) prev.pos.forEach((_i, h) => { if (!pos.has(h)) photoForget(key + '/' + h); });
  photoIndex.set(key, { at: Date.now(), ver, pos });
  const i = pos.get(hash);
  return i === undefined ? null : photoKeep(bk, decode(strings[i]));
}

function publicCatalog({ all = false } = {}) {
  const ids = db.prepare(
    all
      ? 'SELECT id FROM products ORDER BY pos, id'
      : 'SELECT id FROM products WHERE on_sale = 1 ORDER BY pos, id'
  ).all().map((r) => r.id);

  const missing = ids.filter((id) => !catalogCache.has(id));
  if (missing.length) {
    const { rowToProduct } = require('./products');
    const get = db.prepare('SELECT * FROM products WHERE id = ?');
    for (const id of missing) {
      const row = get.get(id);
      if (!row) continue;
      catalogCache.set(id, productToPublic(rowToProduct(row)));
    }
  }
  return ids.map((id) => catalogCache.get(id)).filter(Boolean);
}

/** Товар пришёл из админки: ссылки на уже сохранённые фото вернуть в base64. */
function restoreProductImages(incoming, lost) {
  if (!incoming || typeof incoming !== 'object') return incoming;
  const get = db.prepare('SELECT img, gal_json, colors_json FROM products WHERE id = ?');
  /* Правка товара, которого уже нет: решать будет upsertProduct (404). */
  if (incoming.id && !get.get(+incoming.id)) return incoming;
  /* Фото ищем у самого товара и у тех, на чьи снимки ведут ссылки
     /media/p/<id>/…: копия из «Дублировать» приходит новым товаром (без id)
     со ссылками на фото исходного. Без этого в БД легли бы сами ссылки, а
     не картинки, и следующее сохранение копии упёрлось бы в «фото устарели». */
  const ids = new Set();
  if (incoming.id) ids.add(+incoming.id);
  mapStrings(incoming, (s) => {
    const m = RE_MEDIA.exec(s);
    if (m && m[1]) ids.add(+m[1]);
    return s;
  });
  if (!ids.size) return incoming;
  const stored = [];
  for (const id of ids) {
    const row = get.get(id);
    if (!row) continue;
    let gal = [];
    try { gal = JSON.parse(row.gal_json || '[]'); } catch (_) {}
    let colors = [];
    try { colors = JSON.parse(row.colors_json || '[]'); } catch (_) {}
    stored.push(row.img, gal, colors);
  }
  return restore(incoming, stored, lost);
}

function findProductImage(id, hash) {
  const pid = +id;
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return photoLookup('p:' + pid, hash, rev.read('products'), () => {
    const row = db.prepare('SELECT img, gal_json, colors_json FROM products WHERE id = ?').get(pid);
    if (!row) return null;
    const all = [row.img];
    try {
      const gal = JSON.parse(row.gal_json || '[]');
      if (Array.isArray(gal)) all.push(...gal);
    } catch (_) {}
    try {
      const colors = JSON.parse(row.colors_json || '[]');
      if (Array.isArray(colors)) colors.forEach(c => { if (Array.isArray(c.gal)) all.push(...c.gal); });
    } catch (_) {}
    return all;
  });
}

/* ---------- CMS ---------- */

function cmsToPublic(cms) {
  return toUrls(cms, '/media/cms');
}

function restoreCmsImages(next, current, lost) {
  return restore(next, current, lost);
}

/* Кэш «хэш → картинка» для CMS: без него каждый запрос кадра со страницы
   «О бренде» перечитывал весь data_json, парсил его и считал SHA1 по всем
   фото — десятки миллисекунд блокирующего CPU на КАЖДУЮ картинку.
   Сбрасывается при сохранении CMS (invalidateCms).
   Готовые байты найденных картинок тоже держим (их немного), а CMS из базы
   читаем, только когда кэш пуст или хеша в нём нет: cms можно передать
   функцией. Выдуманный хеш раньше пересобирал кэш (SHA1 всех фото) на
   каждом запросе — теперь не чаще раза в 30 секунд, как у товаров. */
let cmsImgCache = null;
let cmsImgAt = 0;
const cmsBufs = new Map();   // хеш → { mime, buf }

function invalidateCms() {
  cmsImgCache = null;
  cmsBufs.clear();
}

/** cms — объект CMS или функция, которая его вернёт (прочитаем, только если нужно). */
function findCmsImage(hash, cms) {
  if (!PHOTO_HASH.test(String(hash))) return null;
  const ready = cmsBufs.get(hash);
  if (ready) return ready;
  const read = () => (typeof cms === 'function' ? cms() : cms);
  if (!cmsImgCache) {
    cmsImgCache = collectImages(read());
    cmsImgAt = Date.now();
  }
  let hit = cmsImgCache.get(hash);
  if (!hit && Date.now() - cmsImgAt >= PHOTO_RECHECK_MS) {
    /* мимо кэша — возможно, он собран до правки (её мог сделать и второй
       контейнер во время выката): пересоберём, но не чаще раза в 30 с */
    cmsImgCache = collectImages(read());
    cmsImgAt = Date.now();
    hit = cmsImgCache.get(hash);
  }
  const found = hit ? decode(hit) : null;
  if (found) cmsBufs.set(hash, found);
  return found;
}

/* ---------- отзывы ---------- */

function reviewToPublic(r) {
  if (!r) return r;
  const out = Object.assign({}, r);
  if (Array.isArray(out.photos)) {
    const prefix = `/media/rv/${encodeURIComponent(String(out.id))}`;
    out.photos = out.photos.map((s) => (isDataImage(s) ? urlFor(prefix, s) : s));
  }
  return out;
}

function reviewsToPublic(list) {
  return (list || []).map(reviewToPublic);
}

function findReviewImage(id, hash) {
  /* номер отзыва — целое: «01» и «1» не должны заводить в памяти два ключа */
  const rid = +id;
  if (!Number.isSafeInteger(rid) || rid <= 0) return null;
  return photoLookup('rv:' + rid, hash, rev.read('reviews'), () => {
    let row = null;
    try {
      row = db.prepare('SELECT photos_json FROM reviews WHERE id = ?').get(rid);
    } catch (_) {}
    if (!row) return null;
    let photos = [];
    try { photos = JSON.parse(row.photos_json || '[]'); } catch (_) {}
    return Array.isArray(photos) ? photos : [];
  });
}

/* ---------- заказы ----------
   В заказе лежит СНИМОК фото товара на момент покупки: карточку потом могут
   отредактировать или удалить, а история заказа должна остаться прежней.
   Поэтому ссылку строим от номера заказа, а не от товара. */

function orderToPublic(o) {
  if (!o || !Array.isArray(o.items)) return o;
  const prefix = `/media/o/${encodeURIComponent(String(o.num))}`;
  return Object.assign({}, o, {
    items: o.items.map((it) => {
      if (!it) return it;
      if (isDataImage(it.img)) return Object.assign({}, it, { img: urlFor(prefix, it.img) });
      const ref = orderPhotoRef(it.img);
      return ref ? Object.assign({}, it, { img: `${prefix}/${ref[1]}.${ref[2]}` }) : it;
    })
  });
}

/* Снимок фото в заказе. Раньше каждая строка заказа хранила его целиком
   (data:URL на 300–700 КБ): база и каждый бэкап росли с каждым оформлением,
   даже брошенным, а список заказов в админке каждый раз разбирал эти байты.
   Теперь одинаковые снимки лежат один раз в order_photos, а в строке
   заказа — ссылка op:<хеш>.<расширение>. Хеш тот же, что в адресе
   /media/o/<номер>/<хеш>, поэтому адреса фото не меняются. Прежние заказы
   с data:URL внутри работают как раньше. */
const RE_ORDER_REF = /^op:([0-9a-f]{16})\.([a-z0-9]+)$/;

function storeOrderPhoto(dataUrl) {
  if (!isDataImage(dataUrl)) return dataUrl;
  const m = RE_DATA.exec(dataUrl);
  const ext = EXT[m[1].toLowerCase()];
  if (!ext) return dataUrl;
  const hash = hashOf(dataUrl);
  try {
    db.prepare('INSERT OR IGNORE INTO order_photos (hash, data) VALUES (?, ?)').run(hash, dataUrl);
  } catch (_) {
    return dataUrl;           /* таблицы нет — храним по-старому, целиком */
  }
  return `op:${hash}.${ext}`;
}

function orderPhotoRef(value) {
  return RE_ORDER_REF.exec(String(value || ''));
}

function ordersToPublic(list) {
  return (list || []).map(orderToPublic);
}

function findOrderImage(num, hash) {
  let row = null;
  try {
    row = db.prepare('SELECT items_json FROM orders WHERE num = ?').get(String(num));
  } catch (_) {}
  if (!row) return null;
  let items = [];
  try { items = JSON.parse(row.items_json || '[]'); } catch (_) {}
  for (const it of items) {
    const src = it && it.img;
    if (isDataImage(src) && hashOf(src) === hash) return decode(src);
    const ref = orderPhotoRef(src);
    if (ref && ref[1] === hash) {
      let p = null;
      try { p = db.prepare('SELECT data FROM order_photos WHERE hash = ?').get(hash); } catch (_) {}
      return p ? decode(p.data) : null;
    }
  }
  return null;
}

/**
 * Обратное преобразование: ссылка /media/... → исходная data:-строка.
 *
 * Нужно там, где картинку требуется отдать целиком, а не показать в браузере
 * (примерка шлёт фото вещи во внешний сервис — относительный путь ему
 * недоступен). Возвращает исходную строку, если это не наша ссылка.
 */
function resolveMediaUrl(value) {
  const s = String(value || '');
  const m = RE_MEDIA.exec(s);
  if (!m) return s;
  const [, productId, reviewId, orderNum, hash] = m;
  let found = null;
  if (productId) found = findProductImage(productId, hash);
  else if (reviewId) found = findReviewImage(reviewId, hash);
  else if (orderNum) found = findOrderImage(orderNum, hash);
  else {
    try {
      const { getCms } = require('./orders');
      found = findCmsImage(hash, getCms() || {});
    } catch (_) {}
  }
  if (!found) return s;
  return `data:${found.mime};base64,${found.buf.toString('base64')}`;
}

module.exports = {
  resolveMediaUrl,
  invalidateCms,
  publicCatalog,
  invalidateCatalog,
  orderToPublic,
  ordersToPublic,
  storeOrderPhoto,
  findOrderImage,
  isDataImage,
  isMediaUrl,
  hashOf,
  decode,
  productToPublic,
  productsToPublic,
  restoreProductImages,
  findProductImage,
  cmsToPublic,
  restoreCmsImages,
  findCmsImage,
  reviewToPublic,
  reviewsToPublic,
  findReviewImage,
  RE_MEDIA
};
