/**
 * Разовое заведение товаров прямо из кода.
 *
 * Зачем это вообще. Обычно карточки заводит владелец в админке, и так и надо:
 * данные — его дело. Но иногда товар нужно поставить на витрину до того, как
 * у владельца дойдут руки, а доступа к его админскому входу у нас нет и быть
 * не должно. Тогда карточка едет тем же путём, что и код, — через выкат.
 *
 * ГЛАВНОЕ ПРАВИЛО: каждый посев применяется РОВНО ОДИН РАЗ и больше никогда.
 * Отметка о применении — отдельная запись, а не проверка наличия товара в
 * базе. Разница принципиальная: если сверяться с товарами, то владелец,
 * удаливший карточку, получит её обратно при первом же перезапуске — и не
 * поймёт, почему удалённое воскресает. С отметкой удаление окончательно, а
 * правки цены, фото и описания в админке живут своей жизнью и ничем отсюда
 * не перетираются.
 *
 * Отметки лежат в двух местах: в базе (таблица meta, ключи seed:<посев>) и
 * в data/seeded.json. Посев сделан, если он отмечен хоть где-то. База —
 * чтобы отметки ехали вместе с её копией: раньше они были только в файле, и
 * восстановленная без него база заново заводила удалённые товары и
 * сбрасывала контакты (аудит 2026-12-09, OPS-02). Файл — для прежней версии
 * кода при откате: она читает только его. Отметки из файла переносятся в
 * базу при запуске. Файл есть, но не читается — посевы не запускаются вовсе,
 * пока его не исправят или не удалят.
 *
 * Фото лежат рядом обычными файлами и на старте превращаются в data:URL —
 * ровно то, что кладёт в базу форма товара. Дальше их подхватывает media.js
 * и раздаёт по /media/p/<id>/<хеш> с обычным кэшированием.
 */
const fs = require('fs');
const path = require('path');

const dbm = require('./db');
const { readJson, writeJsonAtomic } = require('./json-file');
const { upsertProduct, getProduct, listProducts, setOrder, stockTx } = require('./products');
const { getCms, saveCms } = require('./orders');
const media = require('./media');

const MARK = path.join(dbm.DATA_DIR, 'seeded.json');
const META_PREFIX = 'seed:';
const SEED_DIR = __dirname;

/** Файл картинки → data:URL (тип — по расширению). Пустая строка, если файла нет. */
function dataUrl(rel) {
  try {
    const buf = fs.readFileSync(path.join(SEED_DIR, rel));
    const mime = /\.webp$/i.test(rel) ? 'image/webp' : /\.png$/i.test(rel) ? 'image/png' : 'image/jpeg';
    return `data:${mime};base64,` + buf.toString('base64');
  } catch (e) {
    console.warn('seed: нет файла', rel, '—', e.message);
    return '';
  }
}

/* ---- отметки ----
   db берём при каждом обращении: соединение может быть открыто заново
   (backup.js, неудачное восстановление базы). */
let metaDbFor = null;
function metaDb() {
  const d = dbm.db;
  if (metaDbFor !== d) {
    d.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');   // как в rev.js
    metaDbFor = d;
  }
  return d;
}

/** Отмеченные в базе посевы. */
function dbMarks() {
  return metaDb().prepare("SELECT k FROM meta WHERE substr(k, 1, ?) = ?")
    .all(META_PREFIX.length, META_PREFIX)
    .map((r) => String(r.k).slice(META_PREFIX.length));
}

/** Отметить посевы в базе (одной транзакцией). how — откуда отметка. */
function markInDb(keys, how) {
  if (!keys.length) return;
  const d = metaDb();
  const put = d.prepare('INSERT OR IGNORE INTO meta (k, v) VALUES (?, ?)');
  const v = JSON.stringify({ at: new Date().toISOString(), how });
  d.exec('BEGIN');
  try {
    for (const k of keys) put.run(META_PREFIX + k, v);
    d.exec('COMMIT');
  } catch (e) {
    try { d.exec('ROLLBACK'); } catch (_) {}
    throw e;
  }
}

/** Отметки в файл — целиком (json-file.js): при сбое остаётся прежний файл. */
function writeFileMarks(applied) {
  try {
    writeJsonAtomic(MARK, { applied });
    return true;
  } catch (e) {
    console.warn('seed: не смог записать seeded.json —', e.message);
    return false;
  }
}

/**
 * Отметки из обоих мест: { fromFile, fromDb } или { blocked: причина }.
 * Файл есть, но не читается — посевы не запускаем: какие из них уже
 * прошли, знает только он, а повтор вернул бы удалённое владельцем.
 */
function readMarks() {
  const f = readJson(MARK, {
    check: (j) => Array.isArray(j.applied),
    hint: 'Посевы товаров не запускаются, пока файл не исправят или не удалят: иначе вернулись бы удалённые владельцем товары.'
  });
  if (f.state === 'bad') return { blocked: 'seeded.json не читается' };
  const fromFile = f.state === 'ok' ? f.data.applied.map(String) : [];
  let fromDb;
  try {
    fromDb = dbMarks();
  } catch (e) {
    return { blocked: 'отметки в базе не читаются — ' + e.message };
  }
  return { fromFile, fromDb };
}

/** В базе уже есть товары или заказы — это не новый магазин. */
function shopHasData() {
  try {
    const r = dbm.db.prepare('SELECT EXISTS(SELECT 1 FROM products) AS p, EXISTS(SELECT 1 FROM orders) AS o').get();
    return !!(r && (r.p || r.o));
  } catch (_) {
    return true;          /* не знаем — считаем, что есть: лишний посев хуже пропущенного */
  }
}

/* --------------------------------------------------------------------------
   Сами посевы. Ключ — то, по чему считается «уже применён»; менять его нельзя,
   иначе товар заведётся второй раз.
   -------------------------------------------------------------------------- */
/** Фотографии косметички в порядке показа. */
function bagPhotos() {
  return [
    dataUrl('seed/bag/01-glavnoe.jpg'),
    dataUrl('seed/bag/02-vnutri.jpg'),
    dataUrl('seed/bag/03-razmery.jpg'),
    dataUrl('seed/bag/04-kachestvo.jpg'),
    dataUrl('seed/bag/05-korobka.jpg')
  ].filter(Boolean);
}

/* Пуховик (владелец, 2026-10-11): одна модель унисекс — две карточки, для неё
   и для него. Фото: 1 — человек в куртке (у каждой карточки свой), 2 — спереди,
   3 — сзади (общие; на них выноски, index.html PDN — по хешу этих файлов).
   Без любого из трёх кадров карточку не заводим: посев повторится при
   следующем запуске, а не застрянет с неполной галереей. */
const PUFFER_SIZES = ['XS', 'S', 'M', 'L'];
function pufferPhotos(who) {
  const p = [
    dataUrl(`seed/puhovik/01-${who}.jpg`),
    dataUrl('seed/puhovik/02-front.jpg'),
    dataUrl('seed/puhovik/03-back.jpg')
  ];
  return p.every(Boolean) ? p : [];
}
function pufferPayload(who) {
  const photos = pufferPhotos(who);
  if (!photos.length) return null;
  const her = who === 'woman';
  return {
    name: her ? 'Пуховик женский' : 'Пуховик мужской',
    sku: her ? 'LC-PUH-W' : 'LC-PUH-M',
    cat: 'Куртки',
    gender: her ? 'w' : 'm',
    price: 18999,
    old: 0,
    sizes: PUFFER_SIZES.slice(),
    stock: Object.fromEntries(PUFFER_SIZES.map((s) => [s, 99])),
    img: photos[0],
    gal: photos,
    badge: 'new',
    colors: [{ name: 'Чёрный', hex: '#111111' }],
    desc: [
      `${her ? 'Женский' : 'Мужской'} пуховик свободного кроя. Модель унисекс — одна и та же куртка для неё и для него.`,
      '',
      'Глянцевая гладкая ткань и крупные стёганые секции: куртка держит объём и тепло.',
      'Капюшон пристёгивается на кнопки, под ним — высокий воротник-стойка.',
      'Молнию закрывает ветрозащитная планка, манжеты на резинке не пускают холод.',
      'Два боковых кармана.',
      '',
      'Посадка свободная: запас под тёплые слои уже заложен — берите свой обычный размер.',
      'Замеры — в таблице размеров рядом с выбором размера.'
    ].join('\n'),
    on: true
  };
}

