/* Node 22 при первом require('node:sqlite') пишет «ExperimentalWarning:
   SQLite is an experimental feature». Это не ошибка, но перехват
   console.error (error-report) слал её владельцу в Telegram как «Ошибка на
   сервере» после каждого обновления. Глушим только её — до любого require. */
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const text = String((warning && warning.message) || warning || '');
  if (/SQLite is an experimental feature/i.test(text)) return;
  return emitWarning.call(process, warning, ...rest);
};
require('dotenv').config();
/* Ретранслятор Telegram за границей (server/tg-relay.js): магазина и базы на
   таком сервере нет. */
if (process.env.TG_RELAY_ONLY === '1') return void require('./tg-relay').start();
/* Переезд на новый сервер (MIGRATE_TOKEN): сначала забираем данные со
   старого — до того, как кто-либо откроет базу. На старом сервере и после
   переезда ничего не делает. */
require('./migrate').pullBeforeBoot();
const path = require('path');
const express = require('express');
const cors = require('cors');
const { seedIfEmpty, defaultCms } = require('./seed');
const { db } = require('./db');
const {
  register, login, signUser, publicUser,
  authOptional, authRequired, adminRequired,
  setAuthCookie, clearAuthCookie, introOff,
  redeemTgAdminToken, redeemTgPhoneToken, upsertUserByPhone, updateProfile,
  upsertGoogleUser, linkOwnerChat, findByEmail, setUserRole
} = require('./auth');
const googleAuth = require('./google-auth');
const adminInvite = require('./admin-invite');
const googleIdToken = require('./google-id-token');
/* «Вход через Google только с VPN»: российский ли адрес у посетителя */
const ruNets = require('./ru-nets');
ruNets.warmUp();
const userPrefs = require('./user-prefs');
const {
  requestPasswordReset, resetPassword, smtpConfigured,
  openResetLink, revealCode, issueTicket, checkTicket
} = require('./password-reset');
const {
  listProducts, getProduct, upsertProduct, deleteProduct, getRev, setOrder: setProductOrder
} = require('./products');
const {
  createCheckoutOnce, checkPromo, PROMO_WHO_SHARED, rateLimitAlert, quoteForCart, handleWebhook, syncPaymentStatus, syncPendingForUser, ensurePayment,
  listOrdersForUser, listAllOrders, getOrderByNum, updateOrderAdmin,
  cancelOrderBuyer, requestReturnBuyer,
  claimOrdersForUser, getCms, saveCms, toPublicOrder, canAccessOrder,
  expireUnpaidOrders, expireUnpaidOrdersChecked, settleOverdueOrder, syncCdekOrderStatuses
} = require('./orders');
const yookassa = require('./yookassa');
const { sanitizeCms, scrubCmsInput, moveVideoSlides, tryonServerConfigured } = require('./cms-safe');
const { runTryon } = require('./tryon');
const telegramBot = require('./telegram-bot');
const { resolvePublicUrl, logPublicUrlDebug, isValidPublicHttps, isLocal } = require('./public-url');
const { authLog } = require('./auth-log');
const errors = require('./error-report');
const deployNotice = require('./deploy-notice');
const buildStamp = require('./build-stamp');
const push = require('./push');
const seedProducts = require('./seed-products');
/* Ставим ловушки до всего остального: ошибка при запуске тоже должна дойти. */
errors.installProcessHooks();
errors.installConsoleHook();
const { startBackupSchedule } = require('./backup');
const { hit, clientIp, clientIpInfo, watchProxies, ipDiagnostics } = require('./rate-limit');
const cdek = require('./cdek');
/* Второй источник пунктов выдачи — открытый справочник СДЭК, без ключей.
   Нужен, чтобы карта в оформлении работала до того, как магазин заключит
   договор с СДЭК, а не показывала пустоту. */
const cdekOpen = require('./cdek-open');
const reviews = require('./reviews');
const media = require('./media');
const hiPhotos = require('./hi-photos');
/* Видео на главной — файлами на диске, а не base64 в базе (см. video.js) */
const video = require('./video');
const { jsonCompression, serveTextFile } = require('./compress');

seedIfEmpty();
/* Подготовленные партии фото товаров (server/photo-swap/) — один раз. */
require('./photo-swap').runPhotoSwaps();

/* Старые «Ожидает оплаты» без ЮKassa — это не оплата, а принятый заказ */
(() => {
  try {
    if (yookassa.configured()) return;
    const info = db.prepare(`
      UPDATE orders
      SET status = 'В обработке',
          pay_status = 'manual',
          pay_name = CASE WHEN pay_name = 'ЮKassa' THEN 'Без онлайн-оплаты' ELSE pay_name END,
          step_now = CASE WHEN step_now < 2 THEN 2 ELSE step_now END,
          updated_at = datetime('now')
      WHERE status = 'Ожидает оплаты'
        AND pay_status = 'pending'
        AND (yookassa_id IS NULL OR yookassa_id = '')
    `).run();
    if (info.changes) console.log('Fixed unpaid-looking orders without ЮKassa:', info.changes);
  } catch (e) {
    console.warn('order status migrate:', e.message);
  }
})();

/* Убрать ключи из старых записей CMS в БД */
(() => {
  try {
    const cms = getCms();
    if (cms && cms.tryon && (cms.tryon.apiKey || cms.tryon.apiUrl)) {
      saveCms(scrubCmsInput(cms));
      console.log('Scrubbed tryon secrets from CMS store');
    }
  } catch (_) {}
})();

/* Название магазина «Canvas» → «Luxe Canvas» — один раз. Меняем, только если
   в CMS стоит именно старое имя (или пусто): своё имя из админки не трогаем,
   логотип и всё остальное остаются как были. Отметка в meta: вернёт владелец
   «Canvas» сам — следующий перезапуск этого не перепишет. */
(() => {
  try {
    require('./rev');                                   // создаёт таблицу meta
    const KEY = 'migrate:brand-luxe-canvas';
    if (db.prepare('SELECT v FROM meta WHERE k = ?').get(KEY)) return;
    const cms = getCms();
    const was = cms && cms.brand ? String(cms.brand.name || '').trim() : '';
    let changed = false;
    if (cms && (was === 'Canvas' || was === '')) {
      cms.brand = Object.assign({ logo: '' }, cms.brand || {}, { name: 'Luxe Canvas' });
      saveCms(cms);
      media.invalidateCms();
      changed = true;
    }
    db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(KEY, JSON.stringify({ at: new Date().toISOString(), was, changed }));
    if (changed) console.log('[BRAND] Canvas → Luxe Canvas');
  } catch (e) {
    console.warn('brand migrate:', e.message);
  }
})();

/* Видео с главной — в каталог, один раз: владелец решил, что на главной
   ролики другой пропорции смотрятся плохо (см. moveVideoSlides). */
(() => {
  try {
    const KEY = 'migrate:videos-to-catalog';
    if (db.prepare('SELECT v FROM meta WHERE k = ?').get(KEY)) return;
    const cms = getCms();
    const moved = cms ? moveVideoSlides(cms) : 0;
    if (moved) {
      saveCms(scrubCmsInput(cms));
      media.invalidateCms();
      console.log(`[CMS] видео с главной перенесены в каталог: ${moved}`);
    }
    db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(KEY, JSON.stringify({ at: new Date().toISOString(), moved }));
  } catch (e) {
    console.warn('videos migrate:', e.message);
  }
})();

/** Миграция имени прошла меньше 30 дней назад (см. выше и PUT /api/cms). */
function brandRenamedRecently() {
  try {
    const row = db.prepare('SELECT v FROM meta WHERE k = ?').get('migrate:brand-luxe-canvas');
    const m = row ? JSON.parse(row.v) : null;
    return !!(m && m.changed && Date.now() - Date.parse(m.at) < 30 * 24 * 3600 * 1000);
  } catch (_) {
    return false;
  }
}

const app = express();
/* «X-Powered-By: Express» в каждом ответе — подсказка сканерам, на чём
   сайт, и больше ничего. */
app.disable('x-powered-by');
/* Сервер останавливается (см. «ПЛАВНАЯ ОСТАНОВКА» в конце файла): ответ
   закрывает соединение. Прокси хостинга держит соединения открытыми и слал
   бы по ним новые запросы уходящему серверу; так следующий запрос он
   откроет уже к новому. */
let stopping = false;
app.use((_req, res, next) => {
  if (stopping) res.setHeader('Connection', 'close');
  next();
});
const PORT = +process.env.PORT || 3000;
const PUBLIC_URL = resolvePublicUrl(PORT);
process.env.PUBLIC_URL = PUBLIC_URL;
logPublicUrlDebug(PUBLIC_URL);
/* Адреса своих прокси (домен магазина из DNS, TRUSTED_PROXIES) — для адреса
   посетителя в лимитах (rate-limit.js). DNS спрашиваем в фоне, запуск не ждёт. */
watchProxies();

/* -------- лимиты «на посетителя» --------
   Лимиты, которые ввёл аудит 2026-12-09, считались «на адрес». Если прокси
   хостинга не передал адрес посетителя (rate-limit.js, clientIpInfo —
   known: false), адрес у всех один, и такой лимит закрывал бы что-то всему
   магазину из-за одного человека или скрипта. Поэтому без адреса считаем на
   аккаунт, а гостей — общим счётом с пределом в SHARED_FACTOR раз выше:
   живые покупатели до него не доходят, а поток из скрипта всё равно
   упирается. Так же теперь считают и прежние лимиты, которые без адреса
   посетителя тоже стали общими на весь магазин (прокси Bothost адрес не
   передаёт — проверено на живом сайте 2026-12-10): отзывы и расчёт
   доставки. Вход, регистрация, «Забыли пароль», ссылка из письма и Google
   (authRateLimit) без адреса тоже идут общим счётом гостей, но не на
   аккаунт, — почему, сказано там. По clientIp, как раньше, остались коды
   входа с другого устройства, поиск адреса (/api/geo) и 15-минутный лимит
   отчётов об ошибках — почему, сказано у каждого. */
const SHARED_FACTOR = 10;
/* гостям без адреса — не больше 60 загрузок карты в сутки на всех */
const YMAPS_GUESTS_DAY = 60;
function visitorKey(req) {
  const c = clientIpInfo(req);
  if (c.known) return c.ip;
  if (req.user && req.user.id) return 'u:' + req.user.id;
  return '';
}
/* общий счёт гостей без адреса: один на всех, предел в SHARED_FACTOR раз выше */
function hitGuests(scope, opts) {
  return hit(scope + ':guests', '*', Object.assign({}, opts, { limit: opts.limit * SHARED_FACTOR }));
}
function hitVisitor(scope, req, opts) {
  const k = visitorKey(req);
  if (k) return hit(scope, k, opts);
  return hitGuests(scope, opts);
}
/* по кому считать неверные промокоды (orders.js, promoBlocked) */
function promoWho(req) {
  return visitorKey(req) || PROMO_WHO_SHARED;
}
if (!isValidPublicHttps(PUBLIC_URL)) {
  authLog('public_url_error', { where: 'boot', publicUrl: PUBLIC_URL });
}

/* www.luxecanvas.ru → luxecanvas.ru, с тем же путём и параметрами. Адрес с
   www набирают руками и находят в старых ссылках; для поисковиков это второе
   зеркало, а вход и корзина на нём были бы свои (куки — по домену). Пока
   хостинг отвечает на www своей заглушкой, это задел: как только www
   привяжут к сервису в Bothost, запрос дойдёт сюда и уйдёт на основной адрес.
   GET и HEAD — 301; остальное — 308, чтобы не потерять метод и тело. */
const PUBLIC_HOSTNAME = (() => {
  try { return new URL(PUBLIC_URL).hostname.toLowerCase(); } catch (_) { return ''; }
})();
app.use((req, res, next) => {
  const host = String(req.hostname || '').toLowerCase();
  /* основной адрес сам с www (задан так в PUBLIC_URL) — его не трогаем */
  if (!/^www\.[^.]/.test(host) || host === PUBLIC_HOSTNAME) return next();
  const apex = host.slice(4);
  const base = apex === PUBLIC_HOSTNAME ? PUBLIC_URL.replace(/\/+$/, '') : 'https://' + apex;
  const tail = String(req.originalUrl || '/').startsWith('/') ? req.originalUrl : '/';
  res.redirect(req.method === 'GET' || req.method === 'HEAD' ? 301 : 308, base + tail);
});

function corsAllowedOrigins() {
  const set = new Set();
  const add = (u) => {
    const s = String(u || '').trim().replace(/\/$/, '');
    if (!s) return;
    try {
      const url = new URL(s);
      set.add(url.origin);
    } catch (_) {
      set.add(s);
    }
  };
  add(PUBLIC_URL);
  add(process.env.CORS_ORIGIN);
  String(process.env.CORS_ORIGINS || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .forEach(add);
  /* Локальная разработка — только когда и сам магазин запущен локально.
     На боевом сайте страница или программа на localhost:3000 у покупателя
     иначе читала бы ответы API с его куками. Нужен такой адрес на бою —
     CORS_ORIGINS. */
  if (isLocal(PUBLIC_URL)) {
    add('http://localhost:' + PORT);
    add('http://127.0.0.1:' + PORT);
  }
  return set;
}
const CORS_ORIGINS = corsAllowedOrigins();
app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true);
    try {
      const o = new URL(origin).origin;
      if (CORS_ORIGINS.has(o)) return cb(null, true);
    } catch (_) {}
    return cb(null, false);
  },
  credentials: true
}));

