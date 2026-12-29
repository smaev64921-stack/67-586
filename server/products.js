const { db } = require('./db');

/**
 * Счётчик изменений каталога.
 *
 * Фото лежат в БД строками base64, поэтому «прочитать все товары» — это
 * прочитать десятки мегабайт. Чтобы не делать этого на каждый запрос витрины,
 * публичный каталог кэшируется в media.js, а здесь мы отмечаем сам факт
 * записи: любая правка увеличивает rev и сбрасывает кэш. Ещё rev входит в
 * отпечаток /api/live-version — он ловит даже две правки внутри одной секунды,
 * где updated_at (точность до секунды) не меняется. Само значение лежит в БД
 * (server/rev.js), иначе после перезапуска оно обнулялось бы и открытая
 * вкладка могла увидеть прежний отпечаток при других данных.
 */
function bumpRev() {
  try { require('./media').invalidateCatalog(); } catch (_) {}
  return require('./rev').bump('products');
}
function getRev() {
  return require('./rev').read('products');
}

const GENDERS = ['w', 'u', 'm'];

/**
 * Разделы каталога, где виден товар: один товар может стоять сразу в
 * «Мужском» и «Унисекс» (владелец, 2026-10-11). Основной пол (gender) идёт
 * первым — по нему подписи и всё, что знает только об одном поле.
 */
function cleanGenders(list, primary) {
  const out = GENDERS.includes(primary) ? [primary] : [];
  for (const g of Array.isArray(list) ? list : []) {
    if (GENDERS.includes(g) && !out.includes(g)) out.push(g);
  }
  return out;
}

/**
 * Пошив под заказ (владелец, 2026-11-30: «эти цвета будут под заказ — всегда
 * будет готов только чёрный, остальные придётся сначала сделать, это долго, и
 * потом уже отправить; и размер на заказ — чтобы получить заказ, нужно
 * получить полную сумму денег и уже потом готовить»). Ставится в админке:
 *   mto    — весь товар шьют после оплаты: склад не ведётся, любой размер
 *            можно заказать всегда;
 *   custom — можно заказать «по меркам» (рост, обхват груди, длина рукава),
 *            такой заказ тоже шьют после оплаты;
 *   days   — срок пошива для покупателя: «7–10» (дней).
 * Пустой объект — обычный товар со склада.
 */
const CUSTOM_SIZE = 'По меркам';
const MADE_DAYS = '7–10';
function cleanMade(m) {
  const src = m && typeof m === 'object' ? m : {};
  const mto = src.mto === true;
  const custom = src.custom === true;
  /* «7-10», «7 — 10», «7–10 дней» → «7–10»; «14» → «14» */
  let days = String(src.days == null ? '' : src.days)
    .replace(/дн[а-я]*/gi, '').replace(/[\u2012-\u2015\u2212-]/g, '–').replace(/\s+/g, '').slice(0, 9);
  if (!/^\d{1,3}(–\d{1,3})?$/.test(days)) days = '';
  if (!days && (mto || custom)) days = MADE_DAYS;
  return { mto, custom, days };
}

function rowToProduct(row) {
  if (!row) return null;
  let sizes = [];
  let stock = {};
  let gal = [];
  let galHd = [];
  let colors = [];
  let genders = [];
  let made = {};
  try { sizes = JSON.parse(row.sizes_json || '[]'); } catch (_) {}
  try { stock = JSON.parse(row.stock_json || '{}'); } catch (_) {}
  try { gal = JSON.parse(row.gal_json || '[]'); } catch (_) {}
  try { galHd = JSON.parse(row.gal_hd_json || '[]'); } catch (_) {}
  try { colors = JSON.parse(row.colors_json || '[]'); } catch (_) {}
  try { genders = JSON.parse(row.genders_json || '[]'); } catch (_) {}
  try { made = JSON.parse(row.made_json || '{}'); } catch (_) {}
  return {
    id: row.id,
    name: row.name,
    cat: row.cat,
    gender: row.gender,
    genders: cleanGenders(genders, row.gender),
    price: row.price,
    old: row.old_price || 0,
    sku: row.sku,
    sizes,
    stock,
    on: !!row.on_sale,
    img: row.img,
    gal: gal.length ? gal : (row.img ? [row.img] : []),
    galHd: Array.isArray(galHd) ? galHd : [],
    desc: row.desc_text || '',
    badge: row.badge || '',
    tryon: row.tryon === 1,
    sizeChart: row.size_chart || '',
    colors: Array.isArray(colors) ? colors : [],
    made: cleanMade(made),
    /* место в каталоге (setOrder); 0 у всех — порядок не задан */
    pos: +row.pos || 0
  };
}