/* Таблица размеров пуховика — замеры владельца (скриншот, 2026-10-11; у XS
   длина 55 — так и задумано, владелец проверил). Живёт в CMS (sizeCharts),
   как таблицы из админки «Размеры», и дальше правится там же. Обе карточки
   пуховика — только в этой таблице. */
const PUFFER_CHART_ID = 1791800000000;
function pufferChart(ids) {
  return {
    id: PUFFER_CHART_ID,
    title: 'Пуховик',
    note: 'Замеры изделия в сантиметрах, в разложенном виде. Ширина по груди — от шва до шва под рукавами.',
    sizes: PUFFER_SIZES.slice(),
    rows: [
      { label: 'Длина рукава от горловины', vals: ['80', '80', '81', '82'] },
      { label: 'Длина изделия', vals: ['55', '70', '75', '80'] },
      { label: 'Ширина по груди', vals: ['60', '63', '67', '70'] }
    ],
    pids: ids
  };
}

/* Футболка шоколадная (владелец, 2026-11-29: «забыл, что есть ещё шоколадный»):
   та же модель, что чёрная (7), красная (3) и голубая (2), и те же 4 кадра —
   спереди, сбоку, спина, спина 3/4; перекрашена только футболка (Tripo, GPT
   Image 2.5). В карточке встаёт кружком рядом с остальными цветами: модель
   одна — «Футболка». Цена, размеры и остатки — как у чёрной, описание пустое,
   как у красной и голубой; дальше всё правится в админке. Без любого из
   четырёх кадров не заводим — посев повторится при следующем запуске. */
const TEE_SIZES = ['XS', 'S', 'M', 'L', 'XL'];
function teeChocPayload() {
  const photos = ['01-front', '02-side', '03-back', '04-back34']
    .map((n) => dataUrl(`seed/tee-choc/${n}.webp`));
  if (!photos.every(Boolean)) return null;
  return {
    name: 'Футболка шоколадная',
    sku: 'LC-W-CHOC',
    cat: 'Футболки',
    gender: 'w',
    genders: ['w'],
    price: 2090,
    old: 2790,
    sizes: TEE_SIZES.slice(),
    stock: Object.fromEntries(TEE_SIZES.map((s) => [s, 10])),
    img: photos[0],
    gal: photos,
    colors: [{ name: 'Шоколадный', hex: '#4a2c2a' }],
    desc: '',
    on: true
  };
}

/* Пуховик хаки и тёмно-синий (владелец, 2026-11-30: «в загрузках новые цвета
   пуховиков … поменять цвета на те что в загрузках и сделать то же
   переключение, как в футболках женских»). Та же модель, что чёрный пуховик
   (артикул 11737), и те же пять кадров на снегу: спереди, сзади, капюшон
   отстёгнут, внутренний карман, низ изнутри. Перекрашена только ткань верха
   (Tripo, GPT Image 2.5; цвет — по снимкам самих курток), подкладка
   серебристая, как у чёрного. Кружками рядом с чёрным встают сами: модель
   одна — «пуховик» (index.html, modelKey), а ракурс при смене цвета остаётся
   тем же, потому что кадры идут в том же порядке.
   Раздел, цена, размеры и описание — как у чёрного в момент посева (его нет —
   как было у него 30.11); дальше всё правится в админке. Без любого из пяти
   кадров не заводим — посев повторится при следующем запуске.
   Эти цвета — под заказ (владелец, 2026-11-30: «всегда будет готов только
   чёрный цвет, а остальные цвета придётся сначала сделать»): склад не ведётся,
   срок пошива 14 дней (PUFFER_MADE_DAYS), можно и свой размер по меркам.
   Остаток — нули: если «под заказ» в админке выключат, готовых вещей этих
   цветов на витрине не окажется, пока их не впишут. Строку про отправку за
   4–5 рабочих дней в описании чёрного меняем на срок пошива. */
const PUFFER_BLACK_SKU = '11737';
const PUFFER_LIKE_BLACK = {
  cat: 'Куртки',
  gender: 'u',
  genders: ['u'],
  price: 18990,
  old: 0,
  sizes: ['S', 'M', 'L', 'XL'],
  desc: 'Глянцевый пуховик на молнии свободного кроя, со спущенным плечом. Отстёгивающийся капюшон на кнопках с утяжкой, высокий воротник-стойка, утяжка по низу, манжеты на резинке. Два кармана спереди, внутренний карман на молнии и серебристая подкладка.'
};
const PUFFER_SHOTS = ['01-front', '02-back', '03-hood', '04-pocket', '05-hem'];
function pufferColorPayload(o) {
  const photos = PUFFER_SHOTS.map((n) => dataUrl(`seed/${o.dir}/${n}.webp`));
  if (!photos.every(Boolean)) return null;
  let black = null;
  try {
    black = (listProducts({ all: true }) || [])
      .find((p) => String(p.sku || '').trim() === PUFFER_BLACK_SKU) || null;
  } catch (_) {}
  const base = black || PUFFER_LIKE_BLACK;
  const sizes = Array.isArray(base.sizes) && base.sizes.length ? base.sizes.slice() : PUFFER_LIKE_BLACK.sizes.slice();
  return {
    name: o.name,
    sku: o.sku,
    cat: base.cat || PUFFER_LIKE_BLACK.cat,
    gender: base.gender || PUFFER_LIKE_BLACK.gender,
    genders: Array.isArray(base.genders) && base.genders.length ? base.genders.slice() : PUFFER_LIKE_BLACK.genders.slice(),
    price: +base.price || PUFFER_LIKE_BLACK.price,
    old: +base.old || 0,
    sizes,
    stock: Object.fromEntries(sizes.map((s) => [s, 0])),
    img: photos[0],
    gal: photos,
    badge: 'new',
    colors: [{ name: o.color, hex: o.hex }],
    desc: madeDesc(base.desc || PUFFER_LIKE_BLACK.desc),
    made: { mto: true, custom: true, days: PUFFER_MADE_DAYS },
    on: true
  };
}
/* Срок пошива хаки и тёмно-синего. Сначала было 7–10 дней; владелец,
   2026-12-05: «этот цвет делается под заказ и типо делается там две недели +
   отправка», на вопрос о сроке — «14 дней». Карточкам, заведённым раньше,
   срок меняет посев pufferDaysPatch ниже. */
const PUFFER_MADE_DAYS = '14';
/* «Отправка осуществляется в течение 4-5 рабочих дней» у чёрного — про готовую
   вещь; цвет под заказ сначала шьют. Нет такой строки — добавляем свою в конец. */
const MADE_LINE = `Этот цвет шьём под заказ: ${PUFFER_MADE_DAYS} дней после оплаты, затем отправляем.`;
const MADE_LINE_WAS = 'Этот цвет шьём под заказ: 7–10 дней после оплаты, затем отправляем.';
/* Карточки хаки и тёмно-синего, заведённые с прежним сроком: срок «7–10»
   меняем на новый, а вместе с ним и прежнюю строку посева в описании, если
   она там ещё стоит. Свой срок из админки не трогаем. Нечего менять — {id}:
   посев просто отмечается. */
function pufferDaysPatch(p) {
  const m = p.made || {};
  if (String(m.days || '').trim() !== '7–10') return { id: p.id };
  const out = { id: p.id, made: Object.assign({}, m, { days: PUFFER_MADE_DAYS }) };
  const d = String(p.desc || '');
  if (d.includes(MADE_LINE_WAS)) out.desc = d.replace(MADE_LINE_WAS, MADE_LINE);
  return out;
}
function madeDesc(text) {
  const t = String(text || '');
  const re = /Отправка осуществляется[^\n]*/i;
  return re.test(t) ? t.replace(re, MADE_LINE) : (t ? t.replace(/\s+$/, '') + '\n\n' + MADE_LINE : MADE_LINE);
}