/* ==========================================================
   ЗАПРОСЫ С ЧУЖИХ САЙТОВ (аудит, второй круг, SA-06)

   Кука входа — SameSite=Lax, и современный браузер не прикладывает её к
   POST с чужой страницы. Но в браузере, который SameSite не знает, чужая
   страница одной формой отменила бы оплаченный заказ или выкинула бы
   покупателя из аккаунта: выходу, отмене и возврату тело не нужно.

   Поэтому всё, что меняет данные (POST, PUT, PATCH, DELETE под /api/),
   принимаем только со своих страниц:
     — Sec-Fetch-Site: same-origin — пропускаем. Этот заголовок ставит сам
       браузер (Chrome и Яндекс Браузер с 2019 года, Firefox с 2021-го,
       Safari с 16.4), страница подделать его не может. Он верен при любом
       Host у прокси хостинга и любом PUBLIC_URL;
     — иначе по Origin, а без него по Referer: тот же хост, что в Host или
       X-Forwarded-Host, или адрес из CORS_ORIGINS;
     — нет ни Origin, ни Referer, и браузер не сказал «с другого сайта»
       (Sec-Fetch-Site: cross-site или same-site) — пропускаем: так ходят
       серверы и скрипты, кук покупателя у них нет.
   Уведомления ЮKassa и Telegram приходят с их серверов — их не трогаем
   (/webhook для Bothost и так вне /api/).

   ORIGIN_CHECK=log — только запись в auth.log, без отказа (например, на
   первые сутки после выкладки, если есть сомнения в адресе сайта);
   ORIGIN_CHECK=off — проверки нет. По умолчанию — отказ.
   ========================================================== */
const ORIGIN_CHECK = (() => {
  const v = String(process.env.ORIGIN_CHECK || '').trim().toLowerCase();
  return v === 'off' || v === 'log' ? v : 'on';
})();
const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SERVER_TO_SERVER = new Set(['/api/yookassa/webhook', '/api/telegram/webhook']);
const FOREIGN_ORIGIN = 'Запрос пришёл не со страницы магазина. Откройте сайт заново и повторите.';
/* хост в нижнем регистре, без порта по умолчанию */
function plainHost(h) {
  return String(h || '').split(',')[0].trim().toLowerCase().replace(/:(80|443)$/, '');
}
function fromOwnSite(req, value) {
  let u;
  try { u = new URL(String(value)); } catch (_) { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  if (CORS_ORIGINS.has(u.origin)) return true;
  const host = plainHost(u.host);
  /* X-Forwarded-Host ставит прокси хостинга; чужая страница добавить его
     не может — браузер сперва спросит разрешения (preflight), и CORS откажет */
  return !!host && (host === plainHost(req.headers.host) || host === plainHost(req.headers['x-forwarded-host']));
}
/* Журнал отказов. Раньше каждая пара «источник + путь» давала строку, а
   после 500 ключей память о них стиралась целиком: поток анонимных запросов
   с выдуманными путями за секунду переписывал auth.log (2 МБ, одна копия .1)
   и уносил из него смены прав и входы админа (аудит, второй круг). Теперь:
   на один источник (без пути) — строка не чаще раза в 10 минут, с одного IP —
   не больше FOREIGN_LOG_PER_IP строк, на весь сервер — не больше
   FOREIGN_LOG_MAX за 10 минут; остальное — одной сводной строкой
   foreign_origin_skipped «сколько запросов, из скольких источников». Старые
   ключи вытесняются по одному. */
const FOREIGN_LOG_WINDOW_MS = 10 * 60 * 1000;
const FOREIGN_LOG_MAX = 5;
const FOREIGN_LOG_PER_IP = 2;
const FOREIGN_SEEN_KEEP = 500;
const foreignSeen = new Map();
const foreignWin = { start: Date.now(), lines: 0, skipped: 0, sources: new Set() };
function flushForeign(now) {
  if (foreignWin.skipped) {
    authLog('foreign_origin_skipped', {
      count: foreignWin.skipped,
      sources: foreignWin.sources.size,
      sample: [...foreignWin.sources].slice(0, 3),
      since: new Date(foreignWin.start).toISOString()
    });
  }
  foreignWin.start = now;
  foreignWin.lines = 0;
  foreignWin.skipped = 0;
  foreignWin.sources.clear();
}
setInterval(() => {
  const now = Date.now();
  if (foreignWin.skipped && now - foreignWin.start >= FOREIGN_LOG_WINDOW_MS) flushForeign(now);
}, 60 * 1000).unref();
function noteForeign(req, value) {
  const now = Date.now();
  if (now - foreignWin.start >= FOREIGN_LOG_WINDOW_MS) flushForeign(now);
  /* от адреса страницы — только сайт; остальное (null, about:blank,
     «sec-fetch-site: cross-site») — как есть */
  let from = String(value || '');
  try {
    const u = new URL(from);
    if (u.protocol === 'https:' || u.protocol === 'http:') from = u.origin;
  } catch (_) {}
  from = from.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 80) || '(нет)';
  const ip = clientIp(req);
  const write = now - (foreignSeen.get(from) || 0) >= FOREIGN_LOG_WINDOW_MS
    && foreignWin.lines < FOREIGN_LOG_MAX
    && hit('foreign-origin-log', ip, { limit: FOREIGN_LOG_PER_IP, windowMs: FOREIGN_LOG_WINDOW_MS }).ok;
  if (!write) {
    foreignWin.skipped += 1;
    if (foreignWin.sources.size < 1000) foreignWin.sources.add(from);
    return;
  }
  foreignSeen.delete(from);
  foreignSeen.set(from, now);
  while (foreignSeen.size > FOREIGN_SEEN_KEEP) foreignSeen.delete(foreignSeen.keys().next().value);
  foreignWin.lines += 1;
  const meta = { method: req.method, path: String(req.path).slice(0, 80), from, ip };
  /* ORIGIN_CHECK=log: запрос пропущен, только запись */
  authLog(ORIGIN_CHECK === 'log' ? 'foreign_origin_seen' : 'foreign_origin_blocked', meta);
}
/* Что браузер сам говорит об источнике запроса (Sec-Fetch-Site). Пусто —
   заголовка нет или он не из известных: старый браузер, сервер, скрипт. */
function fetchSite(req) {
  const v = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  return v === 'same-origin' || v === 'same-site' || v === 'cross-site' || v === 'none' ? v : '';
}
app.use((req, res, next) => {
  if (ORIGIN_CHECK === 'off' || !UNSAFE_METHODS.has(req.method)) return next();
  /* пути Express сравнивает без учёта регистра и «/» в конце — мы тоже */
  const p = String(req.path || '').toLowerCase().replace(/\/+$/, '');
  if (!p.startsWith('/api/') || SERVER_TO_SERVER.has(p)) return next();
  const site = fetchSite(req);
  if (site === 'same-origin') return next();
  const origin = String(req.headers.origin || '').trim();
  const referer = String(req.headers.referer || '').trim();
  /* none (адрес набран руками), старый браузер, сервер — как раньше */
  const crossByBrowser = site === 'cross-site' || site === 'same-site';
  if (!crossByBrowser && !origin && !referer) return next();
  if (fromOwnSite(req, origin || referer)) return next();
  noteForeign(req, origin || referer || 'sec-fetch-site: ' + site);
  if (ORIGIN_CHECK === 'log') return next();
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.status(403).json({ error: FOREIGN_ORIGIN, code: 'FOREIGN_ORIGIN' });
});

/* Вход — до разбора тела: сколько тела пускать, зависит от того, кто пришёл.
   Токен authOptional берёт из заголовка и куки, тело ему не нужно. */
app.use(authOptional);

/* ==========================================================
   ТЕЛА ЗАПРОСОВ: БОЛЬШИЕ — ТОЛЬКО ТАМ, ГДЕ НУЖНЫ, И ПОСЛЕ ВХОДА

   Раньше любой запрос мог прислать 15 МБ JSON — до входа и до лимитов, а
   сжатое тело (gzip) распаковывалось тоже до 15 МБ. 36 КБ gzip
   «[{},{},…]» — это 14 МБ JSON и миллионы объектов: дюжина таких запросов
   без всякого входа съедала гигабайт памяти и вешала магазин.

   Теперь всем — до 256 КБ (лимит считается после распаковки, бомба
   обрывается на 256 КБ). Фото base64 ходят только в пять адресов из списка
   ниже — там до 15 МБ, но лишь тому, кто вошёл (в админку — админу), и без
   сжатия: браузеры тела запросов не сжимают. Без входа тело такого адреса
   не читаем вовсе — маршрут сам ответит «Нужен вход», а не «Слишком большой
   файл», как было бы у админа с истёкшей сессией. */
const JSON_SMALL = express.json({ limit: '256kb' });
const JSON_BIG = express.json({ limit: '15mb', inflate: false });
/* Отзыв и примерка — пара полей и до трёх фото строками. Тысячи скобок и
   запятых — уже не отзыв, а попытка раздуть память миллионами объектов
   (зарегистрироваться может кто угодно). В base64 нет ни скобок, ни
   запятых: настоящие фото счёт не задевает. Считаем до разбора, это быстро. */
function fewJsonValues(_req, _res, buf) {
  let n = 0;
  for (const ch of [0x7b, 0x5b, 0x2c]) { // { [ ,
    for (let i = buf.indexOf(ch); i !== -1; i = buf.indexOf(ch, i + 1)) {
      if (++n > 5000) throw Object.assign(new Error('too many JSON values'), { status: 400 });
    }
  }
}
const JSON_BIG_USER = express.json({ limit: '15mb', inflate: false, verify: fewJsonValues });
/* Путь сравниваем, как Express: без учёта регистра, «/» в конце не важна. */
const BIG_BODY_ROUTES = [
  ['POST', /^\/api\/admin\/products\/?$/i, 'admin'],
  ['PUT', /^\/api\/admin\/products\/[^/]+\/?$/i, 'admin'],
  ['PUT', /^\/api\/cms\/?$/i, 'admin'],
  ['POST', /^\/api\/reviews\/?$/i, 'user'],
  ['POST', /^\/api\/tryon\/?$/i, 'user']
];
app.use((req, res, next) => {
  const route = BIG_BODY_ROUTES.find(([method, re]) => method === req.method && re.test(req.path));
  if (!route) return JSON_SMALL(req, res, next);
  if (!req.user || (route[2] === 'admin' && req.user.role !== 'admin')) return next();
  return (route[2] === 'admin' ? JSON_BIG : JSON_BIG_USER)(req, res, next);
});
app.use(jsonCompression());

/* Заголовки безопасности на всех ответах.

   frame-ancestors / X-Frame-Options: сайт нельзя встроить в чужую
   страницу. Иначе админку показывали бы владельцу в невидимом фрейме
   и заставляли нажимать кнопки не глядя. Мини-приложением Telegram
   магазин не открывается — фрейм ему не нужен.

   Referrer-Policy: одноразовые коды входа приходят в адресе страницы
   (?tg_phone=…). Без этой строки адрес целиком уходил бы на любой
   внешний сайт, на который человек перешёл, — вместе с кодом.

   base-uri / object-src / form-action закрывают подмену базового
   адреса страницы, вставку плагинов и угон отправки форм. Скриптов
   эта политика не ограничивает: витрина собрана на встроенном коде,
   и строгая политика скриптов её сломала бы. */
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'");
  res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(self), microphone=()');
  /* robots.txt открывает роботам часть /api/ (каталог для отрисовки),
     но сам JSON в выдаче не нужен */
  if (req.path.startsWith('/api/')) res.setHeader('X-Robots-Tag', 'noindex');
  next();
});

/* ==========================================================
   ТЕХНИЧЕСКИЕ ОШИБКИ — ТОЛЬКО ВЛАДЕЛЬЦУ

   В сообщениях об ошибках 5xx лежат ответы платёжного шлюза, адреса
   и внутренние подробности. Покупателю это не нужно и вредно: он
   видит английский JSON от ЮKassa вместо понятного «что делать».

   Проверки формы (4xx) — наоборот, написаны ДЛЯ него: «укажите город»,
   «товара не осталось». Их не трогаем, иначе магазином нельзя будет
   пользоваться.

   Подменяем в одном месте, а не в тридцати шести обработчиках: так
   новый маршрут не сможет однажды проговориться.
   ========================================================== */
const CALM_ERROR = 'Не получилось — это сбой на нашей стороне. '
  + 'Отчёт уже ушёл в поддержку, мы разбираемся. '
  + 'Попробуйте, пожалуйста, через несколько часов.';

/* Кому показывать подробности. Роль admin — это ADMIN_EMAIL, служебный
   аккаунт магазина. Владелец заходит и под своей обычной почтой,
   поэтому есть ERROR_ADMINS: список адресов через запятую. Пусто —
   значит подробности видит только admin. */
function seesErrorDetails(user) {
  if (!user) return false;
  /* Только роль admin. Раньше сюда пускал и список ERROR_ADMINS по почте
     из профиля, но почту вписывают без подтверждения: покупатель с таким
     адресом увидел бы внутренние подробности сбоев. Владельцу они и так
     приходят в Telegram и в data/errors.log. */
  return user.role === 'admin';
}

app.use((req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => {
    const techFail = res.statusCode >= 500
      && body && typeof body === 'object' && body.error;
    if (!techFail) return json(body);
    /* failJson уже заменил внутреннюю ошибку русской фразой без подробностей */
    if (res.locals.safeError) return json(body);
    if (seesErrorDetails(req.user)) return json(body);
    /* Владельцу подробности приходят в Телеграм и в data/errors.log —
       здесь они просто не доезжают до чужого экрана. */
    return json({ error: CALM_ERROR });
  };
  next();
});

/* ==========================================================
   ОШИБКА В ОТВЕТЕ — ТОЛЬКО ПО-РУССКИ

   Наши проверки бросают ошибку со статусом и русским текстом
   («Укажите город», «Корзина пуста») — их показываем как есть.
   Всё остальное — сбой кода, базы или сети: «Cannot convert undefined
   or null to object», «Provided value cannot be bound…», «fetch
   failed». Раньше такое уходило на экран как есть (со статусом 400
   мимо обёртки выше — то есть ВСЕМ покупателям) и нигде не
   записывалось. Теперь человеку — русская фраза, владельцу — отчёт
   со стеком в Telegram (error-report.js) и строка в data/errors.log.
   ========================================================== */
