/**
 * Сброс пароля.
 *
 * Два пути от одного письма, и оба ведут в одну запись:
 *   1) «Получить код» на странице /reset — 6 цифр вводятся руками на сайте
 *      (нужен, когда почта открыта на телефоне, а сайт — на компьютере);
 *   2) «Перейти на сайт» — страница меняет токен из письма на одноразовый
 *      билет, сайт проверяет его сам и сразу просит новый пароль.
 *
 * Кода в самом письме нет: он выдаётся только по нажатию на странице. Так
 * подсмотренный из-за плеча предпросмотр письма ничего не даёт.
 * Telegram — исключение: там переписка и так за паролем устройства.
 *
 * Посторонний не должен срывать смену пароля (аудит, второй круг, SA-02):
 *   - повторный запрос на тот же адрес, пока прежний живой, его не заменяет:
 *     та же ссылка, тот же код, тот же билет; письмо уходит повторно не
 *     чаще раза в 2 минуты и не больше 5 писем на адрес за сутки (браузеру,
 *     где в аккаунт уже входили, — до 10). Сверх этого ответ тот же 200,
 *     только без письма;
 *   - неверные коды считаются на пару «почта + адрес»: после предела ввод
 *     кода закрыт только этому адресу, а запрос, ссылка и билет живут;
 *   - «запроса нет», «код истёк» и «код неверный» — один и тот же ответ.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { DATA_DIR, db } = require('./db');
const {
  findByEmail, findById, isPlaceholderEmail,
  checkNewPassword, clearLoginFails, forgetLinkedDevices
} = require('./auth');
const { findLinkByUser } = require('./tg-users');
const { smtpConfigured, sendMail } = require('./mail');
const { resetEmail } = require('./mail-templates');
const { isValidPublicHttps } = require('./public-url');
const knownDevice = require('./known-device');

const FILE = path.join(DATA_DIR, 'password-resets.json');
const TTL_MS = 20 * 60 * 1000;
const TTL_MIN = Math.round(TTL_MS / 60000);
/* Билет живёт меньше ссылки: его уже держит открытая вкладка сайта. */
const TICKET_TTL_MS = 15 * 60 * 1000;
/* Неверных кодов с одного адреса на одну почту — за час. */
const MAX_CODE_TRIES = 8;
const CODE_TRIES_WINDOW_MS = 60 * 60 * 1000;
/* Со всех адресов на одну почту — за сутки. Живому человеку столько не
   нужно; это предел для перебора 6 цифр с сотен адресов сразу. Ссылку и
   билет он не трогает. */
const MAX_CODE_TRIES_EMAIL = 100;
const CODE_TRIES_EMAIL_WINDOW_MS = 24 * 3600 * 1000;
const CODE_FAILS_KEEP = 20000;
/* Сколько раз можно показать код по одной ссылке — от перебора чужой ссылки */
const MAX_REVEALS = 5;
/* Письма на один адрес: не чаще раза в 2 минуты и не больше 5 за сутки.
   Браузеру, где в этот аккаунт уже входили, — до 10 за сутки: чужие
   запросы не оставят хозяина без письма. */
const RESEND_GAP_MS = 2 * 60 * 1000;
const MAILS_PER_DAY = 5;
const MAILS_PER_DAY_KNOWN = 10;
const DAY_MS = 24 * 3600 * 1000;
const MAILS_FILE = path.join(DATA_DIR, 'password-reset-mails.json');

function load() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; }
  catch (_) { return {}; }
}
function save(map) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(map, null, 2), 'utf8');
}

/** Просроченные записи не должны лежать в файле годами. */
function sweep(map) {
  const now = Date.now();
  let dirty = false;
  for (const key of Object.keys(map)) {
    if (!map[key] || now > (map[key].exp || 0)) {
      delete map[key];
      dirty = true;
    }
  }
  return dirty;
}

/* ---- сколько писем ушло на каждый адрес ----
   Время отправки по адресу за последние сутки. Отдельный файл: запрос живёт
   20 минут, а счёт писем — сутки. Пишем через временный файл, чтобы сбой
   записи не обнулил счёт. */