/* Ещё четыре цвета пуховика — коричневый, бежевый, серый меланж и белый
   (владелец, 2026-12-10: «взять все 5 фоток черного пуховика и добавить новые
   цвета это кричневый, бежевый, серый миланж, белый»). Кадры — те же пять
   снимков чёрного, перекрашена только ткань верха (молнии, шнурки, кнопки и
   подкладка — как у чёрного); кадр совпадает с чёрным до пикселя, поэтому
   выноски к ним — те же (index.html, PDN).
   Фото — без сжатия (владелец, 2026-12-10: «вставляешь фотки в сайт без
   сжатия»): обычные 1067×1600 и большие 2730×4096 (server/hi) — WebP без
   потерь.
   Образец карточки — живая карточка хаки, такой же цвет под заказ: раздел,
   разделы витрины, цена, размеры, описание и срок пошива — как у неё в момент
   посева. Артикулы чёрного и хаки в админке с 30.11 поменяли (LC-DJ-001-…),
   поэтому ищем по обоим. Нет хаки — по чёрному (описание со строкой про
   пошив, как у хаки при посеве); нет и его — как было у чёрного 30.11. */
const PUFFER_KHAKI_SKUS = ['LC-DJ-001-KHK', '11737-KH'];
const PUFFER_BLACK_SKUS = ['LC-DJ-001-BLK', PUFFER_BLACK_SKU];
function pufferNewColorPayload(o) {
  const photos = PUFFER_SHOTS.map((n) => dataUrl(`seed/${o.dir}/${n}.webp`));
  if (!photos.every(Boolean)) return null;
  let all = [];
  try { all = listProducts({ all: true }) || []; } catch (_) {}
  const bySku = (skus) => all.find((p) => skus.includes(String(p.sku || '').trim())) || null;
  const like = bySku(PUFFER_KHAKI_SKUS);
  const base = like || bySku(PUFFER_BLACK_SKUS) || PUFFER_LIKE_BLACK;
  const sizes = Array.isArray(base.sizes) && base.sizes.length ? base.sizes.slice() : PUFFER_LIKE_BLACK.sizes.slice();
  const days = (like && like.made && String(like.made.days || '').trim()) || PUFFER_MADE_DAYS;
  return {
    name: o.name,
    sku: o.sku,
    cat: base.cat || PUFFER_LIKE_BLACK.cat,
    gender: base.gender || PUFFER_LIKE_BLACK.gender,
    genders: Array.isArray(base.genders) && base.genders.length ? base.genders.slice() : PUFFER_LIKE_BLACK.genders.slice(),
    price: +base.price || PUFFER_LIKE_BLACK.price,
    old: +base.old || 0,
    sizes,
    stock: Object.fromEntries(sizes.map((s) => [s, 0])),
    img: photos[0],
    gal: photos,
    badge: 'new',
    colors: [{ name: o.color, hex: o.hex }],
    desc: like ? String(like.desc || '') : madeDesc(base.desc || PUFFER_LIKE_BLACK.desc),
    made: { mto: true, custom: true, days },
    on: true
  };
}

/* Пуховик с мехом, чёрный (владелец, 2026-12-27: «бери 3 фотки которые тебе
   пришлю и выкладывай на сайт и пиши пуховик с мехом а подробности позже те же
   размеры что и у пуховика, делай фотки в 8к»). Кадры — ElevenLabs (Nano
   Banana 3, 8K) из его трёх фото: застёгнутый крупно, в полный рост с открытой
   молнией, сзади. На сайт без сжатия, как у прошлых пуховиков: обычные
   1067×1600 и большие 2730×4096 (server/hi) — WebP без потерь.
   Раздел, размеры, «свой размер по меркам» и советы по росту — как у чёрного
   пуховика в момент посева. Описание короткое, только то, что видно на фото:
   подробности владелец пришлёт позже.
   Название без цвета: в карточках пуховиков он встаёт под кнопку «С мехом», а
   следующие цвета с мехом свяжутся с ним кружками сами (index.html, modelOf). */
const PUFFER_FUR_SKU = 'LC-DJ-002-BLK';
/* цена и наличие — его ответ в тот же день: «9 990 ₽», «есть в наличии»;
   остаток — как у чёрного пуховика, по 99 каждого размера */
const PUFFER_FUR_PRICE = 9990;
const PUFFER_FUR_MADE = { mto: false, custom: true, days: '7–10' };
const PUFFER_FUR_STOCK = 99;
const PUFFER_SIZE_TIPS = [
  'Рекомендации по выбору размера:',
  '- Рост до 175 см — S.\n- Рост до 185 см — M.\n- Рост выше 185 см — L.\n- Рост от 190 см — XL.',
  'Рекомендации ориентировочные: подходящий размер также зависит от особенностей фигуры и желаемой свободы посадки.'
].join('\n\n');
function pufferFurPayload() {
  const photos = ['01-zastegnut', '02-speredi', '03-szadi'].map((n) => dataUrl(`seed/puhovik-meh/${n}.webp`));
  if (!photos.every(Boolean)) return null;
  let all = [];
  try { all = listProducts({ all: true }) || []; } catch (_) {}
  const base = all.find((p) => PUFFER_BLACK_SKUS.includes(String(p.sku || '').trim())) || PUFFER_LIKE_BLACK;
  const sizes = Array.isArray(base.sizes) && base.sizes.length ? base.sizes.slice() : PUFFER_LIKE_BLACK.sizes.slice();
  const tips = (String(base.desc || '').match(/Рекомендации по выбору размера:[\s\S]*?(?=\n+Рекомендации по уходу|$)/) || [])[0];
  return {
    name: 'Пуховик с мехом',
    sku: PUFFER_FUR_SKU,
    cat: base.cat || PUFFER_LIKE_BLACK.cat,
    gender: base.gender || PUFFER_LIKE_BLACK.gender,
    genders: Array.isArray(base.genders) && base.genders.length ? base.genders.slice() : PUFFER_LIKE_BLACK.genders.slice(),
    price: PUFFER_FUR_PRICE,
    old: 0,
    sizes,
    stock: Object.fromEntries(sizes.map((s) => [s, PUFFER_FUR_STOCK])),
    img: photos[0],
    gal: photos,
    badge: 'new',
    colors: [{ name: 'Чёрный', hex: '#111111' }],
    desc: [
      'Пуховик с мехом LUXE CANVAS',
      'Чёрный глянцевый пуховик с пышной меховой опушкой на капюшоне. Застёгивается на молнию под планкой, спереди два кармана, манжеты на резинке.',
      (tips || PUFFER_SIZE_TIPS).trim()
    ].join('\n\n'),
    made: Object.assign({}, PUFFER_FUR_MADE),
    on: true
  };
}
/* Ещё два фото — сама куртка без человека, спереди и сзади (владелец,
   2026-12-27: «еще сделай 2 фотки в 8к куртку вид с зади и спереди»). Это
   присланные студийные кадры в 8K (ElevenLabs, Nano Banana 3); на кадре
   спереди корпус перед этим удлинён до длины спинки («Сначала выровняй
   длину»). Размеры и сжатие — как у первых трёх. Встают в конец ленты: обложка
   и порядок прежних не меняются. Уже стоят — второй раз не добавляем. */
function pufferFurMorePhotos(p) {
  const more = ['04-kurtka-speredi', '05-kurtka-szadi'].map((n) => dataUrl(`seed/puhovik-meh/${n}.webp`));
  if (!more.every(Boolean)) return null;
  const gal = (Array.isArray(p.gal) && p.gal.length ? p.gal : [p.img]).filter(Boolean);
  return { id: p.id, gal: gal.concat(more.filter((u) => !gal.includes(u))) };
}
/* Таблица размеров — та же, что у чёрного пуховика; в каталоге — сразу за
   остальными пуховиками, а не в самом конце. Порядок не задан — не трогаем. */
