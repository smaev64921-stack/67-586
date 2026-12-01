/**
 * Разовая замена фото товаров партией из репозитория.
 *
 * Зачем. Фото товаров лежат в БД строками base64, и поменять их можно только
 * через админку — то есть руками владельца. Когда снимков много и все они
 * уже подготовлены (перерезаны, перекрашены), удобнее положить файлы в
 * server/photo-swap/<партия>/ и дать серверу заменить их при запуске.
 *
 * Как устроено. Файл называется <id товара>-<хеш>.<ext>, где хеш — тот, что
 * стоит в адресе /media/p/<id>/<хеш> у снимка, который этот файл заменяет
 * (media.hashOf исходной data-строки). Меняем только снимок, который в базе
 * ровно тот же, что был при подготовке: владелец успел поставить другое
 * фото — его не трогаем и пишем об этом в лог. Перед первой заменой — копия
 * базы (backupSqlite). Партия отмечается в meta и второй раз не запускается,
 * даже если владелец потом вернёт прежний снимок руками.
 *
 * Слайды главной хранятся в CMS ссылками на файлы /home/…: их меняет
 * cms.json партии — {"slides": {"старый адрес": "новый адрес"}}.
 *
 * Откат. В <партия>/was/ лежат прежние снимки под именами <id>-<новый хеш>:
 * скопировать их в новую папку-партию — и они вернутся тем же путём (для
 * слайдов — cms.json с обратными парами; прежние файлы в public/home/ целы).
 *
 * Партии:
 *   2026-10-03-jeans — снимки, где сильно видно джинсы, перерезаны так, что
 *   под футболкой осталась узкая полоска (тот же кадр и цвет, резались из
 *   полноразмерных исходников): 15 фото товаров и пять слайдов главной
 *   (/home/hero-0N.webp → /home/hero-1N.webp).
 *   2026-10-06-bomber-inside — третье фото бомбера (id 11, «внутри»): новый
 *   снимок владельца, вырезан с чёрного фона на студийный фон, как остальные.
 *   2026-11-28-tee-colors — футболки 7 (чёрная), 3 (красная) и 2 (голубая):
 *   у всех трёх одни и те же 4 кадра чёрной (спереди, сбоку, спина, спина
 *   3/4; на спине волосы убраны назад), перекрашенные под цвет, так что при
 *   смене цвета в карточке меняется только футболка. Прежние красные и
 *   голубые снимки — в was/.
 *   2026-11-28-tee-colors-spot — голубая (id 2), спина 3/4: убрано тёмное
 *   пятнышко на плече и светлая полоса от пряди. Имя нарочно сортируется
 *   после tee-colors: партии идут по порядку имён, а этот снимок — её же.
 *   2026-11-28-puhovik-sneg — чёрный пуховик (id 15): все 5 снимков на снегу,
 *   как на маркетплейсах. Куртка на тех же местах, что на студийных снимках
 *   (выноски в index.html переходят по новым хешам). На крупных планах
 *   подкладка — пиксели прежнего снимка, заменён только фон. Студийные — в was/.
 *   2026-11-29-tee-edges — голубая (id 2) и красная (id 3), все 4 снимка:
 *   поправлены места, которые обвёл владелец, — края футболки у подола и рук
 *   (светлая бахрома, рваная кромка, светлая щель у руки), волосы поверх
 *   плеча на спине 3/4 и сбоку, ободок у локтя. Остальное в кадре не
 *   менялось. Прежние снимки — в was/.
 *   2026-11-29-tee-gpt — голубая (id 2) и красная (id 3), все 4 снимка заново:
 *   ChatGPT перекрасил футболку на чёрных кадрах целиком, без вклейки по
 *   маске, поэтому края, подол и волосы поверх ткани натуральные. Широкий
 *   кадр спереди — кроп 2:3 из ChatGPT, по бокам фон чёрного кадра в тон.
 *   Прежние снимки (с подчищенными краями) — в was/.
 *   2026-11-29-puhovik-knopki — чёрный пуховик (id 15), снимок спереди: кнопки
 *   капюшона как на самой куртке — две посередине, одна над другой (было по паре
 *   слева и справа от молнии). Правка GPT Image 2.5 в Tripo, 4K, ужато до 1600 px
 *   по длинной стороне, как в админке; остальная куртка и снег те же. Выноски
 *   к новому хешу — в index.html. Прежний снимок — в was/.
 *   2026-11-29-tee-tripo — футболки 7 (чёрная), 3 (красная), 2 (голубая), все
 *   4 снимка; к ним в посеве — шоколадная, те же кадры. Спина и спина 3/4
 *   заново (Tripo, GPT Image 2.5): волосы тёмные, как спереди и сбоку, у всех
 *   цветов одного тона (раньше были светлее и рыжее). На всех снимках ровный
 *   студийный фон: ушли «волны» — ступеньки от сжатия WebP 0.86 и пятна
 *   генерации; фон сглажен, поверх мелкое зерно, сжатие 0.98, чтобы ступеньки
 *   не вернулись. На джинсах вместо «червячков» генерации — фактура настоящих
 *   джинсов с чёрного снимка, подогнанная по месту; тон и складки — свои.
 *   Прежние снимки — в was/.
 *   2026-11-29-tee-tripo-hair — футболки 7, 3, 2 и 16 (шоколадная), снимок
 *   спины (третий): у сгенерированных волос были мелкие резкие светлые пряди
 *   зигзагом («волны»). Без новой генерации приглушены только они: контраст
 *   прядей средней ширины снижен, тени между прядями, широкие блики и кончики
 *   на фоне футболки и студии остались как были. У красной заодно убраны три
 *   серых «волоска» на фоне слева вверху. Шоколадной тот же снимок положен и в
 *   посев (seed/tee-choc/03-back.webp): на новой базе посев идёт после партий.
 *   Имя нарочно сортируется после tee-tripo. Прежние снимки — в was/.
 *   2026-11-30-puhovik-matte — чёрный пуховик (id 15), все 5 снимков: владелец
 *   попросил убрать сильный блеск («возьми только то, что оно не блестит»).
 *   Без генерации: на тёмной ткани верха яркие блики притушены и смягчены, как
 *   у сатина; швы, стёжка, кнопки, молния, шнуры, серебристая подкладка и снег —
 *   пиксели прежнего снимка. WebP 0.94. Хаки и тёмно-синий обработаны так же и
 *   лежат сразу в посеве (seed/puhovik-*). Большое фото спереди (server/hi)
 *   переделано тем же способом и лежит под новым хешем; прежнее — в was/hi/
 *   (при откате вернуть его в server/hi/). Выноски к новым хешам — в
 *   index.html. Прежние снимки — в was/.
 *   2026-12-01-tee-choc-volosy — шоколадная футболка (id 16), снимок спереди:
 *   владелец попросил убрать мелкие волоски там, где волосы лежат на футболке.
 *   Без генерации: тонкие отдельные волоски на ткани между локонами и петелька
 *   на рукаве справа в кадре заменены соседней тканью с тем же зерном; локоны,
 *   шея, воротник, складки и края — пиксели прежнего снимка. Густой пушок у
 *   края левого локона оставлен как был: замена там давала мутное пятно.
 *   WebP 0.98. Тот же снимок — в посеве (seed/tee-choc/01-front.webp).
 *   Прежний снимок — в was/.
 *   2026-12-02-tee-choc-volosy-2 — тот же снимок, второй заход (владелец:
 *   «на фото остались видны волоски тут немного надо убрать»). Без
 *   генерации (photo-tools/defly): убраны пушок по внешним краям обоих
 *   локонов вместе с плотным пучком у левого, свисающие волоски под правым,
 *   прядка посередине груди и тонкие волоски у ворота. Сами локоны, шея и
 *   строчка ворота — пиксели прежнего снимка; на месте волосков — соседняя
 *   ткань с её же зерном. WebP 0.98, тот же снимок — в посеве
 *   (seed/tee-choc/01-front.webp). Прежний снимок — в was/.
 */
