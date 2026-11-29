/**
 * Большие версии фото товаров — для увеличения на весь экран.
 *
 * Зачем. В базе снимки ужаты до 1600 px по длинной стороне: так карточка
 * открывается быстро. Пальцами их увеличивают в 2–5 раз, и на телефоне
 * снимок уже мылится. Большой файл весит в разы больше, поэтому витрина
 * сначала показывает обычное фото, а большое докачивает в фоне — по одному,
 * в порядке ленты — и подменяет, когда оно готово (index.html, «БОЛЬШИЕ ФОТО
 * ТОВАРА»).
 *
 * Как устроено. Файл — server/hi/<id товара>-<хеш>.<avif|webp|jpg>, где хеш —
 * тот, что стоит в адресе /media/p/<id>/<хеш> у обычного снимка (media.hashOf
 * его data-строки, как в photo-swap). Совпадает хеш — значит, большое фото
 * сделано ровно с этого снимка. Владелец заменил фото в админке — хеш уже
 * другой, и прежнее большое к новому снимку не приклеится. Номер товара в
 * имени — для людей; ищем по хешу, поэтому тот же снимок в копии товара
 * («Дублировать») получает то же большое фото.
 *
 * Адрес большого — /media/hi/<хеш содержимого файла>.<ext>: заменили файл —
 * сменился адрес, поэтому кэш можно держать вечно, как у обычных фото.
 *
 * Формат — AVIF: при том же виде в 2,5–3 раза легче JPEG. Браузер, который
 * его не понимает, остаётся на обычном фото — витрина проверяет это сама.
 *
 * Ширина и высота — чётные. Большой AVIF кодировщик Apple (sips) режет на
 * плитки, а такой файл с нечётным размером Chrome «раскодирует» без ошибки —
 * в пустую прозрачную картинку (стандарт MIAF требует чётных размеров).
 * Поэтому файл с нечётным размером сервер пропускает. Сделать чётным —
 * срезать крайний столбец (строку), потом кодировать:
 *   sips -c 4096 2730 --cropOffset 0 1 in.png --out even.png    (2731×4096)
 *   sips -s format avif -s formatOptions 85 even.png --out server/hi/<id>-<хеш>.avif
 * Сдвиг в --cropOffset (строки, столбцы) нужен ненулевой: без него, как и с
 * --padToHeightWidth, sips ставит кадр со сдвигом на полпикселя и смазывает.
 *
 * Файлы читаются один раз при запуске: они приходят только с выкладкой.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = path.join(__dirname, 'hi');
const RE_FILE = /^(\d+)-([0-9a-f]{16})\.(avif|webp|jpe?g)$/i;
const RE_LIGHT = /^\/media\/p\/\d+\/([0-9a-f]{16})\.[a-z0-9]+$/;
const RE_URL = /^([0-9a-f]{16})\.(avif|webp|jpg)$/;
const MIME = { avif: 'image/avif', webp: 'image/webp', jpg: 'image/jpeg' };

const byLight = new Map();   /* хеш обычного снимка → адрес большого */
const byFile = new Map();    /* хеш содержимого → { name, ext } */
let signature = '';

(function scan() {
  let names = [];
  try { names = fs.readdirSync(DIR).sort(); } catch (_) { return; }
  const pairs = [];
  for (const name of names) {
    const m = RE_FILE.exec(name);
    if (!m) continue;
    let buf;
    try { buf = fs.readFileSync(path.join(DIR, name)); } catch (_) { continue; }
    if (!buf.length) continue;
    const ext = m[3].toLowerCase().replace('jpeg', 'jpg');
    if (ext === 'avif') {
      const s = avifSize(buf);
      if (!s || s.w % 2 || s.h % 2) {
        console.warn(`[HI] пропущено ${name}: размер ${s ? s.w + '×' + s.h : 'не прочитан'}, а нужен чётный (см. hi-photos.js)`);
        continue;
      }
    }
    const h = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16);
    byFile.set(h, { name, ext });
    byLight.set(m[2].toLowerCase(), `/media/hi/${h}.${ext}`);
    pairs.push(`${m[2].toLowerCase()}:${h}`);
  }
  signature = pairs.length
    ? crypto.createHash('sha1').update(pairs.join('|')).digest('hex').slice(0, 8)
    : '';
  if (pairs.length) console.log(`[HI] больших фото товаров: ${pairs.length}`);
})();

/**
 * Ширина и высота AVIF: самое большое из его 'ispe' (у сетки из плиток это
 * итоговая картинка, у плиток меньше). Ищем только в описании файла — в
 * коробке meta, не в сжатых данных. null — если не нашли.
 */
function avifSize(buf) {
  let o = 0, end = 0;
  while (o + 8 <= buf.length) {
    const size = buf.readUInt32BE(o);
    if (buf.toString('latin1', o + 4, o + 8) === 'meta') { end = o + size; break; }
    if (size < 8) return null;
    o += size;
  }
  if (!end || end > buf.length) return null;
  const meta = buf.subarray(o, end);
  let best = null;
  for (let i = meta.indexOf('ispe'); i >= 4 && i + 16 <= meta.length; i = meta.indexOf('ispe', i + 4)) {
    const w = meta.readUInt32BE(i + 8), h = meta.readUInt32BE(i + 12);
    if (!best || w * h > best.w * best.h) best = { w, h };
  }
  return best;
}

/** Обычный адрес → большой ('' если большого нет). */
function bigFor(url) {
  const m = RE_LIGHT.exec(String(url || ''));
  return (m && byLight.get(m[1])) || '';
}

/**
 * Для публичного товара (адреса фото уже /media/p/…): { обычный: большой }
 * по всем его снимкам, у которых есть большие версии; null — если ни у одного.
 */
function forProduct(p) {
  if (!byLight.size || !p) return null;
  const out = {};
  let n = 0;
  for (const u of [p.img].concat(Array.isArray(p.gal) ? p.gal : [])) {
    const big = bigFor(u);
    if (big && !out[u]) { out[u] = big; n++; }
  }
  return n ? out : null;
}

/** Меняется, когда с выкладкой пришли новые или другие большие фото. */
function sig() {
  return signature;
}

/** GET /media/hi/:file */
function serve(req, res) {
  const m = RE_URL.exec(String(req.params.file || ''));
  const f = m && byFile.get(m[1]);
  if (!f || f.ext !== m[2]) return res.status(404).end();
  res.setHeader('Content-Type', MIME[f.ext]);
  /* Как у фото из базы (sendImage в index.js): картинка с домена магазина
     не исполнит в нашем окне ничего, даже если её открыть по прямой ссылке. */
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
  res.sendFile(f.name, {
    root: DIR,
    dotfiles: 'deny',
    maxAge: 365 * 24 * 3600e3,
    immutable: true
  }, (e) => {
    if (e && !res.headersSent) res.status(e.status || 404).end();
  });
}

module.exports = { forProduct, bigFor, sig, serve };