function pufferFurPlace() {
  const all = listProducts({ all: true }) || [];
  const fur = all.find((p) => String(p.sku || '').trim() === PUFFER_FUR_SKU);
  if (!fur) return true;                                   // владелец удалил карточку
  const cms = getCms() || {};
  const list = (Array.isArray(cms.sizeCharts) ? cms.sizeCharts : []).filter((x) => x && typeof x === 'object');
  const has = (t, id) => (Array.isArray(t.pids) ? t.pids : []).some((x) => +x === +id);
  if (!list.some((t) => has(t, fur.id))) {                 // товар — только в одной таблице
    const black = all.find((p) => PUFFER_BLACK_SKUS.includes(String(p.sku || '').trim()));
    const t = (black && list.find((x) => has(x, black.id))) || list.find((x) => +x.id === PUFFER_OWN_CHART_ID);
    if (t) {
      cms.sizeCharts = cms.sizeCharts.map((x) => (x === t
        ? Object.assign({}, t, { pids: (Array.isArray(t.pids) ? t.pids : []).concat([+fur.id]) }) : x));
      saveCms(cms);
      media.invalidateCms();
    }
  }
  if (all.some((p) => +p.pos > 0)) {
    const ids = all.map((p) => +p.id).filter((id) => id !== +fur.id);
    const last = Math.max(-1, ...all.filter((p) => +p.id !== +fur.id && /пуховик/i.test(String(p.name || '')))
      .map((p) => ids.indexOf(+p.id)));
    if (last >= 0) {
      ids.splice(last + 1, 0, +fur.id);
      setOrder(ids);
    }
  }
  return true;
}

/* Зип-худи флис, коричневое и зелёное (владелец, 2026-12-16: два новых
   товара по снимкам с murashkina.store, на каждом кадре другое женское лицо и
   нет надписи MUR, «название тоже что и на сайте»). Кадры — ElevenLabs (Nano
   Banana 3, 8K), на сайт без сжатия, как у пуховиков: обычные 1067×1600 и
   большие 2730×4096 (server/hi), большие — WebP без потерь. Порядок кадров —
   как у Murashkina.
   Размеры там S-M и L-XL, а витрина знает только XS…XXL, поэтому S, M, L, XL.
   Цена — как у Murashkina. Вещей на складе нет, поэтому обе под заказ, срок 14
   дней. Название у обеих одно: кружки цветов связывают их между собой
   (раздел «Кофты», раздел витрины «Женщинам»). */
const ZIP_HOODIE_DAYS = '14';
const ZIP_HOODIE_SIZES = ['S', 'M', 'L', 'XL'];
function zipHoodieDesc(color) {
  return [
    'Зип-худи флис LUXE CANVAS',
    `Укороченное худи на молнии из мягкого пушистого флиса ${color}. Флис хорошо держит тепло и почти ничего не весит, поэтому в худи уютно весь день — дома, на прогулке и в дороге.`,
    'Крой свободный, со спущенным плечом. Объёмный капюшон, молния во всю длину, карманы спереди, широкая резинка по низу и манжеты на резинке: худи собирается у талии и ложится мягкими складками. Хорошо смотрится с широкими брюками, джинсами и спортивными штанами.',
    'Характеристики:',
    '- Модель: женская.\n- Посадка: свободная, укороченная.\n- Материал: флис.\n- Капюшон: объёмный.\n- Застёжка: молния во всю длину.\n- Карманы: спереди.\n- Низ и манжеты: на резинке.',
    'На модели размер S–M: рост 174 см, параметры 85-63-90.',
    'Рекомендации по уходу:',
    '- Деликатная стирка.\n- Не отбеливать.\n- Не выкручивать.\n- Не использовать барабанную сушку.\n- Сушить в естественном положении.'
  ].join('\n\n');                 /* срок пошива карточка пишет сама, из made.days */
}
function zipHoodiePayload(o) {
  const photos = Array.from({ length: o.count }, (_, i) => dataUrl(`seed/${o.dir}/${String(i + 1).padStart(2, '0')}.webp`));
  if (!photos.every(Boolean)) return null;
  const sizes = ZIP_HOODIE_SIZES.slice();
  return {
    name: 'Зип-худи флис',
    sku: o.sku,
    cat: 'Кофты',
    gender: 'w',
    genders: ['w'],
    price: 7900,
    old: 0,
    sizes,
    stock: Object.fromEntries(sizes.map((s) => [s, 0])),
    img: photos[0],
    gal: photos,
    badge: 'new',
    colors: [{ name: o.color, hex: o.hex }],
    desc: zipHoodieDesc(o.colorText),
    made: { mto: true, custom: false, days: ZIP_HOODIE_DAYS },
    on: true
  };
}


/* Описания футболок без описания — голубая, красная, шоколадная (владелец,
   2026-11-30: «для товаров которые без описания сделай им описание сам»).
   Ставятся, только если описание всё ещё пустое: своё из админки не трогаем. */
const TEE_DESC = {
  'LC-W-SKY': "Небесно-голубой — светлый и чистый цвет первого по-настоящему тёплого дня, когда куртка наконец остаётся дома. Он освежает лицо, а в паре с денимом плавно перетекает в синий.\nФутболка сидит свободно: плечо слегка спущено, широкий рукав заканчивается чуть выше локтя, вырез отделан узким рубчиком, ровный низ доходит до бедра. Ткань гладкая, немного тянется и не стесняет движений. Носите навыпуск или небрежно заправьте спереди в джинсы с высокой посадкой — так обозначится талия. А с белыми льняными брюками футболка сразу просится в отпуск.\nСостав: 95% хлопок, 5% эластан.",
  'LC-W-RED': "Красная футболка действует как алая помада: надели — и образ собран. Насыщенный, яркий оттенок заметен с другой стороны улицы, но не кричит, а просто сообщает, что у вас хорошее настроение.\nВсё внимание — цвету, а крой спокойный: свободный прямой силуэт, чуть спущенное плечо, широкий короткий рукав, узкая рубчатая горловина, длина до бедра. Полотно гладкое, без принтов и логотипов, с лёгкой упругостью благодаря эластану. С синими джинсами и кедами футболку хочется оставить навыпуск, а для вечера — заправить в чёрные брюки со стрелками.\nСостав: 95% хлопок, 5% эластан.",
  'LC-W-CHOC': "Шоколадный — это чёрный, в который добавили тепла. Глубокий тёмно-коричневый так же сдержан, но без строгости, а золотые украшения на нём смотрятся особенно красиво.\nНа ощупь — гладкий хлопок с каплей эластана, по форме — прямой и свободный силуэт: плечевой шов чуть спущен, широкий рукав не закрывает локоть, узкая горловина в рубчик аккуратно обрамляет шею. Ровный низ до бедра даёт выбор: заправьте футболку в брюки цвета сливок — получится «шоколад с молоком», или оставьте навыпуск поверх синих джинсов и добавьте замшевые ботинки.\nСостав: 95% хлопок, 5% эластан."
};
const teeDescPatch = (sku) => (p) => (String(p.desc || '').trim() ? { id: p.id } : { id: p.id, desc: TEE_DESC[sku] });

/* Бомбер: полное описание от владельца (2026-11-30), слегка вычищено —
   опечатки, двойные пробелы, обрезанная ссылка на поддержку. Своё полное
   описание из админки (с уходом за вещью) не перетираем. */