const HAS_RU = /[А-Яа-яЁё]/;
function ownError(e) {
  const st = e && Number.isInteger(e.status) && e.status >= 400 && e.status < 600 ? e.status : 0;
  return st && HAS_RU.test(String((e && e.message) || '')) ? st : 0;
}
/** Текст ошибки для человека: свой русский — как есть, остальное — fallback. */
function humanText(e, fallback) {
  return ownError(e) ? String(e.message) : fallback;
}
function failJson(req, res, e, fallback, extra) {
  const own = ownError(e);
  if (!own) {
    process.stderr.write(`[${req.method} ${req.originalUrl}] ${(e && e.stack) || e}\n`);
    errors.report('express', e, {
      method: req.method,
      url: req.originalUrl || req.url,
      status: 500,
      ip: clientIp(req),
      user: req.user ? `${req.user.id} · ${req.user.email || ''}` : ''
    });
    res.locals.safeError = true;
  }
  const body = Object.assign({}, extra || {}, own
    ? { error: String(e.message), code: e.code }
    : { error: fallback });
  return res.status(own || 500).json(body);
}

async function telegramWebhookHandler(req, res) {
  try {
    if (!telegramBot.configured()) return res.sendStatus(404);
    if (!telegramBot.verifyWebhookSecret(req)) return res.sendStatus(401);
    await telegramBot.handleUpdate(req.body || {});
    res.json({ ok: true });
  } catch (e) {
    console.error('telegram webhook:', e.message);
    res.sendStatus(200);
  }
}

/* Bothost ждёт /webhook и /health; оставляем и старые пути */
app.post('/webhook', telegramWebhookHandler);
app.post('/api/telegram/webhook', telegramWebhookHandler);

function healthPayload() {
  let telegramGateway = false;
  try { telegramGateway = require('./telegram-gateway').configured(); } catch (_) {}
  return {
    ok: true,
    brand: 'Canvas',
    publicUrl: PUBLIC_URL,
    yookassa: yookassa.configured(),
    push: push.configured(),
    telegram: telegramBot.configured(),
    telegramBot: telegramBot.botUsername() || '',
    telegramGateway,
    /* Вход через Google настроен. Видно его не всем: только тем, кто пришёл
       не с российского адреса (VPN) — см. /api/auth/google/available. */
    google: googleIdToken.configured(),
    /* список сетей России для этого правила загружен */
    googleVpnCheck: ruNets.status().ready,
    smtp: smtpConfigured(),
    tryon: tryonServerConfigured(),
    cdek: cdek.configured(),
    /* Витрина спрашивает не «есть ли договор», а «есть ли что показать
       на карте». Это разные вопросы: точки у нас есть и без договора. */
    pvz: cdek.configured() || cdekOpen.ready(),
    pvzCount: cdekOpen.count(),
    migrate: require('./migrate').status(),
    time: new Date().toISOString()
  };
}

/* Всем — только то, что витрина читает при запуске (index.html: yookassa,
   telegramBot, smtp, cdek), и состояние переезда, пока он идёт. Что ещё
   подключено (push, Google, примерка, справочник ПВЗ), адрес и остальное —
   только админу: постороннему это подсказка, куда стучаться. */
function healthFor(req) {
  const full = healthPayload();
  /* админу — ещё и как сервер видит его запрос: цепочка прокси, выбранный
     адрес и список своих прокси (проверить, что адрес посетителя виден) */
  if (seesErrorDetails(req.user)) return Object.assign(full, { clientIp: ipDiagnostics(req) });
  return {
    ok: full.ok,
    yookassa: full.yookassa,
    telegramBot: full.telegramBot,
    smtp: full.smtp,
    cdek: full.cdek,
    migrate: full.migrate,
    time: full.time
  };
}

app.get('/health', (req, res) => {
  res.json(healthFor(req));
});

app.get('/api/health', (req, res) => {
  res.json(healthFor(req));
});

/* Яндекс Карты: можно ли поднять их API ещё раз сегодня. Бесплатный тариф —
   100 загрузок в сутки, за регулярное превышение ключ блокируют навсегда;
   счёт и лимит — в ymaps-quota.js. «Нет» — карты нет, пункты списком.

   Суточные 90 загрузок раньше мог выбрать кто угодно — 90 POST скриптом
   или с чужой страницы, и карта пунктов пропадала у всех покупателей до
   полуночи. Теперь слот берёт только своя страница (Sec-Fetch-Site, Origin),
   а с одного адреса — не больше 4 за 10 минут и 10 за сутки: покупателю
   хватает одного на заход, перезагрузки и «Повторить» — с запасом. Админ,
   проверяющий ключ, этим лимитом не ограничен. Сам счётчик квоты прежний —
   он бережёт ключ. */
function fromOwnPage(req) {
  const site = String(req.headers['sec-fetch-site'] || '');
  if (site && site !== 'same-origin') return false;
  const origin = String(req.headers.origin || '');
  if (!origin) return true;
  try {
    const o = new URL(origin);
    return CORS_ORIGINS.has(o.origin) || o.host === String(req.headers.host || '');
  } catch (_) {
    return false;
  }
}

app.post('/api/maps/yandex-slot', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!fromOwnPage(req)) return res.status(403).json({ ok: false });
  /* Адрес посетителя неизвестен (прокси его не передал) — счёт «на адрес»
     был бы один на всех, и карта пропадала бы у всего магазина после 4
     загрузок за 10 минут. Тогда считаем на аккаунт (visitorKey), а гостей —
     общим счётом: 40 за 10 минут и не больше YMAPS_GUESTS_DAY в сутки, чтобы
     скрипт без аккаунта не выбрал всю суточную квоту ключа (ymaps-quota.js,
     90) — остаток достаётся вошедшим покупателям. */
  if (!(req.user && req.user.role === 'admin')) {
    const k = visitorKey(req);
    const win = 10 * 60 * 1000;
    const dayMs = 24 * 60 * 60 * 1000;
    const burst = k
      ? hit('ymaps-slot', k, { limit: 4, windowMs: win })
      : hit('ymaps-slot:guests', '*', { limit: 4 * SHARED_FACTOR, windowMs: win });
    const day = !burst.ok ? burst : k
      ? hit('ymaps-slot-day', k, { limit: 10, windowMs: dayMs })
      : hit('ymaps-slot-day:guests', '*', { limit: YMAPS_GUESTS_DAY, windowMs: dayMs });
    if (!day.ok) return res.status(429).json({ ok: false });
  }
  let ok = false;
  try {
    ok = require('./ymaps-quota').take().ok;
  } catch (_) {
    ok = false;
  }
  res.json({ ok });
});

/* -------- отпечаток данных для «живого» опроса --------
   Витрина раньше раз в секунду качала весь каталог и раз в пять — всю CMS
   вместе с фото, просто чтобы сравнить и почти всегда ничего не менять.
   Теперь она сначала спрашивает эти короткие отпечатки и лезет за данными,
   только если что-то действительно изменилось. */
function sha(text) {
  return require('crypto').createHash('sha1').update(String(text)).digest('hex').slice(0, 16);
}

/** Отпечаток по СОДЕРЖИМОМУ, а не по updated_at: время в SQLite с точностью
 *  до секунды, и две правки подряд давали одинаковый штамп — вторая не доехала
 *  бы до витрины. Вместо самих картинок берём их длину: и дёшево, и меняется
 *  при любой замене фото. */
function stamp(sql) {
  try {
    const rows = db.prepare(sql).all();
    return sha(rows.map((r) => Object.values(r).join('')).join(''));
  } catch (_) {
    return '';
  }
}

app.get('/api/live-version', (_req, res) => {
  let cms = '';
  try {
    const row = db.prepare('SELECT data_json FROM cms WHERE id = 1').get();
    cms = sha((row && row.data_json) || '');
  } catch (_) {}
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    /* Берём только колонки, которые в таблице идут ДО img/gal_json: всё, что
       после них, SQLite достаёт, протаскиваясь через страницы переполнения с
       base64 — на сотне товаров это сотни мегабайт чтения на каждый опрос.
       Любую другую правку (фото, описание, наличие) ловит счётчик записей
       products.getRev(), он же различает две правки внутри одной секунды.
       Большие версии фото (server/hi/) приходят выкладкой, без записи в базу, —
       их отпечаток в конце, чтобы открытые вкладки получили и их. */
    products: stamp(`SELECT id, name, cat, gender, price, old_price, sku, sizes_json,
        stock_json, on_sale
      FROM products ORDER BY id`) + '.' + getRev() + (hiPhotos.sig() ? '.' + hiPhotos.sig() : ''),
    /* Та же осторожность, что и с товарами: в таблице reviews photos_json идёт
       раньше useful/verified/reply_*, поэтому берём только колонки ДО фото,
       а остальное отслеживает счётчик отзывов. */
    reviews: stamp(`SELECT id, product_id, user_email, author, rating, text,
        status, created_at, sku, user_id, size, fit
      FROM reviews ORDER BY id`) + '.' + require('./rev').read('reviews'),
    cms
  });
});

/* -------- catalog -------- */
app.get('/api/catalog', (_req, res) => {
  res.json({ products: media.publicCatalog({ all: false }) });
});

app.get('/api/catalog/all', adminRequired, (_req, res) => {
  res.json({ products: media.publicCatalog({ all: true }) });
});

app.get('/api/catalog/:id', (req, res) => {
  const p = getProduct(+req.params.id);
  if (!p) return res.status(404).json({ error: 'Не найден' });
  if (!p.on && !(req.user && req.user.role === 'admin')) {
    return res.status(404).json({ error: 'Не найден' });
  }
  res.json({ product: media.productToPublic(p) });
});

const STALE_PHOTO = 'Карточка открыта давно: часть фото уже изменили в другом месте. Обновите страницу и повторите.';

app.post('/api/admin/products', adminRequired, (req, res) => {
  try {
    const lost = [];
    const incoming = media.restoreProductImages(req.body || {}, lost);
    if (lost.length) return res.status(409).json({ error: STALE_PHOTO, code: 'PHOTO_STALE' });
    const product = upsertProduct(incoming);
    res.json({ product: media.productToPublic(product) });
  } catch (e) {
    failJson(req, res, e, 'Не удалось сохранить товар — попробуйте ещё раз');
  }
});

/* Порядок товаров в каталоге: админка → Каталог → «Порядок» присылает
   номера товаров так, как они должны стоять. Отдельный адрес, а не
   /api/admin/products/order: тот поймал бы маршрут «товар с номером». */
app.put('/api/admin/product-order', adminRequired, (req, res) => {
  try {
    const ids = req.body && req.body.ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 5000) {
      return res.status(400).json({ error: 'Нужен список товаров' });
    }
    res.json({ ok: true, order: setProductOrder(ids) });
  } catch (e) {
    failJson(req, res, e, 'Не удалось сохранить порядок — попробуйте ещё раз');
  }
});

app.put('/api/admin/products/:id', adminRequired, (req, res) => {
  try {
    /* номер не число («abc», 0) — раньше такой PUT молча заводил новый товар */
    if (!/^[1-9]\d{0,15}$/.test(String(req.params.id))) {
      return res.status(404).json({ error: 'Товар не найден — обновите страницу' });
    }
    const lost = [];
    const incoming = media.restoreProductImages({ ...(req.body || {}), id: +req.params.id }, lost);
    /* проверяем ДО записи: иначе битая ссылка уже осела бы в БД */
    if (lost.length) return res.status(409).json({ error: STALE_PHOTO, code: 'PHOTO_STALE' });
    const product = upsertProduct(incoming);
    res.json({ product: media.productToPublic(product) });
  } catch (e) {
    failJson(req, res, e, 'Не удалось сохранить товар — попробуйте ещё раз');
  }
});

app.delete('/api/admin/products/:id', adminRequired, (req, res) => {
  deleteProduct(+req.params.id);
  res.json({ ok: true });
});

/* -------- cms (без секретов на клиент) -------- */
app.get('/api/cms', (req, res) => {
  const cms = Object.assign({}, media.cmsToPublic(sanitizeCms(getCms() || defaultCms())));
  /* Заметки о клиентах (имя, телефон, пометка «Осторожный клиент») — только
     админу. Раньше они уходили каждому посетителю и оседали у него в
     localStorage вместе с остальной CMS. */
  if (!(req.user && req.user.role === 'admin')) {
    delete cms.customers;
    /* Промокоды — тоже только админу: раньше каждый посетитель видел все
       коды (и «для своих»), их лимиты и счётчики. Витрина проверяет
       введённый код через /api/promo/check. promosHidden — чтобы вкладка,
       где потом вошёл админ, при сохранении не стёрла коды на сервере. */
    cms.promos = [];
    cms.promosHidden = true;
  }
  res.json({ cms });
});

