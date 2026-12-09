/**
 * Файлы состояния в папке данных (data/*.json): запись и чтение.
 *
 * Запись — целиком или никак. fs.writeFileSync поверх старого файла сначала
 * обнуляет его: упади процесс или кончись место посреди записи — останется
 * пустой или обрезанный файл. Так пустой seeded.json заново заводил
 * удалённые владельцем товары, а обрезанный tg-owner.json возвращал
 * удалённых админов бота (аудит 2026-12-09, OPS-08, SA-05). Поэтому пишем во
 * временный файл в той же папке, сбрасываем его на диск (fsync) и только
 * потом подменяем им старый (rename). При сбое на любом шаге на месте
 * остаётся прежний целый файл.
 *
 * Чтение различает три случая: файла нет, файл целый, файл есть, но не
 * читается. Последний — не «пусто»: копию откладываем рядом (<имя>.bad,
 * одну на каждое новое содержимое) и пишем в журнал ошибок — он уходит
 * владельцу в Telegram. Что делать дальше, решает модуль-хозяин файла: там,
 * где пустой список опасен, он ничего не перезаписывает и действует
 * осторожно (см. tg-owner.js, seed-products.js).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/* Имя временного файла уникально для процесса: на выкатке старый и новый
   контейнер работают с одной папкой данных одновременно, а pid в обоих
   может оказаться одинаковым (в Docker это часто 1). */
const RUN = crypto.randomBytes(4).toString('hex');
let seq = 0;

/* Временные файлы, оставшиеся от упавшего процесса, убираем при первой
   записи того же файла. Только старше 10 минут: свежий может прямо сейчас
   дописывать соседний процесс. */
const STALE_MS = 10 * 60 * 1000;
const swept = new Set();
function sweepStale(file) {
  if (swept.has(file)) return;
  swept.add(file);
  const dir = path.dirname(file);
  const base = path.basename(file);
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return; }
  const old = Date.now() - STALE_MS;
  for (const n of names) {
    if (n !== base + '.tmp' && !n.startsWith(base + '.tmp-')) continue;
    try {
      const p = path.join(dir, n);
      if (fs.statSync(p).mtimeMs < old) fs.unlinkSync(p);
    } catch (_) {}
  }
}

/* rename переживёт и отключение питания, только если на диск сброшена и
   сама папка. На Windows папку так не открыть — там просто пропускаем. */
function syncDir(dir) {
  let fd = null;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch (_) {
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch (_) {} }
  }
}

/**
 * Записать JSON целиком или не записать вовсе. Ошибку (полный диск, нет
 * прав) бросает — прежний файл при этом цел.
 * @param {string} file
 * @param {*} data объект (или готовая строка JSON)
 * @param {{ space?: number }} [opts] отступ JSON, по умолчанию 2
 */
function writeJsonAtomic(file, data, opts = {}) {
  const text = typeof data === 'string'
    ? data
    : JSON.stringify(data, null, opts.space == null ? 2 : opts.space);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  sweepStale(file);
  const tmp = `${file}.tmp-${process.pid}-${RUN}-${++seq}`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd != null) { try { fs.closeSync(fd); } catch (_) {} }
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
  syncDir(dir);
}

/* Какое содержимое уже отложено и описано в журнале — чтобы при каждом
   чтении одного и того же битого файла не плодить копии и сообщения.
   файл → { sig, copy } */
const reported = new Map();

/**
 * Отложить копию нечитаемого файла (<имя>.bad; такая уже есть с другим
 * содержимым — <имя>.bad-<время>) и написать в журнал ошибок.
 * @returns {string} имя копии ('' — скопировать не удалось)
 */
function quarantine(file, buf, err, hint) {
  const sig = buf ? crypto.createHash('sha1').update(buf).digest('hex') : 'unreadable';
  const seen = reported.get(file);
  if (seen && seen.sig === sig) return seen.copy;
  let copy = '';
  if (buf) {
    try {
      const bad = file + '.bad';
      let same = false;
      try { same = fs.readFileSync(bad).equals(buf); } catch (_) {}
      copy = same ? bad : (fs.existsSync(bad) ? `${file}.bad-${Date.now()}` : bad);
      if (!same) fs.writeFileSync(copy, buf);
    } catch (_) {
      copy = '';
    }
  }
  reported.set(file, { sig, copy });
  const why = err && err.message ? err.message : String(err || '');
  console.error(
    `Файл ${path.basename(file)} не читается (${why}).` +
    (copy ? ` Копия — ${path.basename(copy)}.` : ' Копию сделать не удалось.') +
    (hint ? ' ' + hint : '')
  );
  return copy;
}

/**
 * Прочитать JSON-объект из файла состояния.
 * @param {string} file
 * @param {{ hint?: string, check?: (data: object) => boolean }} [opts]
 *   hint — что модуль делает, пока файл не читается (уходит в журнал);
 *   check — проверка формы: false — файл считается нечитаемым.
 * @returns {{ state: 'ok'|'missing'|'bad', data: object|null, copy?: string }}
 *   missing — файла нет; bad — есть, но не читается (копия уже отложена).
 */
function readJson(file, opts = {}) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (e) {
    if (e && e.code === 'ENOENT') return { state: 'missing', data: null };
    return { state: 'bad', data: null, copy: quarantine(file, null, e, opts.hint) };
  }
  let text = buf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);    // BOM от «Блокнота»
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { state: 'bad', data: null, copy: quarantine(file, buf, e, opts.hint) };
  }
  let shapeOk = !!data && typeof data === 'object' && !Array.isArray(data);
  if (shapeOk && typeof opts.check === 'function') {
    try { shapeOk = !!opts.check(data); } catch (_) { shapeOk = false; }
  }
  if (!shapeOk) {
    return { state: 'bad', data: null, copy: quarantine(file, buf, new Error('не тот формат'), opts.hint) };
  }
  return { state: 'ok', data };
}

module.exports = { writeJsonAtomic, readJson };