const BOMBER_SKU = '21828';
const BOMBER_DESC = "Количество ограничено\n\nБомбер V-1 — классическая модель с дутой посадкой. Курточный материал защищает от ветра и влаги, обеспечивая комфорт в любое время года. Универсальное и удобное изделие.\n\nМодификация 2025 года.\n\nСтиль, прочность и удобная посадка — создан, чтобы идти с тобой по жизни.\n\nОтправка осуществляется в течение 1-3 рабочих дней. После оформления заказа - вы получите на почту письмо с подробной информацией о заказе и трек-кодом для отслеживания.\n\nДля подробной консультации по размеру или времени доставки - напишите нам в поддержку.\n\nОписание\n\nсезон: все сезоны\nтемпературный режим: от -15 до +10\n\nсостав:\nвнешняя часть: мембранный материал в основе nylon + pe\nутеплитель до -15\nподклад: 100% пэ\n\nдля парней ростом до 175-180 см - размер M\nдля парней ростом от 175 см до 185 - размер L\nдля парней ростом от 185 см - размер XL/XXL\n*рекомендованный размер может отличаться в зависимости от объема тела и желаемой посадки.\n**чтобы проконсультироваться по размеру - напишите нам в личные сообщения\n\nрекомендации по уходу:\n\nделикатная стирка\nне отбеливать/ не выкручивать/ не применять барабанную сушку\nсушить в естественном положении";
/* Таблица размеров бомбера (заведена в админке): у L рукав с плечом — 66,
   а не 68 (скриншот владельца, 2026-11-30). */
const BOMBER_CHART_ID = 1791561829002;

/* Таблица размеров футболок — замеры с сайта поставщика, «на все футболки»
   (владелец, 2026-11-30). Ставится всем футболкам, у которых таблицы ещё нет;
   XL и XXL в исходной таблице нет. Дальше правится в админке → «Размеры». */
const TEE_CHART_ID = 1796600000000;
function teeChart(ids) {
  return {
    id: TEE_CHART_ID,
    title: 'Футболки',
    note: 'Замеры изделия в сантиметрах, в разложенном виде. Ширина по груди — от шва до шва под рукавами, рукав — от горловины по плечу.',
    sizes: ['XS', 'S', 'M', 'L'],
    rows: [
      { label: 'Ширина по груди', vals: ['61', '62', '66', '70'] },
      { label: 'Длина изделия', vals: ['68', '71', '75', '80'] },
      { label: 'Длина рукава от горловины', vals: ['44', '44', '49', '49'] }
    ],
    pids: ids
  };
}

/* Таблица размеров женской футболки — эскиз мамы владельца (2026-12-10:
   «сначала рисунок футболки со всеми пометками… и потом уже ниже идёт сама
   таблица»): над таблицей схема футболки, у линий номера, те же номера —
   слева в строках. 1 — длина по переду 59 / 61, 2 — полуобхват 49 / 51.
   Третья линия эскиза (от горловины по плечу до края рукава) нарисована
   без названия и цифр — этот посев её не ставит; её ставит следующий,
   'futbolka-zhenskaya-plecho-rukav-2026-12': строки «Длина плеча» (плечо)
   и «Длина рукава» (рукав) без цифр — цифры впишут в админке → «Размеры».
   Женские футболки переезжают сюда из общей «Футболки»
   (оверсайз остаются там); футболку, которую владелец сам положил в другую
   таблицу, не трогаем. */
const WOMEN_TEE_CHART_ID = 1797000000000;
function womenTeeChart(ids) {
  return {
    id: WOMEN_TEE_CHART_ID,
    title: 'Футболка женская',
    note: '',
    sizes: ['S', 'M'],
    rows: [
      { label: 'Длина по переду', vals: ['59', '61'], line: 'len' },
      { label: 'Полуобхват', vals: ['49', '51'], line: 'chest' }
    ],
    pids: ids,
    scheme: 'tee'
  };
}
/* Плечо и рукав на её схеме — пометки владельца на скриншоте таблицы
   (2026-12-10): стрелка вдоль рукава от плечевого шва до края и «ещё одна
   стрелочка» — вдоль плеча от горловины до шва, вместо цифр «?». Строки
   встают без цифр (в таблице прочерк) — их впишут в админке → «Размеры». */
const WOMEN_TEE_MORE_ROWS = [
  { label: 'Длина плеча', line: 'shoulder' },
  { label: 'Длина рукава', line: 'arm' }
];

/* Схемы у таблиц курток и кофт (владелец, 2026-12-16: «нам такую же надо
   сделать под пуховик, бомбер и кофту»). Таблицу пуховиков владелец завёл
   сам в админке и поставил ей схему футболки — другой тогда не было:
   меняем на схему пуховика, строки, линии и цифры те же. */
const PUFFER_OWN_CHART_ID = 1797170289765;
/* У худи на молнии («кофта») таблицы не было: ставим её со схемой худи и
   теми же строками, что у пуховиков, — «Обхват груди», «Длина изделия»,
   «Плечо и рукав» — без цифр. Пока цифр нет, покупатель таблицу не видит
   (szFilled в index.html), в админке → «Размеры» она помечена «Цифр пока
   нет»: цифры впишет владелец. */
const HOODIE_CHART_ID = 1797300000000;
function hoodieChart(ids, sizes) {
  const blank = () => sizes.map(() => '');
  return {
    id: HOODIE_CHART_ID,
    title: 'Худи на молнии',
    note: '',
    sizes,
    rows: [
      { label: 'Обхват груди', vals: blank(), line: 'chest' },
      { label: 'Длина изделия', vals: blank(), line: 'len' },
      { label: 'Плечо и рукав', vals: blank(), line: 'sleeve' }
    ],
    pids: ids,
    scheme: 'hoodie'
  };
}

/* Бомберу — схема бомбера (рисунок владелец выбрал 2026-12-16: «бомбер
   норм последний»). Таблицу бомбера владелец завёл сам: «А (полуобхват)»,
   «В (Длина по спинке)», «С (рукав с плечом)». Линии строкам — по
   названиям, как подсказывает админка (szGuessLine в index.html):
   полуобхват — грудь, длина по спинке — длина, рукав с плечом — плечо и
   рукав. Цифры и названия строк не трогаем; схему, уже выбранную в
   админке, тоже. */
function jacketLine(label) {
  const s = String(label || '').toLowerCase().replace(/ё/g, 'е');
  if (/рукав/.test(s)) {
    if (/горл|ворот|шеи|рукав\S*\s+с\s+плеч|плеч\S*\s+и\s+рукав/.test(s)) return 'sleeve';
    return /ширин|обхват|бицеп|пройм|манжет|край|низ|спинк|реглан/.test(s) ? '' : 'arm';
  }
  if (/плеч/.test(s)) return '';
  if (/груд|обхват/.test(s) && !/тали|бедр|бедер|шеи|горлов|ворот|манжет|бицеп|запяст|голов/.test(s)) return 'chest';
  if (/длин/.test(s)) return 'len';
  return '';
}

/* Телефон и почта магазина (владелец, 2026-11-30: «измени телефон магазина
   для связи и также почту»). Те же — в реквизитах для документов. */
const SHOP_PHONE = '+7 (993) 522-93-94';
const SHOP_EMAIL = 'luxecanvas@mail.ru';