app.put('/api/cms', adminRequired, (req, res) => {
  const cur = getCms() || defaultCms();
  /* с витрины фото приходят ссылками /media/... — вернуть им исходный base64,
     иначе сохранение админки затёрло бы сами картинки адресами */
  const lost = [];
  const body = scrubCmsInput(media.restoreCmsImages(req.body || {}, cur, lost));
  /* Ссылка, которой в текущей CMS уже нет: страница админки открыта давно, а
     фото за это время заменили или удалили из другой вкладки. Сохранять
     нельзя — в БД вместо картинки лёг бы битый путь. */
  if (lost.length) {
    return res.status(409).json({
      error: 'Страница админки устарела: часть фото уже изменили в другом месте. Обновите страницу и повторите.',
      code: 'CMS_STALE'
    });
  }
  /* Вкладка админки, открытая ещё до переименования, хранит в памяти старое
     «Canvas» и при любом сохранении вернула бы его. Месяц после миграции
     такое старое имя не принимаем — переименование держится. */
  if (body.brand && String(body.brand.name || '').trim() === 'Canvas' &&
      cur.brand && cur.brand.name === 'Luxe Canvas' && brandRenamedRecently()) {
    body.brand = Object.assign({}, body.brand);
    delete body.brand.name;
  }
  const next = Object.assign({}, cur, body);
  if (body.brand) next.brand = Object.assign({}, cur.brand, body.brand);
  if (body.contacts) next.contacts = Object.assign({}, cur.contacts, body.contacts);
  if (body.legal) next.legal = Object.assign({}, cur.legal, body.legal);
  if (body.texts) next.texts = Object.assign({}, cur.texts, body.texts);
  if (body.shipping) next.shipping = Object.assign({}, cur.shipping, body.shipping);
  if (body.tryon) next.tryon = Object.assign({}, cur.tryon || {}, body.tryon);
  /* Заметки о клиентах витрина получает только у админа. Вкладка, где админ
     вошёл посреди сеанса, держит CMS без них (или с пустыми записями) — и её
     сохранение стёрло бы заметки на сервере. Поэтому сливаем по каждой
     записи и по полям: пришедшее поле заменяет старое, отсутствующее не
     трогает. null вместо записи — удалить её целиком (запрос на удаление ПДн). */
  const inCust = body.customers && typeof body.customers === 'object' ? body.customers : {};
  next.customers = Object.assign({}, cur.customers || {});
  for (const [email, row] of Object.entries(inCust)) {
    if (row === null) delete next.customers[email];
    else if (row && typeof row === 'object') next.customers[email] = Object.assign({}, next.customers[email] || {}, row);
  }
  /* Промокоды. Счётчик использований ведёт сервер (растёт при оплате), а
     вкладка админки держит цифру с момента открытия — её сохранение
     откатывало счётчик, и лимит кода переставал работать. Поэтому used у
     известного кода — всегда серверный. Вкладка, которая получила CMS ещё
     до входа админом, кодов не видела (promosHidden): её сохранение не
     удаляет коды, а только добавляет новые. */
  if (Array.isArray(body.promos) || body.promosHidden) {
    const curList = Array.isArray(cur.promos) ? cur.promos : [];
    /* код узнаём по id, а у записи без id — по самому коду */
    const keyOf = (p) => (p.id != null && p.id !== ''
      ? 'id:' + p.id : 'code:' + String(p.code || '').trim().toUpperCase());
    const byId = new Map(curList.filter((p) => p && typeof p === 'object').map((p) => [keyOf(p), p]));
    const inList = (Array.isArray(body.promos) ? body.promos : [])
      .filter((p) => p && typeof p === 'object')
      .map((p) => {
        const old = byId.get(keyOf(p));
        return Object.assign({}, p, { used: old ? (+old.used || 0) : (+p.used || 0) });
      });
    next.promos = body.promosHidden
      ? curList.concat(inList.filter((p) => !byId.has(keyOf(p))))
      : inList;
  }
  delete next.promosHidden;
  /* старая вкладка админки кладёт новое видео в слайды главной — переносим в каталог */
  moveVideoSlides(next);
  /* на всякий случай ещё раз вычистить секреты */
  const clean = scrubCmsInput(next);
  saveCms(clean);
  media.invalidateCms();
  res.json({ cms: media.cmsToPublic(sanitizeCms(clean)) });
});

/* Оригиналы фото товара — отдельные двоичные файлы, загружаемые частями. */
const hdPhotos = require('./hd-photos');
app.post('/api/admin/hd-photos', adminRequired, hdPhotos.start);
app.put('/api/admin/hd-photos/:id', adminRequired, express.raw({type:'application/octet-stream', limit:'768kb'}), hdPhotos.chunk);
app.post('/api/admin/hd-photos/:id/done', adminRequired, hdPhotos.finish);
app.get('/media/hd/:id', hdPhotos.serve);

/* -------- видео на главной --------
   Загрузка кусками: начать → куски по 8 МБ → готово. Тело куска — сырые
   байты (application/octet-stream): express.json его не трогает, и он
   потоком уходит прямо в файл. Ролик не пережимается — качество то же,
   что у оригинала. */
const videoLimit = (req, res, next) => {
  const rl = hit('video-up', req.user.id, { limit: 30, windowMs: 60 * 60 * 1000, label: 'Слишком много загрузок видео' });
  if (!rl.ok) return res.status(429).json({ error: rl.error });
  next();
};
const videoChunkLimit = (req, res, next) => {
  /* 300 МБ — это ~40 кусков; с запасом на повторы после обрывов связи */
  const rl = hit('video-chunk', req.user.id, { limit: 3000, windowMs: 60 * 60 * 1000, label: 'Слишком много кусков видео' });
  if (!rl.ok) return res.status(429).json({ error: rl.error });
  next();
};
app.post('/api/admin/video', adminRequired, videoLimit, video.start);
app.put('/api/admin/video/:id', adminRequired, videoChunkLimit, video.chunk);
app.post('/api/admin/video/:id/done', adminRequired, video.finish);
app.delete('/api/admin/video/:id', adminRequired, video.cancel);

/* -------- отзывы -------- */
app.get('/api/reviews', (req, res) => {
  const productId = req.query.productId || req.query.pid || null;
  res.json({ reviews: media.reviewsToPublic(reviews.listReviews(req.user, { productId })) });
});

app.post('/api/reviews', authRequired, (req, res) => {
  try {
    /* без адреса посетителя — на аккаунт (hitVisitor), а не один счёт на
       весь магазин: маршрут только для вошедших */
    const rl = hitVisitor('review-create', req, { limit: 8, windowMs: 60 * 60 * 1000, label: 'Слишком много отзывов' });
    if (!rl.ok) return res.status(429).json({ error: rl.error });
    const review = reviews.createReview(req.user, req.body || {});
    res.json({ review: media.reviewToPublic(review) });
  } catch (e) {
    failJson(req, res, e, 'Не удалось сохранить отзыв');
  }
});

app.post('/api/reviews/:id/vote', authRequired, (req, res) => {
  try {
    const review = reviews.voteReview(req.user, req.params.id);
    res.json({ review: media.reviewToPublic(review) });
  } catch (e) {
    failJson(req, res, e, 'Не удалось оценить отзыв');
  }
});

app.delete('/api/reviews/:id', authRequired, (req, res) => {
  try {
    reviews.deleteReview(req.user, req.params.id, { admin: req.user.role === 'admin' });
    res.json({ ok: true });
  } catch (e) {
    failJson(req, res, e, 'Не удалось удалить отзыв');
  }
});

app.get('/api/admin/reviews', adminRequired, (req, res) => {
  res.json({ reviews: media.reviewsToPublic(reviews.listReviews(req.user, { admin: true })) });
});

app.patch('/api/admin/reviews/:id', adminRequired, (req, res) => {
  try {
    const review = reviews.updateReviewAdmin(req.params.id, req.body || {});
    res.json({ review: media.reviewToPublic(review) });
  } catch (e) {
    failJson(req, res, e, 'Не удалось обновить отзыв');
  }
});

app.delete('/api/admin/reviews/:id', adminRequired, (req, res) => {
  try {
    reviews.deleteReview(req.user, req.params.id, { admin: true });
    res.json({ ok: true });
  } catch (e) {
    failJson(req, res, e, 'Не удалось удалить отзыв');
  }
});

/* Сколько будет стоить доставка при таком способе и в такой город.
   Витрина показывает эту цифру ещё до оплаты, и она обязана совпасть
   с той, что уйдёт в ЮKassa, — поэтому считает сервер, а не браузер. */
app.post('/api/delivery/quote', async (req, res) => {
  /* Маршрут открыт без входа и перебирает присланный список товаров —
     без лимита им можно было загрузить сервер одним скриптом. Живой
     человек на шаге доставки делает десятки запросов, не сотни. Без
     адреса посетителя — на аккаунт, а гостям — общим счётом (hitVisitor):
     иначе 240 запросов одного скрипта закрывали бы расчёт доставки, а с
     ним и оформление, всему магазину. Общего предела на всех тут нет: его
     выбрал бы тот же скрипт, и отказ получили бы все. Запросы в API СДЭК
     (новый город — расчёт от имени магазина) держит свой предел на всех
     вместе в ship-live.js: сверх него новый город считается по базовой
     цене, как при сбое СДЭК, а не отказом. */
  const rl = hitVisitor('delivery-quote', req, { limit: 240, windowMs: 10 * 60 * 1000, label: 'Слишком часто' });
  if (!rl.ok) return res.status(429).json({ error: rl.error });
  try {
    res.json(await quoteForCart({
      items: req.body.items,
      promoCode: req.body.promoCode,
      delivery: req.body.delivery,
      pvz: req.body.pvz,
      hint: req.body.hint,
      /* по адресу считаются неверные промокоды — подбор кодов перебором */
      who: promoWho(req)
    }));
  } catch (e) {
    failJson(req, res, e, 'Не удалось рассчитать доставку — попробуйте ещё раз');
  }
});

/* Промокод: витрина больше не получает список кодов в /api/cms, а
   спрашивает про введённый — в ответ только правило этого кода. Частота —
   по адресу, неверные коды считаются отдельно (checkPromo). */
app.post('/api/promo/check', (req, res) => {
  const rl = hitVisitor('promo-check', req, { limit: 60, windowMs: 10 * 60 * 1000, label: 'Слишком много попыток' });
  if (!rl.ok) return res.status(429).json({ ok: false, error: rl.error });
  try {
    const b = req.body || {};
    const out = checkPromo(b.code, b.subtotal, promoWho(req));
    if (out.status) return res.status(out.status).json({ ok: false, error: out.error });
    res.json(out);
  } catch (e) {
    failJson(req, res, e, 'Не удалось проверить промокод — попробуйте ещё раз');
  }
});

/* -------- CDEK pickup points -------- */
/* С ключами берём живой API — он точнее и знает про новые пункты сегодня.
   Без ключей и когда API не ответил — открытый справочник: вчерашние
   адреса лучше пустого экрана. Витрина разницы не видит. */
app.get('/api/cdek/cities', async (req, res) => {
  const q = String(req.query.q || '').trim();
  const geo = { lat: req.query.lat, lng: req.query.lng };
  const hasGeo = req.query.lat && req.query.lng;
  if (q.length < 2 && !hasGeo) return res.json({ cities: [] });
  if (cdek.configured()) {
    try {
      const live = await cdek.searchCities(q, geo);
      /* Пустой ответ живого API — ещё не «нет такого города»: он ищет строго
         по началу названия и не прощает опечаток. Справочник прощает, и
         пустой экран покупателю лучше не показывать. */
      if (live.length) return res.json({ cities: live });
    } catch (e) {
      console.warn('СДЭК города:', e.message, '— отвечаем из справочника');
    }
  }
  try {
    res.json({ cities: cdekOpen.searchCities(q, geo) });
  } catch (e) {
    res.status(502).json({ error: 'Не удалось получить список городов' });
  }
});

app.get('/api/cdek/deliverypoints', async (req, res) => {
  const args = {
    cityCode: req.query.city_code,
    lat: req.query.lat,
    lng: req.query.lng,
    q: req.query.q,
    limit: req.query.limit
  };
  if (cdek.configured()) {
    try {
      return res.json({ points: await cdek.deliveryPoints(args) });
    } catch (e) {
      console.warn('СДЭК пункты:', e.message, '— отвечаем из справочника');
    }
  }
  try {
    res.json({ points: cdekOpen.deliveryPoints(args) });
  } catch (e) {
    res.status(502).json({ error: 'Не удалось получить пункты выдачи' });
  }
});

/* -------- адрес курьера: точка на карте ↔ улица и дом (server/geo.js) -------- */
const geo = require('./geo');
const geoPoint = (q) => {
  const lat = +q.lat;
  const lng = +q.lng;
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
    ? { lat, lng } : null;
};
app.get('/api/geo/reverse', async (req, res) => {
  /* Карту двигают, но запрос уходит, только когда она остановилась, —
     живому человеку за десять минут хватает и сотни. Без адреса посетителя
     этот счёт (и у /api/geo/search) один на весь магазин, и так оставляем:
     это предел того, что наш сервер шлёт за всех в бесплатные Photon и
     Nominatim (к Nominatim geo.js и так ходит не чаще раза в 1,1 с, а
     подсказки идут прямо в Photon). Цена: скрипт в ползапроса в секунду
     выбирает запас, и до конца окна адрес под булавкой и подсказки у
     курьерской доставки не работают ни у кого — адрес вписывают в поля
     руками, заказ это не останавливает. */
  const rl = hit('geo', clientIp(req), { limit: 300, windowMs: 10 * 60 * 1000, label: 'Слишком часто' });
  if (!rl.ok) return res.status(429).json({ error: rl.error });
  const pt = geoPoint(req.query);
  if (!pt) return res.status(400).json({ error: 'Нужны координаты' });
  try {
    res.json({ place: await geo.reverse(pt.lat, pt.lng) });
  } catch (e) {
    res.status(502).json({ error: 'Не удалось определить адрес' });
  }
});
app.get('/api/geo/search', async (req, res) => {
  const rl = hit('geo', clientIp(req), { limit: 300, windowMs: 10 * 60 * 1000, label: 'Слишком часто' });
  if (!rl.ok) return res.status(429).json({ error: rl.error });
  try {
    res.json({ items: await geo.search(req.query.q, geoPoint(req.query) || {}) });
  } catch (e) {
    res.status(502).json({ error: 'Поиск адреса не ответил' });
  }
});

/* -------- try-on: ключи только на сервере -------- */
app.post('/api/tryon', authRequired, async (req, res) => {
  try {
    /* ключ — аккаунт и адрес: без адреса посетителя это просто счёт на
       аккаунт, общим на весь магазин он не становится */
    const rl = hit('tryon', `${req.user.id}|${clientIp(req)}`, {
      limit: 15,
      windowMs: 60 * 60 * 1000,
      label: 'Слишком много примерок'
    });
    if (!rl.ok) return res.status(429).json({ error: rl.error });
    const out = await runTryon({
      personImage: req.body && req.body.personImage,
      /* с витрины фото вещи приходит ссылкой /media/... — внешнему сервису
         примерки относительный путь недоступен, отдаём саму картинку */
      garmentImage: media.resolveMediaUrl(req.body && req.body.garmentImage),
      productId: req.body && req.body.productId,
      productName: req.body && req.body.productName,
      brand: req.body && req.body.brand
    });
    res.json(out);
  } catch (e) {
    failJson(req, res, e, 'Примерка не получилась — попробуйте ещё раз');
  }
});