/** Цвета товара: [{name, hex}]. Любые — список задаёт админ. */
function cleanColors(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const c of list) {
    if (!c) continue;
    const hex = String(c.hex || '').trim();
    if (!/^#[0-9a-f]{6}$/i.test(hex)) continue;
    const name = String(c.name || '').trim().slice(0, 32) || hex.toUpperCase();
    if (out.some((x) => x.hex.toLowerCase() === hex.toLowerCase())) continue;
    out.push({ name, hex: hex.toLowerCase(), gal: Array.isArray(c.gal) ? c.gal.filter(x => typeof x === 'string' && x).slice(0, 12) : [],
      galHd: Array.isArray(c.galHd) ? c.galHd.slice(0, 12).map(x => /^\/media\/hd\/[0-9a-f-]{36}$/.test(x) ? x : '') : [] });
    if (out.length >= 20) break;
  }
  return out;
}

function listProducts({ all = false } = {}) {
  const rows = all
    ? db.prepare('SELECT * FROM products ORDER BY pos, id').all()
    : db.prepare('SELECT * FROM products WHERE on_sale = 1 ORDER BY pos, id').all();
  return rows.map(rowToProduct);
}

/**
 * Порядок каталога из админки (Каталог → «Порядок»): ids — товары так, как
 * они должны стоять. Кого в списке нет (завели в другой вкладке, пока
 * админ двигал), встают следом в прежнем порядке — ни один товар не
 * пропадает и не получает чужое место.
 */