const SEEDS = [
  {
    key: 'bag-treeza-2026-09',
    title: 'косметичка-чехол TREEZA',
    sku: 'LC-BAG-TREEZA',
    build: () => {
      const photos = bagPhotos();
      /* Без фотографий карточку не заводим: пустая плитка на витрине хуже,
         чем отсутствующая. */
      if (!photos.length) return null;
      return {
        name: 'Косметичка-чехол',
        sku: 'LC-BAG-TREEZA',
        cat: 'Аксессуары',
        gender: 'u',
        price: 1290,
        old: 0,
        /* Размеров у неё не бывает — витрина такой товар понимает: подставляет
           служебный ONESIZE и нигде его не показывает. */
        sizes: [],
        stock: {},
        img: photos[0],
        gal: photos,
        desc: [
          'Чехол для стайлера и фена. Держит форму и не мнётся в сумке.',
          '',
          'Плотная джинсовая ткань, хлопковый подклад — не зацепляется.',
          'Внутри два глубоких кармана для насадок, стенки с уплотнителем.',
          'Крупная «собачка» на молнии — открывается одной рукой.',
          '',
          'Размеры: 31 × 13 × 13 см.'
        ].join('\n'),
        on: true
      };
    }
  },
  {
    /* Съёмка пришла в 3:4, а витрина показывает фото в рамке 2:3 и режет
       лишнее по бокам: у инфографики обрывался текст — «13 см» теряло букву,
       «для насадок» обрезалось, у коробки срезало края. Кадры дополнены до
       2:3 полями цвета студийного фона, у одного сняты впечатанные чёрные
       поля. Меняем только фотографии: название, цена и описание — дело
       владельца, их не трогаем. */
    key: 'bag-treeza-photos-2x3',
    title: 'фото косметички под рамку витрины',
    sku: 'LC-BAG-TREEZA',
    patch: (p) => {
      const photos = bagPhotos();
      if (!photos.length) return null;
      return { id: p.id, img: photos[0], gal: photos };
    }
  },
  {
    key: 'tee-choc-2026-11',
    title: 'футболка шоколадная',
    sku: 'LC-W-CHOC',
    build: teeChocPayload
  },
  {
    key: 'puhovik-khaki-2026-11',
    title: 'пуховик хаки',
    sku: '11737-KH',
    build: () => pufferColorPayload({
      dir: 'puhovik-khaki', name: 'Пуховик хаки', sku: '11737-KH', color: 'Хаки', hex: '#756c60'
    })
  },
  {
    key: 'puhovik-navy-2026-11',
    title: 'пуховик тёмно-синий',
    sku: '11737-NV',
    build: () => pufferColorPayload({
      dir: 'puhovik-navy', name: 'Тёмно-синий пуховик', sku: '11737-NV', color: 'Тёмно-синий', hex: '#465679'
    })
  },
  {
    /* Чёрный — со склада, как раньше (кончился размер — «нет в наличии»), но
       сшить по меркам можно и его (владелец, 2026-11-30: «можно сделать размер
       на заказ»). Выключается в админке, в карточке товара. */
    key: 'puhovik-black-own-size-2026-11',
    title: 'чёрный пуховик: свой размер по меркам',
    sku: PUFFER_BLACK_SKU,
    patch: (p) => ({
      id: p.id,
      made: Object.assign({}, p.made || {}, { custom: true, days: (p.made && p.made.days) || '7–10' })
    })
  },
  {
    key: 'puhovik-khaki-14-dney-2026-12',
    title: 'пуховик хаки: срок пошива 14 дней',
    sku: '11737-KH',
    patch: pufferDaysPatch
  },
  {
    key: 'puhovik-navy-14-dney-2026-12',
    title: 'пуховик тёмно-синий: срок пошива 14 дней',
    sku: '11737-NV',
    patch: pufferDaysPatch
  },
  {
    key: 'puhovik-brown-2026-12',
    title: 'пуховик коричневый',
    sku: 'LC-DJ-001-BRN',
    build: () => pufferNewColorPayload({
      dir: 'puhovik-brown', name: 'Коричневый пуховик', sku: 'LC-DJ-001-BRN', color: 'Коричневый', hex: '#4a352b'
    })
  },
  {
    key: 'puhovik-beige-2026-12',
    title: 'пуховик бежевый',
    sku: 'LC-DJ-001-BEG',
    build: () => pufferNewColorPayload({
      dir: 'puhovik-beige', name: 'Бежевый пуховик', sku: 'LC-DJ-001-BEG', color: 'Бежевый', hex: '#b9a78c'
    })
  },
  {
    key: 'puhovik-grey-2026-12',
    title: 'пуховик серый меланж',
    sku: 'LC-DJ-001-GRM',
    build: () => pufferNewColorPayload({
      dir: 'puhovik-grey', name: 'Пуховик серый меланж', sku: 'LC-DJ-001-GRM', color: 'Серый меланж', hex: '#9e9e9c'
    })
  },
  {
    key: 'puhovik-white-2026-12',
    title: 'пуховик белый',
    sku: 'LC-DJ-001-WHT',
    build: () => pufferNewColorPayload({
      dir: 'puhovik-white', name: 'Белый пуховик', sku: 'LC-DJ-001-WHT', color: 'Белый', hex: '#ebe8e2'
    })
  },
  {
    key: 'zip-hudi-flis-brown-2026-12',
    title: 'зип-худи флис коричневое',
    sku: 'LC-SW-002-BRN',
    build: () => zipHoodiePayload({
      dir: 'zip-hudi-brown', count: 9, sku: 'LC-SW-002-BRN',
      color: 'Коричневый', hex: '#3f281f', colorText: 'насыщенного шоколадного цвета'
    })
  },
  {
    key: 'zip-hudi-flis-green-2026-12',
    title: 'зип-худи флис зелёное',
    sku: 'LC-SW-002-GRN',
    build: () => zipHoodiePayload({
      dir: 'zip-hudi-green', count: 7, sku: 'LC-SW-002-GRN',
      color: 'Зелёный', hex: '#4a4f30', colorText: 'глубокого оливково-зелёного цвета'
    })
  },
  {
    key: 'puhovik-meh-2026-12',
    title: 'пуховик с мехом чёрный',
    sku: PUFFER_FUR_SKU,
    build: () => pufferFurPayload()
  },
  {
    key: 'puhovik-meh-mesto-2026-12',
    title: 'пуховик с мехом — в таблицу размеров пуховиков и рядом с ними в каталоге',
    after: ['puhovik-meh-2026-12'],
    step: () => pufferFurPlace()
  },
  {
    key: 'puhovik-meh-foto-2026-12',
    title: 'пуховик с мехом: ещё два фото, куртка спереди и сзади',
    sku: PUFFER_FUR_SKU,
    patch: pufferFurMorePhotos
  },
  {
    key: 'puhovik-w-2026-10',
    title: 'пуховик женский',
    sku: 'LC-PUH-W',
    build: () => pufferPayload('woman')
  },
  {
    key: 'puhovik-m-2026-10',
    title: 'пуховик мужской',
    sku: 'LC-PUH-M',
    build: () => pufferPayload('man')
  },
  {
    /* Шаг, а не карточка: ставится после обеих карточек, когда их номера уже
       известны. Пока хоть одна из них не заведена — ждём следующего запуска. */
    key: 'puhovik-razmery-2026-10',
    title: 'таблица размеров пуховика',
    after: ['puhovik-w-2026-10', 'puhovik-m-2026-10'],
    step: () => {
      const all = listProducts({ all: true }) || [];
      const ids = ['LC-PUH-W', 'LC-PUH-M']
        .map((s) => (all.find((p) => String(p.sku || '').trim() === s) || {}).id)
        .filter(Boolean);
      if (!ids.length) return false;
      const cms = getCms() || {};
      /* Уже стоит (своя таблица или эти карточки уже в какой-то таблице) —
         значит, шаг когда-то прошёл, а отметка потерялась. Правки владельца
         в «Размерах» не перетираем: просто отмечаем. */
      const prev = Array.isArray(cms.sizeCharts) ? cms.sizeCharts : [];
      if (prev.some((t) => t && (+t.id === PUFFER_CHART_ID
        || (Array.isArray(t.pids) && t.pids.some((id) => ids.includes(+id)))))) return true;
      const charts = prev.filter((t) => t && t.id !== PUFFER_CHART_ID);
      /* товар — не больше чем в одной таблице: из чужих эти карточки убираем */
      charts.forEach((t) => {
        if (Array.isArray(t.pids)) t.pids = t.pids.filter((id) => !ids.includes(+id));
      });
      charts.unshift(pufferChart(ids));
      cms.sizeCharts = charts;
      saveCms(cms);
      media.invalidateCms();
      return true;
    }
  },
  {
    key: 'tee-sky-opisanie-2026-11',
    title: 'описание голубой футболки',
    sku: 'LC-W-SKY',
    patch: teeDescPatch('LC-W-SKY')
  },
  {
    key: 'tee-red-opisanie-2026-11',
    title: 'описание красной футболки',
    sku: 'LC-W-RED',
    patch: teeDescPatch('LC-W-RED')
  },
  {
    key: 'tee-choc-opisanie-2026-11',
    title: 'описание шоколадной футболки',
    sku: 'LC-W-CHOC',
    patch: teeDescPatch('LC-W-CHOC')
  },
  {
    key: 'bomber-opisanie-2026-11',
    title: 'описание бомбера',
    sku: BOMBER_SKU,
    patch: (p) => (/рекомендации по уходу/i.test(String(p.desc || '')) ? { id: p.id } : { id: p.id, desc: BOMBER_DESC })
  },
  {
    key: 'bomber-razmery-2026-11',
    title: 'таблица размеров бомбера: рукав у L',
    step: () => {
      const cms = getCms() || {};
      const charts = Array.isArray(cms.sizeCharts) ? cms.sizeCharts : [];
      const bomber = (listProducts({ all: true }) || []).find((p) => String(p.sku || '').trim() === BOMBER_SKU);
      const t = charts.find((x) => x && +x.id === BOMBER_CHART_ID)
        || (bomber && charts.find((x) => x && Array.isArray(x.pids) && x.pids.includes(+bomber.id)));
      const col = t ? (t.sizes || []).indexOf('L') : -1;
      const row = t && (t.rows || []).find((r) => r && /рукав/i.test(String(r.label || '')));
      /* нет таблицы, колонки или строки — владелец переделал, править нечего;
         стоит не 68 — уже поправлено руками */
      if (col < 0 || !row || !Array.isArray(row.vals) || String(row.vals[col] || '').trim() !== '68') return true;
      row.vals[col] = '66';
      saveCms(cms);
      media.invalidateCms();
      return true;
    }
  },
  {
    key: 'futbolki-razmery-2026-11',
    title: 'таблица размеров футболок',
    after: ['tee-choc-2026-11'],
    step: () => {
      const cms = getCms() || {};
      const prev = Array.isArray(cms.sizeCharts) ? cms.sizeCharts : [];
      if (prev.some((t) => t && +t.id === TEE_CHART_ID)) return true;
      /* товар бывает только в одной таблице: у кого уже есть своя — не трогаем */
      const taken = new Set();
      prev.forEach((t) => (t && Array.isArray(t.pids) ? t.pids : []).forEach((id) => taken.add(+id)));
      const ids = (listProducts({ all: true }) || [])
        .filter((p) => /футболк/i.test(String(p.cat || '')) && !taken.has(+p.id))
        .map((p) => +p.id);
      if (!ids.length) return true;
      cms.sizeCharts = prev.concat([teeChart(ids)]);
      saveCms(cms);
      media.invalidateCms();
      return true;
    }
  },
  {
    key: 'futbolka-zhenskaya-razmery-2026-12',
    title: 'таблица размеров женской футболки со схемой',
    after: ['futbolki-razmery-2026-11'],
    step: () => {
      const cms = getCms() || {};
      const prev = (Array.isArray(cms.sizeCharts) ? cms.sizeCharts : []).filter((t) => t && typeof t === 'object');
      /* уже стоит (шаг прошёл, а отметка потерялась, или владелец завёл свою) —
         правки в «Размерах» не перетираем */
      if (prev.some((t) => +t.id === WOMEN_TEE_CHART_ID || /футболка\s+женская/i.test(String(t.title || '')))) return true;
      if (prev.length >= 40) return true;               // больше таблиц сервер не хранит (SZ_LIMITS.charts)
      /* футболка в чужой таблице (не в общей «Футболки») — выбор владельца */
      const own = new Set();
      prev.forEach((t) => {
        if (+t.id !== TEE_CHART_ID && Array.isArray(t.pids)) t.pids.forEach((id) => own.add(+id));
      });
      const ids = (listProducts({ all: true }) || [])
        .filter((p) => /футболк/i.test(String(p.cat || '')) && p.gender === 'w' && !own.has(+p.id))
        .map((p) => +p.id);
      if (!ids.length) return true;
      /* товар — только в одной таблице: из общей «Футболки» эти убираем */
      cms.sizeCharts = prev.map((t) => (Array.isArray(t.pids)
        ? Object.assign({}, t, { pids: t.pids.filter((id) => !ids.includes(+id)) }) : t))
        .concat([womenTeeChart(ids)]);
      saveCms(cms);
      media.invalidateCms();
      return true;
    }
  },
  {
    key: 'futbolka-zhenskaya-plecho-rukav-2026-12',
    title: 'плечо и рукав на схеме женской футболки',
    after: ['futbolka-zhenskaya-razmery-2026-12'],
    step: () => {
      const cms = getCms() || {};
      const list = Array.isArray(cms.sizeCharts) ? cms.sizeCharts : [];
      const t = list.find((x) => x && typeof x === 'object' && +x.id === WOMEN_TEE_CHART_ID);
      /* таблицу удалили или схему с неё сняли — решение владельца, не навязываем */
      if (!t || t.scheme !== 'tee' || !Array.isArray(t.rows)) return true;
      const norm = (s) => String(s || '').trim().toLowerCase().replace(/ё/g, 'е');
      const rows = t.rows.filter((r) => r && typeof r === 'object').map((r) => Object.assign({}, r));
      const usedLine = new Set(rows.map((r) => r.line).filter(Boolean));
      let changed = false;
      WOMEN_TEE_MORE_ROWS.forEach((m) => {
        if (usedLine.has(m.line)) return;                        // линия уже у какой-то строки
        const same = rows.find((r) => norm(r.label) === norm(m.label));
        if (same) {                                               // строку завели сами — даём ей линию
          if (!same.line) { same.line = m.line; usedLine.add(m.line); changed = true; }
          return;
        }
        if (rows.length >= 16) return;                           // больше строк сервер не хранит (SZ_LIMITS.rows)
        rows.push({ label: m.label, vals: (Array.isArray(t.sizes) ? t.sizes : []).map(() => ''), line: m.line });
        usedLine.add(m.line);
        changed = true;
      });
      if (!changed) return true;
      cms.sizeCharts = list.map((x) => (x === t ? Object.assign({}, t, { rows }) : x));
      saveCms(cms);
      media.invalidateCms();
      return true;
    }
  },
  {
    key: 'puhovik-skhema-2026-12',
    title: 'схема пуховика в таблице размеров пуховиков',
    step: () => {
      const cms = getCms() || {};
      const list = (Array.isArray(cms.sizeCharts) ? cms.sizeCharts : []).filter((x) => x && typeof x === 'object');
      const all = listProducts({ all: true }) || [];
      const puffer = new Set(all.filter((p) => /пуховик/i.test(String(p.name || '')) || /^LC-PUH/i.test(String(p.sku || ''))).map((p) => +p.id));
      const tee = new Set(all.filter((p) => /футболк/i.test(String(p.cat || ''))).map((p) => +p.id));
      const pids = (x) => (Array.isArray(x.pids) ? x.pids.map((id) => +id) : []);
      /* своя таблица владельца — или, если её пересоздали, таблица со схемой
         футболки, в которой лежат пуховики и нет футболок */
      const t = list.find((x) => +x.id === PUFFER_OWN_CHART_ID && pids(x).some((id) => puffer.has(id)))
        || list.find((x) => x.scheme === 'tee' && pids(x).some((id) => puffer.has(id)) && !pids(x).some((id) => tee.has(id)));
      /* таблицу удалили, схему сменили или сняли — решение владельца, не навязываем */
      if (!t || t.scheme !== 'tee') return true;
      cms.sizeCharts = (cms.sizeCharts || []).map((x) => (x === t ? Object.assign({}, t, { scheme: 'puffer' }) : x));
      saveCms(cms);
      media.invalidateCms();
      return true;
    }
  },
  {
    key: 'hudi-tablica-2026-12',
    title: 'таблица размеров худи на молнии со схемой, без цифр',
    step: () => {
      const cms = getCms() || {};
      const prev = (Array.isArray(cms.sizeCharts) ? cms.sizeCharts : []).filter((t) => t && typeof t === 'object');
      if (prev.some((t) => +t.id === HOODIE_CHART_ID)) return true;
      if (prev.length >= 40) return true;               // больше таблиц сервер не хранит (SZ_LIMITS.charts)
      /* товар — только в одной таблице: худи, которое владелец уже положил в свою, не трогаем */
      const taken = new Set();
      prev.forEach((t) => (Array.isArray(t.pids) ? t.pids : []).forEach((id) => taken.add(+id)));
      const hoodies = (listProducts({ all: true }) || [])
        .filter((p) => /^худи\s+на\s+молни/i.test(String(p.name || '').trim()) && !taken.has(+p.id));
      if (!hoodies.length) return true;
      const sizes = (Array.isArray(hoodies[0].sizes) ? hoodies[0].sizes : [])
        .map((z) => String(z || '').trim().slice(0, 12)).filter(Boolean).slice(0, 12);
      cms.sizeCharts = prev.concat([hoodieChart(hoodies.map((p) => +p.id), sizes.length ? sizes : ['S', 'M', 'L', 'XL'])]);
      saveCms(cms);
      media.invalidateCms();
      return true;
    }
  },
  {
    key: 'bomber-skhema-2026-12',
    title: 'схема бомбера в таблице размеров бомбера',
    step: () => {
      const cms = getCms() || {};
      const list = (Array.isArray(cms.sizeCharts) ? cms.sizeCharts : []).filter((x) => x && typeof x === 'object');
      const bomber = (listProducts({ all: true }) || []).find((p) => String(p.sku || '').trim() === BOMBER_SKU);
      const t = list.find((x) => +x.id === BOMBER_CHART_ID)
        || (bomber && list.find((x) => Array.isArray(x.pids) && x.pids.map((id) => +id).includes(+bomber.id)));
      /* таблицы нет или схему уже выбрали в админке — не трогаем */
      if (!t || t.scheme || !Array.isArray(t.rows)) return true;
      const used = new Set();
      const rows = t.rows.map((r) => {
        if (!r || typeof r !== 'object') return r;
        const o = Object.assign({}, r);
        delete o.line;
        const k = jacketLine(o.label);
        if (k && !used.has(k)) { used.add(k); o.line = k; }
        return o;
      });
      if (!used.size) return true;
      cms.sizeCharts = (cms.sizeCharts || []).map((x) => (x === t ? Object.assign({}, t, { scheme: 'bomber', rows }) : x));
      saveCms(cms);
      media.invalidateCms();
      return true;
    }
  },
  {
    key: 'kontakty-2026-11',
    title: 'телефон и почта магазина',
    step: () => {
      const cms = getCms() || {};
      cms.contacts = Object.assign({}, cms.contacts || {}, { phone: SHOP_PHONE, email: SHOP_EMAIL });
      cms.legal = Object.assign({}, cms.legal || {}, { phone: SHOP_PHONE, email: SHOP_EMAIL });
      saveCms(cms);
      media.invalidateCms();
      return true;
    }
  }
];