/* Вход, регистрация, «Забыли пароль», ссылка из письма, Google — предел
   за 15 минут. Адрес посетителя известен — на адрес, как всегда. Нет —
   общим счётом гостей с пределом в SHARED_FACTOR раз выше (hitGuests): с
   одним «адресом» на всех 20 входов за 15 минут закрывали вход паролем
   всему магазину.

   Счёта на аккаунт, как в hitVisitor, тут нет, даже если вошли. Аккаунт
   заводится без подтверждения почты и сразу с входом, и такие счета
   плодились бы сами: каждый новый аккаунт регистрировал бы следующие 8, а
   с сотней аккаунтов подбор паролей, письма сброса и хэши bcrypt шли бы в
   сотню раз быстрее. Вошедшему эти адреса и не нужны.

   Общий счёт гостей скрипт всё равно может выбрать — и тогда без входа
   остались бы все. Поэтому вход в аккаунт из браузера, где в него уже
   входили (кука lc_kd, known-device.js), считается отдельно — на этот
   аккаунт, с прежним пределом: так входят только в свой аккаунт, чужой
   пароль этим счётом не подобрать. Кука другого аккаунта, поддельная,
   старая или битая запись, незнакомая почта — общий счёт гостей, как без
   куки: по ответу не узнать, есть ли такая почта.

   Все такие входы вместе — не больше, чем у гостей (предел × SHARED_FACTOR),
   сверх — общий счёт гостей. Кука выдаётся и при регистрации, так что
   сотня свежих аккаунтов иначе приносила бы сотню раз по 20 проверок
   пароля (bcrypt) за 15 минут — нагрузка на весь сервер, а не только на
   вход. */
function knownBrowserKey(req) {
  try {
    const kd = require('./known-device');
    if (!kd.entries(req).length) return '';
    /* аккаунт ищем ровно как login() в auth.js */
    const row = findByEmail((req.body || {}).email);
    return row && kd.proofFor(req, row.id, row.password_hash) ? 'kd:' + row.id : '';
  } catch (_) {
    /* база занята и т. п. — общий счёт гостей, а не 500 */
    return '';
  }
}

function authRateLimit(scope, limit) {
  const opts = { limit, windowMs: 15 * 60 * 1000, label: 'Слишком много попыток' };
  return (req, res, next) => {
    const c = clientIpInfo(req);
    const own = !c.known && scope === 'auth-login' ? knownBrowserKey(req) : '';
    let rl;
    if (c.known) rl = hit(scope, c.ip, opts);
    else if (own) {
      rl = hit(scope, own, opts);
      if (rl.ok && !hit(scope + ':kd', '*', Object.assign({}, opts, { limit: limit * SHARED_FACTOR })).ok) rl = hitGuests(scope, opts);
    } else rl = hitGuests(scope, opts);
    if (!rl.ok) return res.status(429).json({ error: rl.error });
    next();
  };
}

/* -------- ошибки из браузера --------
   Страница сама присылает сюда свои сбои: без этого поломка в JS видна
   только покупателю, который просто уйдёт и ничего не скажет. */
/* -------- переезд на другой сервер --------
   Старый сервер отдаёт папку данных новому. Работает, только пока задан
   MIGRATE_TOKEN (на время переезда), и только с этим ключом. Лимит по
   clientIp считает только неверные ключи (migrate.js): без адреса
   посетителя он один на всех, и раньше десять чужих запросов закрывали
   выгрузку и новому серверу с верным ключом. */
app.get('/api/migrate/export', require('./migrate').exportHandler(db, { hit, clientIp }));

/* Адрес открыт всем, поэтому у него свой лимит с одного адреса (за 15 минут
   и за сутки), а у его сообщений в Telegram — своя часовая квота
   (error-report.js): поток выдуманных «ошибок у покупателя» больше не глушит
   отчёты о настоящих падениях. Тексты из браузера режем — в журнал и в
   Telegram идёт ровно столько, чтобы узнать ошибку. */
const clientErrorLimit = (req, res, next) => {
  /* 30 за 15 минут — прежний лимит, как раньше. Суточный появился в аудите:
     без адреса посетителя он был бы один на весь магазин, и 120 отчётов за
     сутки от одного сломанного браузера глушили бы все остальные — тогда его
     нет (поток и так держат 30 за 15 минут и квота Telegram в error-report).
     А 30 за 15 минут без адреса — один счёт на весь магазин, и так
     оставляем: это только отчёты для нас, покупатель отказа не замечает. */
  const ipi = clientIpInfo(req);
  const ip = ipi.ip;
  const rl = hit('client-error', ip, { limit: 30, windowMs: 15 * 60 * 1000 });
  const day = rl.ok && ipi.known ? hit('client-error-day', ip, { limit: 120, windowMs: 24 * 60 * 60 * 1000 }) : rl;
  if (!day.ok) return res.status(429).json({ error: 'Слишком часто' });
  next();
};

app.post('/api/client-error', clientErrorLimit, (req, res) => {
  const b = req.body || {};
  const msg = String(b.message || '').trim();
  /* «Script error. (?:0)» — ошибка в чужом скрипте, браузер спрятал подробности;
     починить по ней нечего. Страница их уже не шлёт, а это — для вкладок,
     открытых до обновления. */
  const opaque = /^script error\.?( \(\?:0\))?$/i.test(msg);
  /* пустое и запредельное не принимаем: эндпоинт открытый */
  if (msg && msg.length < 2000 && !opaque) {
    errors.report('client', { message: msg.slice(0, 300), stack: String(b.stack || '').slice(0, 1500) }, {
      page: String(b.page || '').slice(0, 300),
      browser: String(req.headers['user-agent'] || '').slice(0, 200),
      ip: clientIp(req),
      user: String(b.user || '').slice(0, 120)
    });
  }
  res.json({ ok: true });
});

/* -------- auth -------- */
app.post('/api/auth/register', authRateLimit('auth-register', 8), async (req, res) => {
  try {
    const user = await register(req.body || {});
    claimOrdersForUser(user);
    const token = signUser(user);
    setAuthCookie(res, token);
    res.json({ user: publicUser(user), token });
  } catch (e) {
    failJson(req, res, e, 'Не удалось создать аккаунт — попробуйте ещё раз');
  }
});

app.post('/api/auth/login', authRateLimit('auth-login', 20), async (req, res) => {
  try {
    /* req — по его кукам видно браузер, где в аккаунт уже входили: чужая
       блокировка подбора пароля его не держит (auth.js, known-device.js) */
    const user = await login(req.body || {}, { req });
    claimOrdersForUser(user);
    const token = signUser(user);
    setAuthCookie(res, token);
    res.json({ user: publicUser(user), token });
  } catch (e) {
    failJson(req, res, e, 'Не удалось войти — попробуйте ещё раз');
  }
});

app.post('/api/auth/forgot', authRateLimit('auth-forgot', 8), async (req, res) => {
  try {
    /* req — по его кукам виден браузер, где в аккаунт уже входили; ip — у
       каждого источника свой суточный счёт писем (password-reset.js) */
    const ipi = clientIpInfo(req);
    const out = await requestPasswordReset(req.body && req.body.email, { req, ip: ipi.known ? ipi.ip : '' });
    res.json(out);
  } catch (e) {
    /* «Почта не настроена» и «письмо не ушло» написаны для покупателя
       («напишите нам — поможем вручную») — общая обёртка 5xx не должна
       подменять их на «сбой, попробуйте через несколько часов» */
    markUserSafe(res, e);
    failJson(req, res, e, 'Не удалось отправить ссылку для сброса пароля', { needTelegram: !!e.needTelegram, smtp: smtpConfigured() });
  }
});

/* -------- страница из письма (/reset?t=…) --------
   Токен из письма сам по себе пароль не меняет: им можно только показать
   код или получить одноразовый билет. Пароль меняется отдельным запросом. */
const resetLinkRoute = (scope, limit, run) =>
  [authRateLimit(scope, limit), (req, res) => {
    try {
      res.json(run(req.body || {}));
    } catch (e) {
      failJson(req, res, e, 'Не получилось — запросите ссылку ещё раз');
    }
  }];

app.post('/api/auth/reset/open', ...resetLinkRoute('reset-open', 40, (b) => openResetLink(b.token)));
app.post('/api/auth/reset/code', ...resetLinkRoute('reset-code', 20, (b) => revealCode(b.token)));
app.post('/api/auth/reset/ticket', ...resetLinkRoute('reset-ticket', 20, (b) => issueTicket(b.token)));
app.post('/api/auth/reset/check', ...resetLinkRoute('reset-check', 30, (b) => checkTicket(b.ticket)));

app.post('/api/auth/reset', authRateLimit('auth-reset', 12), async (req, res) => {
  try {
    const body = req.body || {};
    const user = await resetPassword({
      email: body.email,
      code: body.code,
      ticket: body.ticket,
      password: body.password,
      /* неверные коды считаются на пару «почта + адрес» */
      ip: clientIp(req)
    });
    claimOrdersForUser(user, user.email);   /* код из письма доказал почту */
    const token = signUser(user);
    setAuthCookie(res, token);
    res.json({ user: publicUser(user), token, ok: true });
  } catch (e) {
    failJson(req, res, e, 'Не удалось сменить пароль');
  }
});

const OAUTH_STATE_COOKIE = 'lc_oauth_state';

/* Вход через Google — только с VPN (решение владельца 18.11.2026; убирали
   его 05.10.2026 из-за 406-ФЗ). Пришёл с российского адреса — кнопки нет,
   а маршруты входа отвечают отказом. С заграничного (VPN или человек за
   границей) — вход работает как раньше. Адрес не разобрать или список сетей
   ещё не загружен — тоже отказ: «только с VPN» строже, чем «всем».

   Окно входа спрашивает здесь, рисовать ли кнопку. Ответ не кэшируем:
   VPN включают и выключают на ходу. */
app.get('/api/auth/google/available', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!googleIdToken.configured()) return res.json({ available: false, reason: 'off' });
  const ru = ruNets.isRussianIp(clientIp(req));
  if (ru !== false) return res.json({ available: false, reason: ru ? 'ru' : 'unknown' });
  res.json({ available: true, clientId: googleIdToken.clientId() });
});

/* Старый вход Google переадресацией (GET /api/auth/google → callback).
   Витрина им не пользуется: кнопка Google идёт через POST
   /api/auth/google/token. Ошибки отдаём коротким кодом в ?auth_err=, а не
   текстом: витрина показывает только знакомые коды своими словами — чужой
   текст в адресе на экран не попадёт (аудит 2026-12-09). Коды: google —
   вход не удался, google_vpn — нужен VPN. */
const googleErr = (res, code) => res.redirect('/?auth_err=' + (code || 'google') + '#home');

app.use('/api/auth/google', (req, res, next) => {
  const ru = ruNets.isRussianIp(clientIp(req));
  if (ru === false) return next();
  const msg = ru
    ? 'Вход через Google сейчас недоступен — войдите по эл. почте и паролю'
    : 'Вход через Google сейчас недоступен — войдите по эл. почте и паролю';
  if (req.method === 'GET') return googleErr(res, ru ? 'google_vpn' : 'google');
  res.status(403).json({ error: msg, needVpn: !!ru });
});

app.get('/api/auth/google', (req, res) => {
  try {
    if (!googleAuth.configured()) return googleErr(res);
    const state = require('crypto').randomBytes(16).toString('hex');
    const secure = String(PUBLIC_URL || '').startsWith('https');
    res.setHeader(
      'Set-Cookie',
      `${OAUTH_STATE_COOKIE}=${encodeURIComponent(state)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secure ? '; Secure' : ''}`
    );
    res.redirect(googleAuth.authUrl(state));
  } catch (e) {
    console.error('Google start:', e.message);
    googleErr(res);
  }
});

