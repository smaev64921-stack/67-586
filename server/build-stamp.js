/**
 * Отметка версии витрины — отпечаток файлов, которые грузит браузер покупателя.
 *
 * Зачем. Браузер узнаёт о новой версии магазина, только когда /sw.js
 * изменился хоть на байт, а обычный выкат меняет index.html и sw.js не
 * трогает. Вкладка, открытая до выката, и установленное приложение жили на
 * старом коде, пока их не перезагрузят руками (Иван, 02.12: на такой вкладке
 * «В корзину» дёргалась по-старому, хотя исправление давно было на сайте).
 * Поэтому отметка стоит в трёх местах:
 *   - последней строкой в /sw.js — каждый выкат даёт новый воркер, и браузер
 *     его находит;
 *   - в самой странице, <meta name="lc-build"> сразу после <head>;
 *   - в ответе /api/build.
 * Страница сверяет свою отметку с отметкой сервера и сама решает, устарела
 * ли она (см. «service worker и обновления» в index.html).
 *
 * Тот же отпечаток — «версия» в сообщении о выкате (deploy-notice.js).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fileKey } = require('./compress');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

/* Файлы, изменение которых и означает «вышла новая версия». Серверные модули
   сюда не берём: их правки почти всегда идут вместе с этими. api-bridge.js —
   тоже код витрины: его грузит сама страница. */
const WATCH = ['index.html', 'onboarding.html', 'sw.js', 'manifest.webmanifest', 'api-bridge.js'];
const WATCH_PATHS = WATCH.map((name) => path.join(PUBLIC_DIR, name));

function fingerprint() {
  const h = crypto.createHash('sha256');
  let read = 0;
  for (const name of WATCH) {
    try {
      h.update(name);
      h.update(fs.readFileSync(path.join(PUBLIC_DIR, name)));
      read += 1;
    } catch (_) {
      /* файла нет — так и запишем, это тоже часть отпечатка */
      h.update('missing');
    }
  }
  /* Ни одного файла не прочли — значит дело не в версии, а в правах или пути.
     Пустой отпечаток отличается от любого настоящего, и мы промолчим. */
  return read ? h.digest('hex').slice(0, 16) : '';
}

/* Отпечаток читает файлы целиком (index.html — полтора мегабайта), а
   спрашивают его на каждый /sw.js, /api/build и страницу. Пересчитываем,
   только когда у какого-то файла сменились время правки или размер. */
let memo = { key: null, stamp: '' };
function buildStamp() {
  const key = WATCH_PATHS.map(fileKey).join('|');
  if (memo.key !== key) memo = { key, stamp: fingerprint() || '-' };
  return memo.stamp;
}

/* Когда поднялся этот сервер. При выкате хостинг держит старый и новый
   контейнеры вместе, и ответить может любой. Отметки версий между собой не
   упорядочены, а время запуска — да: страница от нового сервера не примет
   ответ старого за «вышла другая версия» и не откатится на старый код. */
const BOOT = Date.now();

/** Страница со своей отметкой версии — сразу после <head>. */
function withBuildMeta(html) {
  return String(html).replace('<head>', () => `<head><meta name="lc-build" content="${buildStamp()}" data-boot="${BOOT}">`);
}

/** Воркер с отметкой версии последней строкой. */
function withBuildLine(buf) {
  return Buffer.concat([buf, Buffer.from(`\n/* сборка ${buildStamp()} */\n`, 'utf8')]);
}

module.exports = { WATCH, WATCH_PATHS, BOOT, fingerprint, buildStamp, withBuildMeta, withBuildLine };