function loadMails() {
  try {
    const m = JSON.parse(fs.readFileSync(MAILS_FILE, 'utf8'));
    return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
  } catch (_) {
    return {};
  }
}
function saveMails(map) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = MAILS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(map), 'utf8');
  fs.renameSync(tmp, MAILS_FILE);
}
function freshMails(list, now) {
  return (Array.isArray(list) ? list : [])
    .filter((t) => Number.isFinite(t) && t <= now + 60 * 1000 && now - t < DAY_MS);
}
function pruneMails(map, now) {
  for (const k of Object.keys(map)) {
    const list = freshMails(map[k], now);
    if (list.length) map[k] = list;
    else delete map[k];
  }
}

/* ---- неверные коды: на пару «почта + адрес» и на почту целиком ----
   В памяти. После перезапуска счёт начинается заново — это не страшно:
   окна короткие, а предел по адресу у маршрута свой (index.js). */
const codeFails = new Map();

function codeWindow(row, now) {
  return row && now <= row.resetAt ? row : null;
}

/** Сколько мс ещё ждать с вводом кода этой почте с этого адреса (0 — можно). */
function codeLockedMs(email, ip) {
  const rec = codeFails.get(email);
  if (!rec) return 0;
  const now = Date.now();
  let wait = 0;
  const total = codeWindow(rec.total, now);
  if (total && total.count >= MAX_CODE_TRIES_EMAIL) wait = total.resetAt - now;
  const one = codeWindow(rec.ips.get(ip), now);
  if (one && one.count >= MAX_CODE_TRIES) wait = Math.max(wait, one.resetAt - now);
  return wait > 0 ? wait : 0;
}

function noteCodeFail(email, ip) {
  const now = Date.now();
  if (codeFails.size >= CODE_FAILS_KEEP && !codeFails.has(email)) {
    for (const [k, rec] of codeFails) {
      if (!codeWindow(rec.total, now)) codeFails.delete(k);
    }
    for (const k of codeFails.keys()) {
      if (codeFails.size < CODE_FAILS_KEEP) break;
      codeFails.delete(k);
    }
  }
  let rec = codeFails.get(email);
  if (!rec) {
    rec = { total: null, ips: new Map() };
    codeFails.set(email, rec);
  }
  if (!codeWindow(rec.total, now)) rec.total = { count: 0, resetAt: now + CODE_TRIES_EMAIL_WINDOW_MS };
  rec.total.count += 1;
  if (rec.ips.size >= 2000 && !rec.ips.has(ip)) {
    for (const [k, v] of rec.ips) if (!codeWindow(v, now)) rec.ips.delete(k);
    for (const k of rec.ips.keys()) {
      if (rec.ips.size < 2000) break;
      rec.ips.delete(k);
    }
  }
  let one = codeWindow(rec.ips.get(ip), now);
  if (!one) {
    one = { count: 0, resetAt: now + CODE_TRIES_WINDOW_MS };
    rec.ips.set(ip, one);
  }
  one.count += 1;
}

/** «подождите 12 мин» / «подождите 3 ч» */
function waitText(ms) {
  const min = Math.max(1, Math.ceil(ms / 60000));
  return min < 120 ? `${min} мин` : `${Math.ceil(min / 60)} ч`;
}

function genCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}
function genToken() {
  return crypto.randomBytes(24).toString('base64url');
}