app.get('/api/auth/google/callback', async (req, res) => {
  try {
    const code = String(req.query.code || '');
    const state = String(req.query.state || '');
    const cookie = String(req.headers.cookie || '');
    const m = cookie.match(new RegExp('(?:^|; )' + OAUTH_STATE_COOKIE + '=([^;]+)'));
    let expected = '';
    try { expected = m ? decodeURIComponent(m[1]) : ''; } catch (_) {}
    res.setHeader('Set-Cookie', `${OAUTH_STATE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    if (!code || !state || !expected || state !== expected) return googleErr(res);
    const tokens = await googleAuth.exchangeCode(code);
    const profile = await googleAuth.fetchProfile(tokens.access_token);
    if (!profile.email && !profile.googleId) return googleErr(res);
    if (profile.email && profile.emailVerified === false) return googleErr(res);
    const user = await upsertGoogleUser(profile);
    claimOrdersForUser(user, profile.emailVerified ? profile.email : '');
    const token = signUser(user);
    /* Только HttpOnly-кука. Токен в адресе (/#google_token=…) убран: такую
       ссылку можно было собрать со своим токеном и прислать — открывший
       молча входил в чужой аккаунт (аудит 2026-12-09). */
    setAuthCookie(res, token);
    res.redirect('/#home');
  } catch (e) {
    console.error('Google callback:', e.message);
    googleErr(res);
  }
});

/* Вход через кнопку Google (Identity Services).
   Браузер присылает подписанный ID-токен, сервер проверяет подпись
   публичными ключами Google. Секретный ключ приложения тут не нужен. */
app.post('/api/auth/google/token', authRateLimit('google-token', 30), async (req, res) => {
  try {
    const profile = await googleIdToken.verifyIdToken((req.body || {}).credential);
    if (!profile.emailVerified) {
      return res.status(403).json({ error: 'Подтвердите email в Google' });
    }
    const user = await upsertGoogleUser(profile);
    claimOrdersForUser(user, profile.email);   /* emailVerified проверен выше */
    const token = signUser(user);
    setAuthCookie(res, token);
    res.json({ user: publicUser(user), token });
  } catch (e) {
    failJson(req, res, e, 'Вход через Google не удался — попробуйте ещё раз');
  }
});

/* -------- корзина, избранное и прочие мелочи покупателя --------
   Лежат на сервере, чтобы один аккаунт видел одно и то же с телефона
   и с компьютера. Товары, заказы и отзывы синхронизировались и раньше,
   а это оставалось только в браузере. */
app.get('/api/me/prefs', authRequired, (req, res) => {
  try {
    res.json(userPrefs.getPrefs(req.user.id));
  } catch (e) {
    failJson(req, res, e, 'Не удалось загрузить настройки');
  }
});

app.put('/api/me/prefs', authRequired, (req, res) => {
  try {
    res.json(userPrefs.savePrefs(req.user.id, req.body || {}));
  } catch (e) {
    failJson(req, res, e, 'Не удалось сохранить настройки');
  }
});

app.post('/api/auth/logout', (req, res) => {
  /* «Выйти» гасит и сам токен: он живёт 30 дней, и копия, оставшаяся в
     чужом браузере или журнале, пускала бы дальше. token_ver общий для
     аккаунта — выходят все его устройства. */
  if (req.user && req.user.id) {
    try { require('./auth').revokeSessions(req.user.id); } catch (e) { console.warn('logout revoke:', e.message); }
  }
  clearAuthCookie(res);
  res.json({ ok: true });
});

/* ---- телефон + OTP через бота ---- */
/* Вход через Telegram убран целиком (406-ФЗ, решение владельца 05.10.2026):
   коды по телефону шли только через бота, а бот — иностранный сервис.
   Маршруты входа по телефону, по коду из бота и по контакту отвечают 410 —
   одинаково для любого номера, так что по ответу не узнать, чей он. Админ
   входит по эл. почте и паролю или по одноразовой ссылке «Админка» из бота
   (/api/auth/telegram-admin — она остаётся). */
const TG_LOGIN_OFF = 'Вход через Telegram отключён — войдите по эл. почте и паролю';
for (const p of ['/api/auth/phone', '/api/auth/device-code', '/api/auth/telegram-phone']) {
  app.use(p, (_req, res) => res.status(410).json({ error: TG_LOGIN_OFF, tgLoginOff: true }));
}

app.post('/api/auth/phone/start', async (req, res) => {
  try {
    const { startPhoneAuth } = require('./otp');
    const out = await startPhoneAuth(req.body && req.body.phone);
    res.json(out);
  } catch (e) {
    failJson(req, res, e, 'Не удалось начать вход по телефону');
  }
});

app.post('/api/auth/phone/send', async (req, res) => {
  try {
    const { sendPhoneCode } = require('./otp');
    const out = await sendPhoneCode(req.body && req.body.phone);
    res.json(out);
  } catch (e) {
    failJson(req, res, e, 'Не удалось отправить код', { needOpenBot: !!e.needOpenBot });
  }
});

app.get('/api/auth/phone/status', (req, res) => {
  try {
    const { phoneAuthStatus } = require('./otp');
    res.json(phoneAuthStatus(req.query && req.query.phone));
  } catch (e) {
    failJson(req, res, e, 'Не удалось проверить вход', { linked: false });
  }
});

/* совместимость со старым клиентом */
app.post('/api/auth/phone/send-legacy-start', async (req, res) => {
  try {
    const { startPhoneAuth } = require('./otp');
    const out = await startPhoneAuth(req.body && req.body.phone);
    res.json(out);
  } catch (e) {
    failJson(req, res, e, 'Не удалось начать вход');
  }
});

app.post('/api/auth/phone/verify', (req, res) => {
  try {
    const { verifyOtp } = require('./otp');
    const body = req.body || {};
    const { phone, chatId } = verifyOtp(body.phone, body.code);
    let user = upsertUserByPhone({
      phone,
      name: body.name,
      last: body.last,
      via: 'telegram-otp'
    });
    claimOrdersForUser(user);
    user = linkOwnerChat(chatId, user, phone);
    const token = signUser(user);
    setAuthCookie(res, token);
    res.json({ user: publicUser(user), token, ok: true });
  } catch (e) {
    failJson(req, res, e, 'Не удалось проверить код', { wrong: !!e.wrong });
  }
});

/** Запрос кода: сайт помечает номер как ожидающий (2 мин). */
app.post('/api/auth/device-code/request', async (req, res) => {
  try {
    const { requestDeviceLogin } = require('./otp');
    /* Лимиты кода входа (здесь и в otp.js: device-req-ip, device-verify-ip,
       device-verify-route) считают по clientIp — без адреса посетителя
       одним счётом на весь магазин, и так оставляем. Код — 4 цифры, и без
       адреса только эти счета держат подбор кодов сразу по многим номерам:
       на аккаунт или с пределом выше подбор шёл бы быстрее, а это вход в
       чужой аккаунт. (Сейчас эти маршруты и так отвечают 410 — вход через
       Telegram отключён выше.) */
    const ip = clientIp(req);
    const out = await requestDeviceLogin(req.body && req.body.phone, { ip, via: 'site' });
    res.json(out);
  } catch (e) {
    authLog('code_request_error', { error: e.message, ip: clientIp(req) });
    failJson(req, res, e, 'Не удалось запросить код', e.payload);
  }
});

/** Вход по коду с другого устройства. */
app.post('/api/auth/device-code', async (req, res) => {
  try {
    const { verifyDeviceLoginCode } = require('./otp');
    const { findById, findByPhone } = require('./auth');
    const body = req.body || {};
    /* по clientIp, без адреса — общий счёт: см. /api/auth/device-code/request */
    const ip = clientIp(req);
    const lim = hit('device-verify-route', ip, {
      limit: 40,
      windowMs: 15 * 60 * 1000,
      label: 'Слишком много попыток'
    });
    if (!lim.ok) {
      authLog('login_fail', { reason: 'route_rate', ip });
      return res.status(429).json({ error: lim.error });
    }
    const meta = verifyDeviceLoginCode(body.code, body.phone, { ip });
    const { phone, userId, chatId, gotPhoneMsgId, codeMsgId } = meta;
    let user = null;
    if (userId) user = findById(userId);
    if (!user && phone) user = findByPhone(phone);
    if (!user && phone) {
      user = upsertUserByPhone({ phone, via: 'device-code' });
    }
    if (!user) {
      authLog('login_fail', { phone, reason: 'user_not_found', ip });
      return res.status(400).json({ error: 'Аккаунт не найден — запросите код снова', wrong: true });
    }
    claimOrdersForUser(user);
    user = linkOwnerChat(chatId, user, phone);
    try {
      await telegramBot.notifyDeviceLoginSuccess(chatId, { gotPhoneMsgId, codeMsgId });
    } catch (e) {
      console.warn('device-code success notify:', e.message);
    }
    const isNew = !String(user.name || '').trim() || !String(user.last_name || '').trim();
    const token = signUser(user);
    setAuthCookie(res, token);
    res.json({ user: publicUser(user), token, ok: true, isNew });
  } catch (e) {
    failJson(req, res, e, 'Не удалось проверить код', { wrong: !!e.wrong });
  }
});

/** Вход по ссылке после регистрации через Telegram (контакт). */
app.post('/api/auth/telegram-phone', (req, res) => {
  try {
    const tokenIn = String((req.body && req.body.token) || '').trim();
    const user = redeemTgPhoneToken(tokenIn);
    const isNew = !String(user.name || '').trim() || !String(user.last_name || '').trim();
    claimOrdersForUser(user);
    const token = signUser(user);
    setAuthCookie(res, token);
    res.json({ user: publicUser(user), token, isNew });
  } catch (e) {
    failJson(req, res, e, 'Не удалось войти');
  }
});

const knownDevice = require('./known-device');
app.get('/api/auth/me', (req, res) => {
  /* adev: у устройства есть ключ «Админ по ссылке» в куке — витрина сама
     позовёт /api/auth/admin-device, даже если её localStorage стёрли */
  const adev = !!adminInvite.deviceByKey(adminInvite.readDeviceCookie(req));
  if (!req.user) return res.json(adev ? { user: null, adev } : { user: null });
  /* Сессия живая — значит, в этом браузере в аккаунт уже входили. Куку об
     этом (known-device.js) выдаём и здесь, а не только при входе: сессии,
     открытые до неё, иначе получили бы её лишь при следующем входе паролем —
     как раз тогда, когда почту могут закрыть подбором. */
  if (!knownDevice.proofFor(req, req.user.id, req.user.password_hash)) {
    knownDevice.remember(req, res, req.user.id, req.user.password_hash);
  }
  res.json(adev ? { user: publicUser(req.user), adev } : { user: publicUser(req.user) });
});

/* -------- админ по ссылке (server/admin-invite.js) -------- */
app.get('/api/admin/invites', adminRequired, (_req, res) => {
  res.json(adminInvite.listAll());
});

app.post('/api/admin/invites', adminRequired, (req, res) => {
  try {
    const { code, expiresAt } = adminInvite.createInvite(req.user, req.body && req.body.note);
    const url = shopUrlFromRequest(req) + '/?admin_invite=' + encodeURIComponent(code);
    res.json(Object.assign({ url, expiresAt }, adminInvite.listAll()));
  } catch (e) {
    failJson(req, res, e, 'Не удалось создать ссылку — попробуйте ещё раз');
  }
});

app.delete('/api/admin/invites/:id', adminRequired, (req, res) => {
  adminInvite.revokeInvite(req.params.id);
  res.json(adminInvite.listAll());
});

app.delete('/api/admin/devices/:id', adminRequired, (req, res) => {
  adminInvite.revokeDevice(req.params.id);
  res.json(adminInvite.listAll());
});

/* Открыли ссылку-приглашение: права админа без всякой формы — аккаунту, в
   который уже вошли на этом устройстве, или новому. Плюс ключ устройства. */
app.post('/api/auth/admin-invite', (req, res) => {
  try {
    const { user, key } = adminInvite.claimInvite(req.body && req.body.code, req.user, req.headers['user-agent']);
    const token = signUser(user);
    setAuthCookie(res, token);
    adminInvite.setDeviceCookie(res, key);
    res.json({ user: publicUser(user), token, deviceKey: key });
  } catch (e) {
    failJson(req, res, e, 'Не удалось войти по ссылке');
  }
});

/* Устройство с ключом: вошли — этот аккаунт админ, не вошли — входим в
   аккаунт устройства. Ключ — из тела (localStorage) или из куки. */
app.post('/api/auth/admin-device', (req, res) => {
  try {
    const bodyKey = String((req.body && req.body.key) || '').slice(0, 200);
    const cookieKey = adminInvite.readDeviceCookie(req);
    let key = '';
    let user = null;
    const info = {};
    for (const k of [bodyKey, cookieKey]) {
      if (k && !user) { user = adminInvite.useDevice(k, req.user, info); if (user) key = k; }
    }
    if (!user) {
      if (cookieKey) adminInvite.clearDeviceCookie(res);
      return res.status(401).json({ error: 'Ключ устройства больше не действует', code: 'ADEV_OFF' });
    }
    /* Правило владельца остаётся: на устройстве с ключом любой вошедший
       аккаунт — админ. Но аккаунт, который админом не был, — в журнал и
       владельцу в Telegram: так видно, если на устройство помощника
       подсунули вход в чужой аккаунт (аудит 2026-12-09). */
    if (info.lifted) {
      authLog('admin_device_lift', {
        device: info.device && info.device.id,
        label: info.device && info.device.label,
        user: user.id,
        email: user.email,
        ip: clientIp(req)
      });
      telegramBot.notifyOwnerAdminDevice({ device: info.device, user })
        .catch((e) => console.warn('admin device notify:', e.message));
    }
    const token = signUser(user);
    setAuthCookie(res, token);
    /* кука пропала или в ней старый ключ — ставим заново; localStorage
       стёрли — ключ вернётся витрине в ответе */
    if (key !== cookieKey) adminInvite.setDeviceCookie(res, key);
    res.json({ user: publicUser(user), token, deviceKey: key });
  } catch (e) {
    failJson(req, res, e, 'Не удалось войти');
  }
});

app.put('/api/auth/profile', authRequired, (req, res) => {
  try {
    const body = req.body || {};
    const user = updateProfile(req.user.id, {
      name: body.name,
      last: body.last,
      middle: body.middle,
      email: body.email,
      phone: body.phone
    });
    const token = signUser(user);
    setAuthCookie(res, token);
    res.json({ user: publicUser(user), token, ok: true });
  } catch (e) {
    failJson(req, res, e, 'Не удалось сохранить профиль');
  }
});

app.get('/api/auth/telegram', (req, res) => {
  const bot = telegramBot.botUsername() || '';
  if (!req.user) return res.json({ linked: false, conflict: false, bot });
  const { telegramStatusForUser, issueLinkStart } = require('./tg-users');
  const st = telegramStatusForUser(req.user);
  /* start — подписанная ссылка привязки на час (см. tg-users.issueLinkStart).
     Голый номер аккаунта бот больше не принимает. */
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    linked: st.linked,
    conflict: !!st.conflict,
    bot,
    start: issueLinkStart(req.user.id),
    at: st.at || null
  });
});

/** Вход в админку по одноразовой ссылке из бота (только владелец TELEGRAM_CHAT_ID).
 *  mode: 'current' — права аккаунту, в котором уже вошли на этом устройстве
 *  (страница спросила «Сделать админом?»); без него — аккаунт, выбранный
 *  в прошлый раз, привязанный к чату или служебный ADMIN_EMAIL. */
app.post('/api/auth/telegram-admin', (req, res) => {
  try {
    const token = String((req.body && req.body.token) || req.query.t || '').trim();
    const mode = req.body && req.body.mode === 'current' ? 'current' : '';
    const info = {};
    const user = redeemTgAdminToken(token, { mode, current: req.user, info });
    if (info.lifted) {
      authLog('tg_admin_lift', { user: user.id, email: user.email, chat: info.chatId, ip: clientIp(req) });
      telegramBot.notifyOwnerTgAdminLift(user).catch((e) => console.warn('tg admin lift notify:', e.message));
    }
    const jwt = signUser(user);
    setAuthCookie(res, jwt);
    res.json({ user: publicUser(user), token: jwt });
  } catch (e) {
    failJson(req, res, e, 'Не удалось войти в админку');
  }
});

function shopUrlFromRequest(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0].trim();
  if (!host) return PUBLIC_URL;
  const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  let proto = xfProto || (req.secure ? 'https' : 'http');
  if (!/localhost|127\.0\.0\.1/i.test(host) && proto === 'http') proto = 'https';
  const origin = `${proto}://${host}`.replace(/\/$/, '');
  if (/localhost|127\.0\.0\.1/i.test(host)) return origin;
  if (/^https:\/\//i.test(origin)) return origin;
  return PUBLIC_URL;
}

/* -------- checkout / orders -------- */

/* Частота «Оформить» и «Оплатить» — по аккаунту и по адресу. Каждое
   оформление бронирует склад, каждая оплата — платёж в ЮKassa: без предела
   скрипт держал бы склад «проданным» и забивал ЮKassa запросами. Живому
   человеку с ошибками в форме хватает с запасом. Админ — без пределов. */
function orderRateOk(req, res, scope, what, { perUser, perIp }) {
  if (req.user && req.user.role === 'admin') return true;
  const windowMs = 10 * 60 * 1000;
  const label = 'Слишком много попыток';
  const ip = clientIp(req);
  const a = req.user && req.user.id ? hit(scope + '-u', req.user.id, { limit: perUser, windowMs, label }) : { ok: true };
  /* без адреса посетителя — на аккаунт или общим счётом гостей (hitVisitor) */
  const b = hitVisitor(scope + '-ip', req, { limit: perIp, windowMs, label });
  const rl = !a.ok ? a : b;
  if (rl.ok) return true;
  rateLimitAlert(what, req.user, ip);
  res.status(429).json({ error: rl.error });
  return false;
}

/* Ошибка ЮKassa, которую можно показать покупателю как есть («ЮKassa не
   ответила, попробуйте через минуту»): иначе общая обёртка заменила бы её
   на «попробуйте через несколько часов» — неправду о минутном сбое. */
function markUserSafe(res, e) {
  if (e && e.userSafe) res.locals.safeError = true;
}

app.post('/api/checkout', authRequired, async (req, res) => {
  if (!orderRateOk(req, res, 'checkout', 'оформление заказа', { perUser: 20, perIp: 60 })) return;
  try {
    const body = req.body || {};
    const result = await createCheckoutOnce({
      items: body.items,
      guest: body.guest,
      pvz: body.pvz,
      delivery: body.delivery,
      promoCode: body.promoCode,
      payMethod: body.payMethod,
      user: req.user,
      publicUrl: shopUrlFromRequest(req)
    }, req.get('Idempotency-Key') || body.clientKey);
    res.json(result.order ? Object.assign({}, result, { order: media.orderToPublic(result.order) }) : result);
  } catch (e) {
    markUserSafe(res, e);
    failJson(req, res, e, 'Не удалось оформить заказ — попробуйте ещё раз. Если повторится, напишите нам.');
  }
});

function ownPaymentNotice(body) {
  const id = body && body.object && body.object.id;
  if (typeof id !== 'string' || !/^[0-9a-z][0-9a-z-]{15,63}$/i.test(id)) return false;
  try {
    return !!db.prepare('SELECT 1 FROM orders WHERE yookassa_id = ? LIMIT 1').get(id);
  } catch (_) {
    return false;
  }
}

app.post('/api/yookassa/webhook', async (req, res) => {
  /* Каждое уведомление — запрос к API ЮKassa с ключами магазина. Поток
     чужих запросов с одного адреса дальше не пускаем: 429 для ЮKassa — то
     же, что сбой, она повторит уведомление позже. */
  /* Без адреса отправителя счёт общий (hitVisitor) — и чужой поток мог бы
     задержать настоящие уведомления. Поэтому уведомление о платеже, который
     магазин сам создал (его id есть в заказах), тогда идёт мимо общего
     счёта: подобрать id чужого платежа посторонний не может. Но свой id
     покупатель знает (он в ответе на оформление и в ссылке на оплату), а
     неоплаченный платёж handleWebhook не запоминает — каждый повтор шёл бы
     в API ЮKassa. Поэтому на один платёж — не больше 10 за 10 минут:
     столько повторов одного платежа ЮKassa не шлёт. */
  const ownId = !clientIpInfo(req).known && ownPaymentNotice(req.body) ? String(req.body.object.id) : '';
  const rl = ownId
    ? hit('yk-webhook-id', ownId, { limit: 10, windowMs: 10 * 60 * 1000, label: 'Слишком часто' })
    : hitVisitor('yk-webhook', req, { limit: 120, windowMs: 10 * 60 * 1000, label: 'Слишком часто' });
  if (!rl.ok) return res.status(429).json({ ok: false, error: 'rate_limited' });
  try {
    const out = await handleWebhook(req.body);
    /* Двести в ответ ЮKassa читает как «доставлено» и больше не повторяет.
       Поэтому успехом отвечаем только на настоящий успех: если заказ не
       нашёлся или суммы не сошлись, отдаём 503 — уведомление придёт ещё
       раз, и у сбоя будет второй шанс разрешиться сам. */
    if (out && out.ok === false) {
      return res.status(503).json(out);
    }
    res.json(out);
  } catch (e) {
    console.error('webhook', e);
    res.status(503).json({ ok: false, error: 'webhook failed' });
  }
});

app.post('/api/orders/:num/pay', authOptional, async (req, res) => {
  if (!orderRateOk(req, res, 'order-pay', 'открытие оплаты', { perUser: 30, perIp: 60 })) return;
  try {
    const accessToken = String(
      (req.body && req.body.accessToken) || req.query.t || req.headers['x-order-token'] || ''
    );
    const result = await ensurePayment(
      req.params.num,
      req.user,
      accessToken,
      shopUrlFromRequest(req),
      /* способ, выбранный на шаге оплаты заказа; пусто — как было */
      req.body && req.body.payMethod
    );
    res.json(result && result.order ? Object.assign({}, result, { order: media.orderToPublic(result.order) }) : result);
  } catch (e) {
    markUserSafe(res, e);
    failJson(req, res, e, 'Не удалось открыть оплату — попробуйте ещё раз через минуту.');
  }
});

/* ---- push-уведомления ----
   Ключ отдаём всем: он публичный по устройству, им браузер шифрует подписку.
   Сама подписка — только вошедшим: без аккаунта некому её адресовать. */
app.get('/api/push/key', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ key: push.publicKey() });
});

app.post('/api/push/subscribe', authRequired, (req, res) => {
  try {
    push.save((req.body && req.body.subscription) || req.body, req.user.id, req.headers['user-agent']);
    res.json({ ok: true });
  } catch (e) {
    failJson(req, res, e, 'Не удалось включить уведомления');
  }
});

app.post('/api/push/unsubscribe', authOptional, (req, res) => {
  /* Отписку разрешаем и без входа: человек мог выйти из аккаунта, а адрес
     устройства всё равно надо убрать — иначе ему продолжат приходить чужие
     уведомления. Адрес знает только владелец устройства, подделать нечего. */
  push.drop((req.body && req.body.endpoint) || '');
  res.json({ ok: true });
});

app.get('/api/orders/mine', authRequired, async (req, res) => {
  try {
    /* неоплаченные — сперва сверяем с ЮKassa (не дольше 2,5 с), иначе
       оплаченный заказ висел в списке с «Оплатить», пока не откроют сам заказ */
    await syncPendingForUser(req.user);
    res.json({ orders: media.ordersToPublic(listOrdersForUser(req.user)) });
  } catch (e) {
    failJson(req, res, e, 'Не удалось загрузить заказы — обновите страницу через минуту.');
  }
});

app.get('/api/orders/:num', authOptional, async (req, res) => {
  /* Весь обработчик — под try: сбой базы в async-маршруте Express 4 не
     ловит сам, и запрос висел бы до таймаута без ответа и без отчёта. */
  try {
    const num = String(req.params.num || '');
    let order = getOrderByNum(num);
    if (!order) return res.status(404).json({ error: 'Не найден' });

    const accessToken = String(req.query.t || req.headers['x-order-token'] || '');
    if (!canAccessOrder(order, req.user, accessToken)) {
      return res.status(403).json({ error: 'Нет доступа' });
    }

    const isAdmin = !!(req.user && req.user.role === 'admin');
    /* Ошибка ЮKassa не должна вешать запрос: отдаём заказ как есть. */
    try {
      /* таймер на витрине дошёл до нуля — решаем по заказу сразу (вещи снова
         в каталоге или заказ оплачен), не дожидаясь минутного обхода */
      await settleOverdueOrder(order.num);
      order = getOrderByNum(num) || order;
      if (req.query.sync === '1' || order.payStatus === 'pending') {
        order = (await syncPaymentStatus(order.num)) || order;
      }
    } catch (e) {
      console.warn('order sync:', e.message);
    }
    res.json({ order: media.orderToPublic(toPublicOrder(order, { admin: isAdmin })) });
  } catch (e) {
    failJson(req, res, e, 'Не удалось открыть заказ — обновите страницу через минуту.');
  }
});

app.post('/api/orders/:num/cancel', authOptional, (req, res) => {
  try {
    const accessToken = String(
      (req.body && req.body.accessToken) || req.query.t || req.headers['x-order-token'] || ''
    );
    const order = cancelOrderBuyer(req.params.num, req.user, accessToken);
    res.json({ order: media.orderToPublic(order) });
  } catch (e) {
    failJson(req, res, e, 'Не удалось отменить заказ');
  }
});

app.post('/api/orders/:num/return', authOptional, (req, res) => {
  try {
    const accessToken = String(
      (req.body && req.body.accessToken) || req.query.t || req.headers['x-order-token'] || ''
    );
    const order = requestReturnBuyer(req.params.num, req.user, accessToken);
    res.json({ order: media.orderToPublic(order) });
  } catch (e) {
    failJson(req, res, e, 'Не удалось оформить возврат');
  }
});

app.get('/api/admin/orders', adminRequired, (_req, res) => {
  res.json({ orders: media.ordersToPublic(listAllOrders()) });
});

app.patch('/api/admin/orders/:num', adminRequired, async (req, res) => {
  try {
    const order = await updateOrderAdmin(req.params.num, req.body || {});
    if (!order) return res.status(404).json({ error: 'Не найден' });
    res.json({ order: media.orderToPublic(order) });
  } catch (e) {
    failJson(req, res, e, 'Не удалось сохранить заказ');
  }
});

/* Зарегистрированные аккаунты. Список клиентов собирается из заказов, и
   тот, кто завёл аккаунт, но ещё ничего не купил, в админке не показывался
   вовсе — а именно такому чаще всего и нужно выдать права. */
app.get('/api/admin/users', adminRequired, (_req, res) => {
  const rows = db.prepare(
    'SELECT id, email, name, last_name, phone, role, no_intro FROM users ORDER BY id'
  ).all();
  res.json({
    users: rows.map((r) => ({
      id: r.id,
      email: r.email,
      name: [r.name, r.last_name].filter(Boolean).join(' ').trim(),
      phone: r.phone || '',
      admin: r.role === 'admin',
      noIntro: introOff(r)
    }))
  });
});

/* Заставка «знак + LUXE CANVAS» для одного покупателя: off — не показывать.
   Галочка в карточке клиента; покупатель увидит правку при следующем
   заходе, когда витрина обновит его аккаунт. */
app.put('/api/admin/users/intro', adminRequired, (req, res) => {
  const email = String((req.body && req.body.email) || '').trim().toLowerCase();
  const user = email && findByEmail(email);
  if (!user) return res.status(404).json({ error: 'Аккаунта с такой почтой нет' });
  const off = !!(req.body && req.body.off);
  db.prepare('UPDATE users SET no_intro = ? WHERE id = ?').run(off ? 1 : 0, user.id);
  res.json({ user: publicUser(findByEmail(email)) });
});

/* Выдать или снять права администратора. Ищем по почте: в админке под рукой
   именно она, а не внутренний номер. */
app.put('/api/admin/users/role', adminRequired, (req, res) => {
  const email = String((req.body && req.body.email) || '').trim().toLowerCase();
  const wantAdmin = !!(req.body && req.body.admin);
  const user = email && findByEmail(email);
  if (!user) return res.status(404).json({ error: 'Аккаунта с такой почтой нет' });
  /* Себя не трогаем: иначе одним промахом можно остаться без единого админа. */
  if (req.user && +req.user.id === +user.id) {
    return res.status(400).json({ error: 'Свои собственные права менять нельзя' });
  }
  const updated = setUserRole(user.id, wantAdmin ? 'admin' : 'user');
  authLog('role_change', { by: req.user && req.user.email, email, admin: wantAdmin });
  res.json({ user: publicUser(updated) });
});

app.get('/api/admin/customers', adminRequired, (_req, res) => {
  const orders = listAllOrders();
  const map = {};
  for (const o of orders) {
    const key = (o.email || o.phone || o.customerName || 'guest').toLowerCase();
    if (!map[key]) {
      map[key] = { name: o.customerName, email: o.email, phone: o.phone, orders: 0, sum: 0 };
    }
    map[key].orders += 1;
    map[key].sum += o.price || 0;
  }
  res.json({ customers: Object.values(map) });
});

/* -------- картинки из БД отдельными файлами --------
   Внутри JSON лежал base64: браузер не мог его кэшировать и качал заново при
   каждом опросе. Теперь в JSON только адрес с хэшем содержимого, а сам файл
   отдаётся один раз и живёт в кэше навсегда. */
const IMMUTABLE = 'public, max-age=31536000, immutable';

function sendImage(res, found) {
  if (!found) return res.status(404).end();
  res.setHeader('Content-Type', found.mime);
  /* Картинка отдаётся с домена магазина. SVG, открытый по прямой ссылке,
     исполнил бы свой скрипт в нашем окне и прочёл токен входа из
     localStorage — достаточно прислать владельцу ссылку. Песочница
     запрещает картинке любой скрипт и выдаёт ей чужое происхождение;
     в <img> на витрине картинки от этого показываются как прежде. */
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', IMMUTABLE);
  res.setHeader('Content-Length', found.buf.length);
  res.end(found.buf);
}

app.get('/media/p/:id/:file', (req, res) => {
  const hash = String(req.params.file).split('.')[0];
  sendImage(res, media.findProductImage(req.params.id, hash));
});

app.get('/media/cms/:file', (req, res) => {
  const hash = String(req.params.file).split('.')[0];
  /* CMS из базы читается, только если картинки ещё нет в памяти (media.js) */
  sendImage(res, media.findCmsImage(hash, () => sanitizeCms(getCms() || defaultCms())));
});

app.get('/media/rv/:id/:file', (req, res) => {
  const hash = String(req.params.file).split('.')[0];
  sendImage(res, media.findReviewImage(req.params.id, hash));
});

app.get('/media/o/:num/:file', (req, res) => {
  const hash = String(req.params.file).split('.')[0];
  sendImage(res, media.findOrderImage(req.params.num, hash));
});

/* Большие версии фото товаров — файлами из server/hi/ (см. hi-photos.js):
   витрина докачивает их в фоне для увеличения на весь экран. */
app.get('/media/hi/:file', hiPhotos.serve);

/* Видео на главной лежат файлами (см. video.js). Range обязателен: без
   ответа 206 Safari на iPhone ролик не играет вовсе, а остальные браузеры
   не могут перемотать и качают файл целиком. */
app.get('/media/v/:file', video.serve);

/* static */
const publicDir = path.join(__dirname, '..', 'public');
/* Страница — со своей отметкой версии в <head> (build-stamp.js) */
const indexHandler = serveTextFile(path.join(publicDir, 'index.html'), {
  deps: buildStamp.WATCH_PATHS,
  transform: (buf) => buildStamp.withBuildMeta(buf.toString('utf8'))
});
/* Главная, /product/<id>-…, /catalog/<раздел> и sitemap.xml — свои адреса и
   разметка для Яндекса и Google (server/seo.js). До static: те же пути. */
require('./seo').mount(app, { publicUrl: PUBLIC_URL, getCms });
app.get('/api-bridge.js', serveTextFile(path.join(publicDir, 'api-bridge.js')));
/* Знакомство открывается при каждом входе, а express.static отдаёт его без
   сжатия: 78 КБ вместо ~22 в br. Кэш и ETag те же — no-cache с проверкой. */
app.get('/onboarding.html', serveTextFile(path.join(publicDir, 'onboarding.html')));
/* Воркер — с отметкой версии магазина последней строкой. Браузер узнаёт об
   обновлении, только когда /sw.js изменился хоть на байт, а обычный выкат
   меняет index.html и не трогает sw.js. Без отметки уже открытая вкладка и
   установленное приложение жили на старом коде, пока их не перезагрузят
   руками (Иван, 02.12: кнопка дёргалась на вкладке, открытой ещё до выката
   с исправлением). Теперь каждый выкат — новый воркер, а страница сверяет
   свою отметку с /api/build и, если устарела, перезагружается в безопасный
   момент (см. «service worker и обновления» в index.html). */
app.get('/sw.js', serveTextFile(path.join(publicDir, 'sw.js'), {
  deps: buildStamp.WATCH_PATHS,
  transform: buildStamp.withBuildLine
}));
/* Отметка версии, с которой сервер отдаёт витрину сейчас. Под /api/ воркер
   не заглядывает — ответ всегда из сети. */
app.get('/api/build', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ build: buildStamp.buildStamp(), boot: buildStamp.BOOT });
});
app.use(express.static(publicDir, {
  extensions: ['html'],
  /* Картинки товаров лежат под именами с хешем и правда не меняются — их держим
     в кэше долго. HTML перепроверяем всегда, иначе правки не доедут до покупателя.
     А вот знак бренда — исключение, и на нём мы уже обожглись: он лежит под
     постоянным именем /logo.png, файл заменили, но у всех, кто заходил раньше,
     ещё неделю показывался старый. Такие файлы обязаны перепроверяться; с ETag
     это стоит одного ответа «не изменилось» на 22 КБ картинки. */
  setHeaders(res, filePath) {
    const p = String(filePath).replace(/\\/g, '/');
    const alwaysCheck =
      /\.html?$/i.test(p) ||
      /\/(logo|logo-white|apple-touch-icon)\.png$/i.test(p) ||
      /* sw.js — критично: застрянет в кэше, и установленное приложение перестанет
         получать обновления совсем, достучаться до него будет уже нечем. */
      /\/(favicon\.svg|sw\.js|manifest\.webmanifest)$/i.test(p);
    res.setHeader('Cache-Control', alwaysCheck ? 'no-cache' : 'public, max-age=604800');
  }
}));
/* Браузер сам просит эти адреса на каждой странице. Своего файла у них
   не было, и каждый такой запрос проваливался в catch-all ниже, получая
   весь index.html — 567 КБ вместо иконки, да ещё и по два раза за загрузку. */