const fs = require('fs');
const path = require('path');
const { db } = require('./db');
const rev = require('./rev');            /* заодно создаёт таблицу meta */
const media = require('./media');

const DIR = path.join(__dirname, 'photo-swap');
const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', png: 'image/png' };
const RE_FILE = /^(\d+)-([0-9a-f]{16})\.(jpe?g|webp|png)$/i;

function runBatch(name) {
  const key = 'photo-swap:' + name;
  if (db.prepare('SELECT v FROM meta WHERE k = ?').get(key)) return null;
  const dir = path.join(DIR, name);
  const byProduct = new Map();
  for (const f of fs.readdirSync(dir)) {
    const m = RE_FILE.exec(f);
    if (!m) continue;
    const id = +m[1];
    if (!byProduct.has(id)) byProduct.set(id, []);
    byProduct.get(id).push({ file: f, old: m[2].toLowerCase(), mime: MIME[m[3].toLowerCase()] });
  }

  const get = db.prepare('SELECT img, gal_json FROM products WHERE id = ?');
  const put = db.prepare(`UPDATE products SET img = ?, gal_json = ?, updated_at = datetime('now') WHERE id = ?`);
  const report = { swapped: [], skipped: [] };
  let backedUp = false;

  for (const [id, list] of byProduct) {
    const row = get.get(id);
    if (!row) { list.forEach((x) => report.skipped.push(`${x.file}: товара нет`)); continue; }
    let img = row.img || '';
    let gal = [];
    try { gal = JSON.parse(row.gal_json || '[]'); } catch (_) {}
    let changed = false;
    for (const x of list) {
      const data = `data:${x.mime};base64,${fs.readFileSync(path.join(dir, x.file)).toString('base64')}`;
      let hit = false;
      gal = gal.map((g) => {
        if (typeof g === 'string' && media.isDataImage(g) && media.hashOf(g) === x.old) { hit = true; return data; }
        return g;
      });
      if (media.isDataImage(img) && media.hashOf(img) === x.old) { img = data; hit = true; }
      if (hit) { changed = true; report.swapped.push(x.file); }
      else report.skipped.push(`${x.file}: в базе уже другое фото`);
    }
    if (!changed) continue;
    if (!backedUp) {
      require('./backup').backupSqlite('photo-swap ' + name);
      backedUp = true;
    }
    put.run(img, JSON.stringify(gal), id);
  }

  if (report.swapped.length) {
    media.invalidateCatalog();
    rev.bump('products');
  }

  /* Слайды главной: адреса картинок лежат в CMS. cms.json партии —
     {"slides": {"старый адрес": "новый адрес"}}; меняем только слайд, у
     которого адрес ровно старый. */
  const cmsFile = path.join(dir, 'cms.json');
  if (fs.existsSync(cmsFile)) {
    const map = (JSON.parse(fs.readFileSync(cmsFile, 'utf8')).slides) || {};
    const row = db.prepare('SELECT data_json FROM cms WHERE id = 1').get();
    let cms = null;
    try { cms = row ? JSON.parse(row.data_json) : null; } catch (_) {}
    if (cms && Array.isArray(cms.slides)) {
      const left = new Set(Object.keys(map));
      let n = 0;
      cms.slides.forEach((s) => {
        if (s && typeof s.img === 'string' && map[s.img]) { left.delete(s.img); s.img = map[s.img]; n++; }
      });
      if (n) {
        if (!backedUp) { require('./backup').backupSqlite('photo-swap ' + name); backedUp = true; }
        db.prepare('UPDATE cms SET data_json = ? WHERE id = 1').run(JSON.stringify(cms));
        media.invalidateCms();
        report.swapped.push(`слайдов: ${n}`);
      }
      left.forEach((u) => report.skipped.push(`слайд ${u}: в CMS его уже нет`));
    } else {
      report.skipped.push('cms.json: в CMS нет слайдов');
    }
  }
  db.prepare(`INSERT INTO meta (k, v) VALUES (?, ?)
    ON CONFLICT(k) DO UPDATE SET v = excluded.v`)
    .run(key, JSON.stringify({ at: new Date().toISOString(), ...report }));
  return report;
}

/** Все партии по порядку имён. Ошибка одной не роняет запуск сервера. */
function runPhotoSwaps() {
  let names = [];
  try {
    names = fs.readdirSync(DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch (_) { return; }
  for (const name of names) {
    try {
      const r = runBatch(name);
      if (r) console.log(`[PHOTO-SWAP] ${name}: заменено ${r.swapped.length}, пропущено ${r.skipped.length}`
        + (r.skipped.length ? ' — ' + r.skipped.join('; ') : ''));
    } catch (e) {
      console.warn(`[PHOTO-SWAP] ${name}: не вышло —`, e.message);
    }
  }
}

module.exports = { runPhotoSwaps };