/** Сравнение секретов без утечки времени. */
function sameSecret(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  if (!x.length || x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

/** k****v@mail.ru — на странице должно быть видно, о чьём аккаунте речь. */
function maskEmail(email) {
  const s = String(email || '');
  const at = s.indexOf('@');
  if (at < 1) return s;
  const name = s.slice(0, at);
  const dom = s.slice(at);
  if (name.length <= 2) return name[0] + '*'.repeat(3) + dom;
  return name[0] + '*'.repeat(Math.min(6, name.length - 2)) + name[name.length - 1] + dom;
}

function siteUrl() {
  const raw = String(process.env.PUBLIC_URL || '').replace(/\/$/, '');
  return raw;
}
/** Ссылка из письма имеет смысл только на реальном HTTPS-домене. */
function resetLink(token) {
  const base = siteUrl();
  if (!isValidPublicHttps(base)) return '';
  return `${base}/reset?t=${encodeURIComponent(token)}`;
}

/**
 * Логотип для шапки письма. Прикладываем файлом (cid:), а не ссылкой:
 * внешние картинки Gmail и Outlook по умолчанию не грузят, и шапка была бы
 * пустой. Знак белый — фон шапки чёрный. Файла нет → письмо просто
 * нарисует текстовую надпись, ничего не сломается.
 */
const LOGO_CID = 'brandmark';
let logoCache;
function logoAttachment() {
  if (logoCache !== undefined) return logoCache;
  try {
    const p = path.join(__dirname, '..', 'public', 'logo-white.png');
    logoCache = [{
      filename: 'logo.png',
      content: fs.readFileSync(p),
      contentType: 'image/png',
      cid: LOGO_CID
    }];
  } catch (_) {
    logoCache = null;
  }
  return logoCache;
}

function brandName() {
  try {
    const row = db.prepare('SELECT data_json FROM cms WHERE id = 1').get();
    const cms = row && row.data_json ? JSON.parse(row.data_json) : null;
    const n = cms && cms.brand && String(cms.brand.name || '').trim();
    if (n) return n;
  } catch (_) {}
  return 'Luxe Canvas';
}

/** Записи лежат по email — ищем по секрету перебором, их всегда единицы. */
function findBy(map, field, value) {
  if (!value) return null;
  for (const email of Object.keys(map)) {
    const row = map[email];
    if (row && sameSecret(row[field], value)) return { email, row };
  }
  return null;
}

function expired(row) {
  return !row || Date.now() > (row.exp || 0);
}

async function sendTelegramCode(chatId, code, link) {
  const telegramBot = require('./telegram-bot');
  if (!telegramBot.configured() || !chatId) return false;
  try {
    const lines = [
      `<b>Смена пароля ${brandName()}</b>`,
      '',
      `Код: <code>${code}</code>`,
      '',
      `Действует ${TTL_MIN} минут. Введите его на сайте вместе с новым паролем.`,
      'Если это были не вы — просто не отвечайте, пароль останется прежним.'
    ];
    const markup = link
      ? { inline_keyboard: [[{ text: 'Сменить пароль', url: link }]] }
      : undefined;
    await telegramBot.sendText(chatId, lines.join('\n'), markup);
    return true;
  } catch (e) {
    console.error('password reset TG:', e.message);
    return false;
  }
}

/**
 * Письмо со ссылкой для смены пароля.
 * opts.req — запрос: браузеру, где в этот аккаунт уже входили
 * (known-device.js), писем в сутки положено больше.
 * @returns {{ ok:true, via:string[], email:string, link:boolean }}
 */
async function requestPasswordReset(rawEmail, opts = {}) {
  const email = String(rawEmail || '').trim().toLowerCase();
  if (!email.includes('@') || isPlaceholderEmail(email)) {
    throw Object.assign(new Error('Укажите email аккаунта'), { status: 400 });
  }

  const user = findByEmail(email);
  /* не палим, есть ли аккаунт — но для UX честнее сказать если нет */
  if (!user) {
    throw Object.assign(new Error('Аккаунт с таким email не найден'), { status: 404 });
  }

  /* Только письмо. Код в Telegram раньше был вторым каналом, но сброс пароля
     с выдачей сессии — тот же вход, а вход через Telegram убран (406-ФЗ). */
  if (!smtpConfigured()) {
    console.error('Сброс пароля: почта на сервере не настроена (SMTP_* или RESEND_API_KEY)');
    /* userSafe: текст написан для покупателя — общая обёртка 5xx в index.js
       его не заменяет (аудит, второй круг, SA-03) */
    throw Object.assign(
      new Error('Восстановление пароля временно недоступно — напишите нам, поможем вручную'),
      { status: 503, userSafe: true }
    );
  }

  const now = Date.now();
  const map = load();
  const swept = sweep(map);
  /* Живой запрос не заменяем: та же ссылка, тот же код, тот же билет.
     Раньше каждый запрос писал новый токен поверх, и посторонний одним
     запросом гасил ссылку, по которой хозяин как раз менял пароль. */
  let row = map[email];
  const live = !!row && !expired(row) && +row.userId === +user.id;
  if (!live) {
    row = {
      userId: user.id,
      code: genCode(),
      token: genToken(),
      reveals: 0,
      ticket: '',
      ticketExp: 0,
      at: now,
      exp: now + TTL_MS
    };
  }
  const url = resetLink(row.token);
  /* Ответ один и тот же, ушло письмо или нет: по нему не видно ни
     пределов, ни того, что смена пароля уже начата. */
  const out = { ok: true, via: ['email'], email, link: !!url };

  const mails = loadMails();
  pruneMails(mails, now);
  const sent = freshMails(mails[email], now);
  const trusted = !!(opts && opts.req && knownDevice.proofFor(opts.req, user.id, user.password_hash));
  const perDay = trusted ? MAILS_PER_DAY_KNOWN : MAILS_PER_DAY;
  const lastAt = sent.length ? Math.max(...sent) : 0;
  if (now - lastAt < RESEND_GAP_MS || sent.length >= perDay) {
    if (swept) save(map);
    return out;
  }
  /* Отметку ставим до отправки: запрос, пришедший, пока письмо уходит,
     второго письма не пошлёт. Не ушло — отметку снимаем. */
  mails[email] = sent.concat(now);
  saveMails(mails);
  /* письмо уходит снова — ссылка в нём опять живёт TTL_MIN минут */
  if (live) row.exp = Math.max(row.exp || 0, now + TTL_MS);
  map[email] = row;
  save(map);

  try {
    const brand = brandName();
    /* Без публичного домена ссылка из письма никуда не ведёт — тогда
       единственный рабочий вариант это код прямо в письме. */
    const logo = logoAttachment();
    const mail = resetEmail({
      brand,
      link: url,
      code: url ? '' : row.code,
      ttlMin: TTL_MIN,
      siteUrl: isValidPublicHttps(siteUrl()) ? siteUrl() : '',
      logoCid: logo ? LOGO_CID : ''
    });
    await sendMail({
      to: email,
      brand,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      attachments: logo || undefined
    });
  } catch (e) {
    const mailErr = (e && e.message) || '';
    console.error('password reset mail:', mailErr);
    try {
      const again = loadMails();
      const rest = freshMails(again[email], Date.now()).filter((t) => t !== now);
      if (rest.length) again[email] = rest;
      else delete again[email];
      saveMails(again);
    } catch (_) {}
    /* Владельцу магазина настоящая причина нужна в логах, а покупателю —
       понятный следующий шаг: бот ему не поможет, если почта сломана. */
    console.error('ПОЧТА НЕ РАБОТАЕТ · сброс пароля не отправлен:', mailErr);
    throw Object.assign(
      new Error(
        'Письмо не отправилось. Попробуйте через минуту или напишите нам — поможем вручную.'
      ),
      { status: 502, userSafe: true }
    );
  }
  return out;
}

function badLink() {
  return Object.assign(new Error('Ссылка устарела — запросите смену пароля заново'), { status: 410 });
}

/** Страница /reset при загрузке: чей это аккаунт и сколько осталось времени. */
function openResetLink(token) {
  const map = load();
  const found = findBy(map, 'token', String(token || ''));
  if (!found || expired(found.row)) throw badLink();
  return {
    ok: true,
    brand: brandName(),
    emailMask: maskEmail(found.email),
    expiresAt: found.row.exp,
    ttlMin: TTL_MIN,
    site: siteUrl()
  };
}

/** Кнопка «Получить код» — код отдаём только здесь и только по ссылке. */
function revealCode(token) {
  const map = load();
  const found = findBy(map, 'token', String(token || ''));
  if (!found || expired(found.row)) throw badLink();
  found.row.reveals = (found.row.reveals || 0) + 1;
  if (found.row.reveals > MAX_REVEALS) {
    delete map[found.email];
    save(map);
    throw Object.assign(new Error('Код показан слишком много раз — запросите смену пароля заново'), { status: 429 });
  }
  save(map);
  return {
    ok: true,
    code: found.row.code,
    emailMask: maskEmail(found.email),
    expiresAt: found.row.exp
  };
}

/** Кнопка «Перейти на сайт» — одноразовый билет вместо ручного кода. */
function issueTicket(token) {
  const map = load();
  const found = findBy(map, 'token', String(token || ''));
  if (!found || expired(found.row)) throw badLink();
  const ticket = genToken();
  found.row.ticket = ticket;
  found.row.ticketExp = Math.min(found.row.exp, Date.now() + TICKET_TTL_MS);
  save(map);
  return { ok: true, ticket, site: siteUrl(), emailMask: maskEmail(found.email) };
}

/** Сайт спрашивает: этот билет ещё живой и чей он? Билет не тратим. */
function checkTicket(ticket) {
  const map = load();
  const found = findBy(map, 'ticket', String(ticket || ''));
  if (!found || expired(found.row) || Date.now() > (found.row.ticketExp || 0)) throw badLink();
  return {
    ok: true,
    email: found.email,
    emailMask: maskEmail(found.email),
    expiresAt: Math.min(found.row.exp, found.row.ticketExp)
  };
}

function applyNewPassword(map, email, row, hash) {
  /* Смена пароля отзывает все выданные сессии: пароль меняют как раз тогда,
     когда подозревают, что вход увели. Раньше украденный токен продолжал
     пускать ещё 30 дней после смены. Устройство, где меняли пароль, получит
     свежий токен — findById ниже вернёт уже новую версию. */
  db.prepare(`UPDATE users SET password_hash = ?, token_ver = token_ver + 1 WHERE id = ?`).run(hash, row.userId);
  delete map[email];
  save(map);
  /* Пароль сменил хозяин почты — Telegram и push, подключённые до него
     (аккаунт мог завести на его адрес кто-то другой), отвязываем; счётчик
     неудачных входов на эту почту обнуляем. */
  forgetLinkedDevices(row.userId);
  clearLoginFails(email);
  /* пароль сменён — счёт неверных кодов к этой почте больше не нужен */
  codeFails.delete(email);
  return findById(row.userId);
}

/* «Запроса нет», «код истёк» и «код неверный» — один ответ: раньше по
   разнице текстов посторонний видел, что смена пароля начата. */
function wrongCode() {
  return Object.assign(
    new Error('Код не подходит — проверьте его или запросите письмо ещё раз'),
    { status: 400 }
  );
}

/**
 * Сохранение нового пароля. Либо билетом со страницы письма, либо парой
 * email + код, введённая руками. ip — адрес клиента: неверные коды
 * считаются на пару «почта + адрес».
 */
async function resetPassword({ email: rawEmail, code: rawCode, ticket, password, ip }) {
  /* Новый пароль — от 8 символов. Хэш считаем асинхронно и ДО чтения
     записей: дальше всё идёт без пауз, и два запроса с одним билетом не
     пройдут оба. */
  const hash = await bcrypt.hash(checkNewPassword(password), 10);
  const map = load();

  if (ticket) {
    const found = findBy(map, 'ticket', String(ticket));
    if (!found || expired(found.row) || Date.now() > (found.row.ticketExp || 0)) throw badLink();
    return applyNewPassword(map, found.email, found.row, hash);
  }

  const email = String(rawEmail || '').trim().toLowerCase();
  const code = String(rawCode || '').replace(/\D/g, '');
  if (!email.includes('@')) throw Object.assign(new Error('Укажите email'), { status: 400 });
  if (code.length < 4) throw Object.assign(new Error('Введите код'), { status: 400 });

  /* После предела закрыт только ввод кода — и только этому адресу (или,
     при переборе с сотен адресов, всем на сутки). Сам запрос, ссылка из
     письма и билет живут дальше: чужие неверные коды их больше не стирают. */
  const who = String(ip || '');
  const waitMs = codeLockedMs(email, who);
  if (waitMs) {
    throw Object.assign(
      new Error(`Слишком много неверных кодов — подождите ${waitText(waitMs)} или откройте ссылку из письма`),
      { status: 429 }
    );
  }

  if (sweep(map)) save(map);
  const row = map[email];
  if (!row || !sameSecret(row.code, code)) {
    noteCodeFail(email, who);
    throw wrongCode();
  }

  return applyNewPassword(map, email, row, hash);
}

module.exports = {
  requestPasswordReset,
  resetPassword,
  openResetLink,
  revealCode,
  issueTicket,
  checkTicket,
  smtpConfigured
};