app.get('/favicon.ico', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=604800');
  res.status(204).end();
});
/* Поисковикам: витрина открыта, служебное — нет, и где карта сайта.
   Адрес карты — от PUBLIC_URL, то есть luxecanvas.ru (см. public-url.js). */
app.get('/robots.txt', (_req, res) => {
  res.type('text/plain').send([
    'User-agent: *',
    'Allow: /',
    /* Товары, тексты и отзывы витрина берёт из этих ответов. Закрытые, они
       не доходили до Google при отрисовке: у робота нет localStorage, и
       вместо товара он видел пустой каталог «Здесь появятся новые вещи».
       Опрос версии — чтобы открытая страница не перекачивала всё по кругу.
       «$» — ровно этот адрес; более длинное правило главнее Disallow. */
    'Allow: /api/health$',
    'Allow: /api/catalog$',
    'Allow: /api/cms$',
    'Allow: /api/reviews$',
    'Allow: /api/live-version$',
    'Disallow: /api/',
    'Disallow: /media/o/',
    'Disallow: /reset.html',
    /* Яндексу: эти параметры страницу не меняют (возврат с оплаты и его
       ключ t, входы из бота и по ссылке, ошибка входа, метки рекламы и
       ysclid, который Яндекс дописывает сам) — не считать такие адреса
       разными страницами */
    'Clean-param: paid&t&tg_admin&tg_phone&admin_invite&from&auth_err&utm_source&utm_medium&utm_campaign&utm_content&utm_term&utm_referrer&yclid&ysclid&gclid&fbclid',
    '',
    `Sitemap: ${PUBLIC_URL}/sitemap.xml`,
    ''
  ].join('\n'));
});
/* Карта сайта (/sitemap.xml) — в server/seo.js: главная, разделы и товары. */