/**
 * Применить непринятые посевы. Ничего не бросает: упавший посев не должен
 * мешать магазину подняться.
 */
function run() {
  const marks = readMarks();
  if (marks.blocked) {
    console.warn(`Посевы товаров пропущены: ${marks.blocked}.`);
    return [];
  }
  const { fromFile, fromDb } = marks;
  const applied = [...new Set([...fromFile, ...fromDb])];

  /* Отметки из файла — в базу: дальше они едут вместе с её копиями. */
  const toDb = fromFile.filter((k) => !fromDb.includes(k));
  if (toDb.length) {
    try {
      markInDb(toDb, 'seeded.json');
      console.log(`Посевы: отметки из seeded.json перенесены в базу (${toDb.length})`);
    } catch (e) {
      console.warn('Посевы: отметки в базу не перенеслись —', e.message);
    }
  }

  /* Отметок нет нигде, а товары или заказы в базе есть. Значит, это не
     новый магазин, а база без своих отметок — например, копия, сделанная
     до того, как они стали храниться в базе, и восстановленная без
     seeded.json. Какие посевы в ней уже прошли, не узнать, а повтор вернул
     бы удалённые товары и прежние контакты. Считаем сделанными все. */
  if (!applied.length && shopHasData()) {
    const all = SEEDS.map((s) => s.key);
    try {
      markInDb(all, 'assumed');
    } catch (e) {
      console.warn('Посевы товаров пропущены: отметки в базу не записались —', e.message);
      return [];
    }
    writeFileMarks(all);
    console.warn('Посевы товаров: в базе уже есть товары или заказы, а отметок посевов нет ни в базе, ни в seeded.json. ' +
      'Все посевы считаю сделанными и ничего не завожу, чтобы не вернуть удалённое.');
    return [];
  }

  /* Отметки, которых нет в файле (или файла нет), — дописываем: прежняя
     версия кода при откате читает только его. */
  if (fromDb.some((k) => !fromFile.includes(k))) writeFileMarks(applied);

  const done = [];
  /* Отметка — сразу после посева, в базу и в файл: упади запуск на
     следующем, сделанный уже не повторится. */
  const mark = (key) => {
    applied.push(key);
    done.push(key);
    try { markInDb([key], 'run'); } catch (e) { console.warn('seed: отметка в базу не записалась —', e.message); }
    writeFileMarks(applied);
  };

  for (const seed of SEEDS) {
    if (applied.includes(seed.key)) continue;

    /* Шаг без своей карточки (например, таблица размеров для заведённых выше):
       ждёт посевы из after, отметку ставит, только когда сделал своё. */
    if (seed.step) {
      if ((seed.after || []).some((k) => !applied.includes(k))) continue;
      try {
        if (seed.step()) {
          console.log(`Посев «${seed.title}»: готово`);
          mark(seed.key);
        } else {
          console.warn(`Посев «${seed.title}»: пока не к чему применить, пропускаю`);
        }
      } catch (e) {
        console.warn(`Посев «${seed.title}» не удался —`, e.message);
      }
      continue;
    }

    /* Подстраховка от повторного заведения, если отметка потерялась, а товар
       на месте: одинаковый артикул — почти наверняка он и есть. */
    let already = false;
    if (!seed.patch) {
      try {
        already = (listProducts({ all: true }) || []).some(
          (p) => String(p.sku || '').trim() === seed.sku
        );
      } catch (_) {}
    }

    try {
      if (seed.patch) {
        /* Правка существующей карточки. Нет её — значит владелец удалил;
           навязывать нечего, отмечаем как отработанный и идём дальше. */
        const cur = (listProducts({ all: true }) || [])
          .find((p) => String(p.sku || '').trim() === seed.sku);
        if (!cur) {
          console.log(`Посев «${seed.title}»: карточки нет, править нечего`);
        } else {
          const patch = seed.patch(cur);
          if (!patch) {
            console.warn(`Посев «${seed.title}»: нечем править, пропускаю`);
            continue;        /* отметку не ставим — попробуем в следующий раз */
          }
          /* Фото и текст готовы, а саму карточку перечитываем в той же записи,
             в которой пишем: на выкатке ещё работает прежний сервер, и пока
             посев готовился, там могли купить вещь или поправить цену. */
          stockTx(() => upsertProduct({ ...cur, ...getProduct(cur.id), ...patch }));
          console.log(`Посев «${seed.title}»: карточка #${cur.id} обновлена`);
        }
      } else if (already) {
        console.log(`Посев «${seed.title}»: уже есть в каталоге, пропускаю`);
      } else {
        const payload = seed.build();
        if (!payload) {
          console.warn(`Посев «${seed.title}»: нечего заводить, пропускаю`);
          continue;          /* отметку не ставим — попробуем в следующий раз */
        }
        const product = upsertProduct(payload);
        console.log(`Посев «${seed.title}»: карточка #${product.id} заведена`);
      }
      mark(seed.key);
    } catch (e) {
      console.warn(`Посев «${seed.title}» не удался —`, e.message);
    }
  }

  return done;
}

module.exports = { run, MARK };