function setOrder(ids) {
  const want = [...new Set((Array.isArray(ids) ? ids : [])
    .map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const all = db.prepare('SELECT id FROM products ORDER BY pos, id').all().map((r) => r.id);
  const known = new Set(all);
  const head = want.filter((id) => known.has(id));
  const inHead = new Set(head);
  const order = head.concat(all.filter((id) => !inHead.has(id)));
  const upd = db.prepare('UPDATE products SET pos = ? WHERE id = ?');
  db.exec('BEGIN');
  try {
    order.forEach((id, i) => upd.run(i + 1, id));
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw e;
  }
  bumpRev();
  return order;
}

/* Новый товар — в конец каталога. Пока порядок не задан (у всех 0), тоже 0:
   иначе первый же новый товар «включил» бы ручной порядок. */
function nextPos() {
  const r = db.prepare('SELECT MAX(pos) AS m FROM products').get();
  return r && +r.m > 0 ? +r.m + 1 : 0;
}

function getProduct(id) {
  return rowToProduct(db.prepare('SELECT * FROM products WHERE id = ?').get(id));
}

/**
 * Остатки из формы админки — это снимок на момент её открытия. Пока форма
 * была открыта, покупатели могли забрать вещи, и запись «как пришло» вернула
 * бы проданное на склад: одну вещь продали бы дважды. Поэтому форма шлёт и
 * исходные цифры (base): к нынешнему остатку прибавляем лишь то, что админ
 * поменял руками. Не трогал размер — остаётся то, что сейчас в базе.
 * Размер, которого не было в снимке или в базе, — как вписан.
 *
 * Возвращает и снимок для повтора той же формы (savedForm): он сдвинут ровно
 * на столько, на сколько сдвинулся склад. Обычно это цифры самой формы, но
 * если остаток упёрся в ноль, часть правки ещё не легла — повтор это учтёт.
 */
function mergeStock(id, form, base) {
  const row = db.prepare('SELECT stock_json FROM products WHERE id = ?').get(id);
  let cur = {};
  try { cur = JSON.parse((row && row.stock_json) || '{}') || {}; } catch (_) {}
  const num = (v) => (v != null && v !== '' && Number.isFinite(+v) ? Math.max(0, Math.round(+v)) : null);
  const stock = {};
  const next = {};
  for (const [size, v] of Object.entries(form)) {
    const want = num(v) || 0;
    const had = num(base[size]);
    const now = num(cur[size]);
    const known = had != null && now != null;
    stock[size] = known ? Math.max(0, now + (want - had)) : want;
    next[size] = known ? had + (stock[size] - now) : want;
  }
  return { stock, base: next };
}

/**
 * Формы товара из админки, которые уже сохранились (таблица product_forms).
 *
 * Сервер сохранил, а ответ не дошёл — мигнула сеть, сервер перезапустился.
 * Админ видит ошибку, форма открыта, и он жмёт «Сохранить» ещё раз. А бывает,
 * что и не жмёт: Chrome, когда соединение рвётся до ответа, сам молча шлёт
 * запрос заново. Форма шлёт разницу со своим снимком, и та ложилась второй
 * раз: было 50, прибавил 5 — выходило 60. А «Добавить» заводило второй такой
 * же товар.
 *
 * Поэтому у каждой открытой формы свой ключ (formKey), и в одной записи с
 * карточкой запоминаем её товар и снимок, от которого считать повтор. Повтор
 * без правок остаток не меняет, с правками — добавляет только их. Помним в
 * базе, а не в памяти: повтор часто приходит уже на перезапущенный или на
 * второй сервер. Старше 30 дней убираем.
 */
function savedForm(key, id) {
  /* Заводим таблицу здесь, а не при запуске: не вышло бы там (базу на выкатке
     держал второй сервер) — карточки не сохранялись бы до перезапуска. */
  db.exec(`CREATE TABLE IF NOT EXISTS product_forms (
    k TEXT PRIMARY KEY,
    product_id INTEGER NOT NULL,
    base_json TEXT NOT NULL,
    at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  /* товар успели удалить — «Добавить» заведёт его заново */
  const row = db.prepare(`SELECT f.product_id, f.base_json FROM product_forms f
    JOIN products p ON p.id = f.product_id WHERE f.k = ?`).get(key);
  if (!row || (id && row.product_id !== +id)) return null;
  return { id: row.product_id, base: JSON.parse(row.base_json) };
}
function rememberForm(key, id, base) {
  db.prepare(`INSERT INTO product_forms (k, product_id, base_json) VALUES (?, ?, ?)
    ON CONFLICT(k) DO UPDATE SET product_id = excluded.product_id, base_json = excluded.base_json, at = excluded.at`)
    .run(key, id, JSON.stringify(base));
  db.prepare(`DELETE FROM product_forms WHERE at < datetime('now', '-30 days')`).run();
}

function upsertProduct(p) {
  const sizes = Array.isArray(p.sizes) ? p.sizes : [];
  let stock = p.stock && typeof p.stock === 'object' ? p.stock : {};
  if (!Object.keys(stock).length) {
    stock = Object.fromEntries(sizes.map((s) => [s, 12]));
  }
  /* stockBase приходит от новой админки; старая вкладка из кэша его не
     шлёт — тогда, как и раньше, пишем остатки как пришли. Само сложение с
     нынешним остатком — ниже, в одной записи с карточкой. */
  const base = p.stockBase && typeof p.stockBase === 'object' && !Array.isArray(p.stockBase)
    ? p.stockBase : null;
  /* ключ открытой формы (savedForm); у старой вкладки и посевов его нет */
  const key = typeof p.formKey === 'string' && /^[\w-]{8,64}$/.test(p.formKey) ? p.formKey : '';
  const gal = Array.isArray(p.gal) ? p.gal : (p.img ? [p.img] : []);
  /* Разделы. Не пришли совсем (старая админка из кэша, посев) — у
     существующего товара оставляем прежние, иначе правка цены молча убрала
     бы его из второго раздела. Основной — присланный gender, если он среди
     отмеченных, иначе первый отмеченный. */
  let picked = cleanGenders(p.genders, null);
  if (!Array.isArray(p.genders) && p.id) {
    const row = db.prepare('SELECT gender, genders_json FROM products WHERE id = ?').get(+p.id);
    if (row) {
      let prev = [];
      try { prev = JSON.parse(row.genders_json || '[]'); } catch (_) {}
      picked = cleanGenders(prev, GENDERS.includes(p.gender) ? p.gender : row.gender);
    }
  }
  const gender = GENDERS.includes(p.gender) && (!picked.length || picked.includes(p.gender))
    ? p.gender : (picked[0] || 'm');
  const payload = {
    name: String(p.name || '').trim() || 'Товар',
    /* раздел — свободная строка (список разделов живёт на витрине, CATS);
       тут только чистим пробелы и длину, а двоеточие убираем: на витрине
       оно разделитель в data-a="cat:<раздел>:<пол>" */
    cat: String(p.cat || '').replace(/:/g, ' ').trim().slice(0, 40) || 'Футболки',
    /* известный пол сохраняем как есть, любой другой или пустой — 'm', как и раньше */
    gender,
    genders_json: JSON.stringify(cleanGenders(picked, gender)),
    price: Math.max(0, Math.round(+p.price || 0)),
    old_price: Math.max(0, Math.round(+p.old || 0)),
    sku: String(p.sku || '').trim() || ('LC' + Date.now().toString(36).toUpperCase()),
    sizes_json: JSON.stringify(sizes),
    stock_json: JSON.stringify(stock),
    on_sale: p.on === false ? 0 : 1,
    img: p.img || '',
    gal_json: JSON.stringify(gal),
    gal_hd_json: JSON.stringify(Array.isArray(p.galHd) ? p.galHd.slice(0, 12).map(x => /^\/media\/hd\/[0-9a-f-]{36}$/.test(x) ? x : '') : []),
    desc_text: p.desc || '',
    badge: p.badge || '',
    tryon: p.tryon === true ? 1 : 0,
    size_chart: p.sizeChart || '',
    colors_json: JSON.stringify(cleanColors(p.colors)),
    made_json: '{}'
  };
  /* «Под заказ» не пришло совсем (старая админка из кэша) — у существующего
     товара оставляем прежнее: иначе правка цены молча снимала бы пошив под
     заказ, и покупатели снова упирались бы в «нет в наличии». */
  let made = p.made;
  if ((!made || typeof made !== 'object') && p.id) {
    const row = db.prepare('SELECT made_json FROM products WHERE id = ?').get(+p.id);
    try { made = JSON.parse((row && row.made_json) || '{}'); } catch (_) { made = {}; }
  }
  payload.made_json = JSON.stringify(cleanMade(made));

  const upd = db.prepare(`
    UPDATE products SET
      name=@name, cat=@cat, gender=@gender, price=@price, old_price=@old_price, sku=@sku,
      sizes_json=@sizes_json, stock_json=@stock_json, on_sale=@on_sale, img=@img, gal_json=@gal_json, gal_hd_json=@gal_hd_json,
      desc_text=@desc_text, badge=@badge, tryon=@tryon, size_chart=@size_chart,
      colors_json=@colors_json, genders_json=@genders_json, made_json=@made_json, updated_at=datetime('now')
    WHERE id=@id
  `);
  const ins = db.prepare(`
    INSERT INTO products (name, cat, gender, price, old_price, sku, sizes_json, stock_json, on_sale, img, gal_json, gal_hd_json, desc_text, badge, tryon, size_chart, colors_json, genders_json, made_json, pos)
    VALUES (@name, @cat, @gender, @price, @old_price, @sku, @sizes_json, @stock_json, @on_sale, @img, @gal_json, @gal_hd_json, @desc_text, @badge, @tryon, @size_chart, @colors_json, @genders_json, @made_json, @pos)
  `);
  /* Нынешний остаток читаем в той же записи, в которой пишем карточку: на
     выкатке второй сервер мог списать или вернуть вещь как раз между ними,
     и карточка затёрла бы его цифру прежней. */
  return stockTx(() => {
    const seen = key ? savedForm(key, p.id) : null;
    /* Новый товар эта форма уже завела — правим его, а не заводим второй */
    let id = p.id ? +p.id : (seen ? seen.id : 0);
    let next = stock;                  /* снимок для повтора этой же формы */
    if (id) {
      const from = seen ? seen.base : base;
      if (from) {
        const m = mergeStock(id, stock, from);
        payload.stock_json = JSON.stringify(m.stock);
        next = m.base;
      }
      const info = upd.run({ ...payload, id });
      /* Такого товара нет (удалён в другой вкладке, или номер выдуман
         браузером). Раньше ответ был {product:null} со статусом 200, и
         админка считала, что всё сохранилось. */
      if (!info || !info.changes) {
        throw Object.assign(new Error('Товар не найден — обновите страницу'), { status: 404 });
      }
    } else {
      id = ins.run({ ...payload, pos: nextPos() }).lastInsertRowid;
    }
    if (key) rememberForm(key, id, next);
    stockMoved = true;                 /* счётчик каталога — после COMMIT */
    return getProduct(id);
  });
}

function deleteProduct(id) {
  db.prepare('DELETE FROM products WHERE id = ?').run(id);
  try { db.prepare('DELETE FROM reviews WHERE product_id = ?').run(id); } catch (_) {}
  bumpRev();
}

/**
 * Всё, что двигает склад, — одной записью: остаток, отметка заказа «вещи за
 * ним» (orders.stock_reserved) и статус заказа (orders.js); у карточки товара
 * — нынешний остаток и сама правка (upsertProduct, посевы-правки).
 *
 * IMMEDIATE, а не просто BEGIN: во время выкатки с той же базой работает и
 * второй сервер. Обычная транзакция сперва читает, а пишет потом, и если в
 * этот миг пишет сосед, SQLite отвечает «database is locked» сразу, не
 * выжидая busy_timeout: отмена срывалась, а вещи не возвращались на склад.
 * IMMEDIATE занимает запись с самого начала, ждёт очереди до 5 секунд, и
 * прочитанное внутри остаётся верным до конца.
 *
 * Вложенных транзакций в SQLite нет: вызов изнутри уже открытой — часть той
 * же записи. Внутри только синхронный код и никаких уведомлений: пока нет
 * COMMIT, ничего ещё не случилось.
 */
let inStockTx = false;
let stockMoved = false;
function stockTx(fn) {
  if (inStockTx) return fn();
  db.exec('BEGIN IMMEDIATE');
  inStockTx = true;
  stockMoved = false;
  let out;
  try {
    out = fn();
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw e;
  } finally {
    inStockTx = false;
  }
  /* Счётчик каталога — после записи: свои сбои он глотает, а сбой посреди
     транзакции (кончилось место на диске) отменил бы её молча, и остальное
     легло бы в базу по частям. */
  if (stockMoved) bumpRev();
  return out;
}

function deductStock(items) {
  const get = db.prepare('SELECT stock_json FROM products WHERE id = ?');
  const set = db.prepare(`UPDATE products SET stock_json = ?, updated_at = datetime('now') WHERE id = ?`);
  stockTx(() => {
    for (const it of items || []) {
      /* Под заказ — шьют после оплаты, со склада ничего не уходит. Отметка
         лежит в самой строке заказа, поэтому возврат (restoreStock) её же
         и пропустит, даже если товар потом перестал быть «под заказ». */
      if (!it || it.mto) continue;
      const row = get.get(it.id);
      if (!row) continue;
      let stock = {};
      try { stock = JSON.parse(row.stock_json || '{}') || {}; } catch (_) {}
      const sz = it.size;
      if (stock[sz] == null) continue;
      stock[sz] = Math.max(0, (+stock[sz] || 0) - (+it.qty || 0));
      set.run(JSON.stringify(stock), it.id);
      stockMoved = true;
    }
  });
}

function restoreStock(items) {
  const get = db.prepare('SELECT stock_json FROM products WHERE id = ?');
  const set = db.prepare(`UPDATE products SET stock_json = ?, updated_at = datetime('now') WHERE id = ?`);
  stockTx(() => {
    for (const it of items || []) {
      if (!it || it.mto) continue;     /* под заказ — со склада и не списывали */
      const row = get.get(it.id);
      if (!row) continue;
      let stock = {};
      try { stock = JSON.parse(row.stock_json || '{}') || {}; } catch (_) {}
      const sz = it.size;
      /* Ключа не было — значит склад по этому товару не ведётся вовсе (аксессуар,
         вещь без размеров). Создать его здесь значило бы превратить безлимитный
         товар в товар с остатком «1 шт» после первой же отмены заказа. */
      if (stock[sz] == null) continue;
      stock[sz] = Math.max(0, (+stock[sz] || 0) + (+it.qty || 0));
      set.run(JSON.stringify(stock), it.id);
      stockMoved = true;
    }
  });
}

/* hidden: true — скрытый с витрины товар не помеха (заказ уже оформлен:
   поздняя оплата, возврат отменённого заказа в работу), важен лишь остаток. */
function checkStock(items, { hidden = false } = {}) {
  /* Считаем СУММУ по паре товар+размер, а не по каждой позиции отдельно:
     один размер может лежать в корзине несколькими строками (разные цвета),
     и поштучная проверка пропускала заказ на количество больше остатка. */
  const want = new Map();
  for (const it of items) {
    const key = it.id + '|' + it.size;
    want.set(key, (want.get(key) || 0) + (+it.qty || 0));
  }
  const seen = new Set();
  for (const it of items) {
    const key = it.id + '|' + it.size;
    if (seen.has(key)) continue;
    seen.add(key);
    const p = getProduct(it.id);
    if (!p || (!p.on && !hidden)) return `Нет товара: ${it.name || it.id}`;
    /* Под заказ (весь товар или «по меркам») шьют после оплаты — остаток не нужен */
    if (it.mto) continue;
    const hasStockMap = p.stock && Object.keys(p.stock).length > 0;
    /* Пустой stock = безлимит (как на витрине). Если карта есть — нет размера = 0. */
    if (!hasStockMap) continue;
    const left = p.stock[it.size] != null ? +p.stock[it.size] : 0;
    if (left < want.get(key)) return `Не хватает «${p.name}» размер ${it.size}`;
  }
  return null;
}

module.exports = {
  getRev,
  bumpRev,
  listProducts,
  setOrder,
  getProduct,
  upsertProduct,
  deleteProduct,
  stockTx,
  deductStock,
  restoreStock,
  checkStock,
  rowToProduct,
  cleanMade,
  CUSTOM_SIZE,
  MADE_DAYS
};