/* Всё, что похоже на файл (есть расширение), но до сюда долетело — значит
   такого файла нет. Отдаём 404, а не страницу: иначе опечатка в пути или
   иконка, которую браузер ищет сам, стоят покупателю полмегабайта трафика. */
const FILE_LIKE = /\.[a-z0-9]{1,8}$/i;
const seoPages = require('./seo');
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  if (FILE_LIKE.test(req.path)) return res.status(404).end();
  /* Остальное — адреса, которых нет: витрина та же, но с кодом 404 и
     noindex (server/seo.js), иначе /abc, /catalog и любая опечатка жили в
     поиске дублями главной. Все настоящие входы — «/» с ?… и #…, товары,
     разделы, файлы — обработаны выше. Не собралась страница — как раньше. */
  try {
    seoPages.notFound(req, res);
  } catch (e) {
    console.error('[SEO] 404:', e && e.message);
    if (!res.headersSent) indexHandler(req, res);
  }
});

app.use((err, req, res, next) => {
  /* Ошибки разбора запроса (body-parser): тело больше лимита (256 КБ, у
     адресов с фото — 15 МБ) — 413, битый JSON — 400, сжатое тело там, где
     его не ждём, — 415. Это не сбой сервера: отвечаем с тем же кодом
     по-русски и в отчёты о падениях не шлём. Свои русские 4xx — как есть. */
  const st = err && Number(err.status || err.statusCode);
  if (Number.isInteger(st) && st >= 400 && st < 500) {
    /* ответ уже ушёл — дописать нечего, соединение закроет Express */
    if (res.headersSent) return next(err);
    const own = /[А-Яа-яЁё]/.test(String(err.message || ''));
    return res.status(st).json({
      error: own ? String(err.message)
        : st === 413 ? 'Слишком большой файл — уменьшите фото и повторите'
        : st === 404 ? 'Не нашли — обновите страницу'
        : 'Не получилось прочитать запрос — обновите страницу и повторите'
    });
  }
  /* console.error перехвачен, но там нет ни адреса, ни пользователя —
     поэтому шлём отдельно, с контекстом запроса. */
  process.stderr.write('[500] ' + (err && err.stack ? err.stack : err) + '\n');
  errors.report('express', err, {
    method: req.method,
    url: req.originalUrl || req.url,
    status: 500,
    ip: clientIp(req),
    user: req.user ? `${req.user.id} · ${req.user.email || ''}` : ''
  });
  res.status(500).json({
    error: seesErrorDetails(req.user)
      ? 'Сбой на сервере. Подробности со стеком — в Telegram, в чате ошибок.'
      : CALM_ERROR
  });
});

/* Неизвестный адрес под /api/ — короткий JSON 404, а не HTML-страница
   Express «Cannot GET …»: от /api/ витрина ждёт только JSON. Стоит после
   всех маршрутов; обработчику ошибок выше он не мешает. */
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Не найдено' });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Canvas → ${PUBLIC_URL}`);
  console.log(`Listening 0.0.0.0:${PORT}`);
  console.log(`DB ready · ЮKassa: ${yookassa.configured() ? 'ON' : 'OFF (keys missing)'} · СДЭК: ${cdek.configured() ? 'ON' : 'OFF'}`);
  const mailMod = require('./mail');
  console.log(`Почта: ${mailMod.mailMode()}`);
  mailMod.mailWarnings().forEach((line) => console.warn(line));
  console.log(
    `Ошибки → ${errors.enabled() ? 'Telegram, чат ' + errors.chatId() : 'только data/errors.log'}`
  );
  startBackupSchedule();
  /* Уборка роликов, которые убрали с главной. Не на каждом сохранении:
     удаляем только то, на что CMS не ссылается уже неделю (см. video.gc). */
  const videoGc = () => video.gc(getCms);
  setTimeout(videoGc, 60 * 1000).unref?.();
  setInterval(videoGc, 6 * 3600 * 1000).unref?.();
  /* Справочник ПВЗ поднимаем сразу: первая же карта в оформлении должна
     показать точки, а не спиннер на 16 мегабайт. Загрузка идёт фоном и
     старт сервера не задерживает. */
  try { cdekOpen.boot(); } catch (e) { console.warn('Справочник ПВЗ:', e.message); }
  /* Карточки, которые едут вместе с кодом. Каждая заводится ровно один раз;
     что владелец сделает с ней дальше — правки, снятие с продажи, удаление —
     отсюда уже не трогается. */
  try { seedProducts.run(); } catch (e) { console.warn('Посев товаров:', e.message); }
  /* На запуске с локальным адресом бота не поднимаем.
     Иначе он идёт за обновлениями тем же токеном, что и рабочий сервер, и
     Telegram начинает отдавать их то одному, то другому: владельцу летит
     поток «ошибка на сервере», а живой бот отвечает покупателям через раз.
     TELEGRAM_POLLING=1 оставляет возможность поднять его вручную. */
  const botForced = String(process.env.TELEGRAM_POLLING || '') === '1';
  if (isLocal(PUBLIC_URL) && !botForced) {
    console.log(`Telegram: бот не запущен — локальный адрес ${PUBLIC_URL}`);
  } else if (require('./migrate').holdTelegram() && !botForced) {
    console.log('Telegram: бот не запущен — идёт переезд, обновления забирает старый сервер (снять MIGRATE_TOKEN)');
  } else {
    /* Бот поднялся (сразу или после повторов) — можно сообщить админам, что
       магазин перезапустился уже на новой версии. Внутри сверка отпечатка:
       если в public ничего не менялось, обычный перезапуск пройдёт молча.
       Пока бота нет, не сообщаем: сообщение не дойдёт, а отпечаток сгорит. */
    const announce = () => deployNotice.run({ url: PUBLIC_URL })
      .then((r) => {
        if (!r) return;
        if (r.sent) console.log(`Выкат: сообщил админам (${r.sent} из ${r.of}), версия ${r.stamp}`);
        else console.log(`Выкат: не сообщал — ${r.reason}`);
      })
      .catch((e) => console.error(e));
    telegramBot.boot(PUBLIC_URL, announce).catch((e) => console.error(e));
  }
  let lastCdekSync = 0;
  /* Неоплаченные — с вопросом к ЮKassa (см. expireUnpaidOrdersChecked).
     Запросы к ней идут по сети, поэтому следующий обход не стартует,
     пока не закончился предыдущий. */
  let payTickBusy = false;
  const tick = () => {
    if (!payTickBusy) {
      payTickBusy = true;
      expireUnpaidOrdersChecked()
        .catch((e) => console.warn('expire unpaid:', e.message))
        .finally(() => { payTickBusy = false; });
    }
    if (!cdek.configured()) return;
    if (Date.now() - lastCdekSync < 5 * 60 * 1000) return;
    lastCdekSync = Date.now();
    syncCdekOrderStatuses().catch((e) => console.warn('cdek status sync:', e.message));
  };
  tick();
  setInterval(tick, 60 * 1000).unref?.();
});

/* ==========================================================
   ПЛАВНАЯ ОСТАНОВКА

   При выкате хостинг останавливает старый контейнер сигналом SIGTERM.
   Раньше процесс умирал сразу (а запущенный первым в контейнере — наоборот,
   сигнала не слышал и ждал, пока его убьют), и обрывались запросы в полёте:
   оформление заказа, вебхук оплаты. Теперь новых соединений не принимаем,
   начатые запросы дожидаемся — не дольше 8 секунд (Docker ждёт 10, потом
   убивает), закрываем базу и выходим. Второй сигнал — выход сразу.
   ========================================================== */
function shutdown(signal) {
  const finish = () => {
    try { require('./db').closeDb(); } catch (_) {}
    process.exit(0);
  };
  if (stopping) return finish();
  stopping = true;
  console.log(`[STOP] ${signal}: дожидаемся начатых запросов и закрываем базу`);
  setTimeout(() => {
    console.warn('[STOP] за 8 с не все запросы закончились — выходим');
    finish();
  }, 8000);
  server.close(finish);
  /* Соединения keep-alive иначе держали бы close() ещё 5 секунд после
     последнего ответа: закрываем каждое, как только начатый на нём запрос
     закончился. */
  if (typeof server.closeIdleConnections === 'function') {
    server.closeIdleConnections();
    setInterval(() => server.closeIdleConnections(), 250);
  }
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
