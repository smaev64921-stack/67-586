/**
 * «В этом браузере уже входили в аккаунт» (аудит, второй круг, SA-01).
 *
 * Счётчик неудачных входов на почту (auth.js) после 8 неудач за 15 минут
 * закрывает вход паролем — с любых устройств, даже с верным паролем. Так
 * посторонний, повторяя 8 неверных паролей раз в 15 минут, держал закрытым
 * любой аккаунт, и хозяин получал «подождите 15 мин» бесконечно.
 *
 * Теперь браузер, в котором в этот аккаунт уже входили, такой блокировки не
 * замечает: у него свой маленький счётчик неудач (auth.js). Чужие и новые
 * устройства закрыты, как раньше.
 *
 * Как браузер это доказывает: после каждого входа (сервер ставит куку
 * lc_token) он получает долгую HttpOnly-куку lc_kd. В ней на каждый аккаунт
 * запись «номер аккаунта - номер браузера - время - подпись». Подпись —
 * HMAC ключом, выведенным из секрета сервера (secrets.derive), поэтому
 * подделать запись нельзя. В подпись входит и текущий пароль аккаунта (его
 * хэш): после смены пароля старые записи не действуют — тот, кто входил
 * раньше со старым паролем, обходить блокировку больше не может. Почты в
 * куке нет, базы не нужно. В одном браузере помещается до MAX_ENTRIES
 * аккаунтов, свежие первыми. Украденная кука даёт лишь несколько попыток
 * пароля за 15 минут, а не неограниченный перебор.
 *
 * Выход из аккаунта куку не стирает: она не пускает в аккаунт сама по себе,
 * а только снимает с этого браузера чужую блокировку подбора.
 */
const crypto = require('crypto');
const { derive } = require('./secrets');

const COOKIE = 'lc_kd';
/* Кука нужна только адресам входа — с остальными запросами её не носим. */
const COOKIE_PATH = '/api/auth';
const MAX_AGE_SEC = 365 * 86400;
/* Запись старше этого не принимаем, даже если браузер её хранит. */
const MAX_AGE_MS = 400 * 86400 * 1000;
const MAX_ENTRIES = 8;
/* номер аккаунта - номер браузера - время (секунды, base36) - подпись */
const ENTRY_RE = /^(\d{1,12})-([a-f0-9]{16})-([a-z0-9]{1,12})-([a-f0-9]{32})$/;

function sign(uid, dev, t, bind) {
  return crypto
    .createHmac('sha256', derive('known-device:v1'))
    .update(`${uid}|${dev}|${t}|${String(bind || '')}`)
    .digest('hex')
    .slice(0, 32);
}

function sameText(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * Записи из кук этого запроса (кук lc_kd может прийти несколько) — только
 * по виду и сроку. Подпись проверяет proofFor: для неё нужен пароль аккаунта.
 */
function entries(req) {
  const header = String((req && req.headers && req.headers.cookie) || '');
  if (!header.includes(COOKIE + '=')) return [];
  const out = [];
  const now = Date.now();
  const re = /(?:^|;)\s*lc_kd=([^;]*)/g;
  let m;
  let cookies = 0;
  while ((m = re.exec(header)) && cookies++ < 4) {
    let value = m[1];
    /* битая кука — как будто её нет */
    try { value = decodeURIComponent(value); } catch (_) { continue; }
    for (const part of value.split('.').slice(0, MAX_ENTRIES * 2)) {
      const e = ENTRY_RE.exec(part.trim());
      if (!e) continue;
      const uid = Number(e[1]);
      const at = parseInt(e[3], 36) * 1000;
      if (!uid || !Number.isFinite(at)) continue;
      if (now - at > MAX_AGE_MS || at - now > 86400 * 1000) continue;
      out.push({ uid, dev: e[2], t: e[3], sig: e[4], at, raw: e[0] });
    }
  }
  return out;
}

/**
 * Подлинная запись этого браузера для аккаунта userId или null.
 * bind — хэш пароля аккаунта сейчас.
 */
function proofFor(req, userId, bind) {
  const uid = Number(userId);
  if (!uid) return null;
  for (const e of entries(req)) {
    if (e.uid === uid && sameText(e.sig, sign(String(uid), e.dev, e.t, bind))) return e;
  }
  return null;
}

/**
 * Ещё одна кука к уже выставленным в этом ответе. Кука с тем же именем,
 * выставленная раньше в этом же ответе, заменяется.
 */
function putCookie(res, name, cookie) {
  if (!res || typeof res.setHeader !== 'function') return;
  const prev = typeof res.getHeader === 'function' ? res.getHeader('Set-Cookie') : null;
  const list = [].concat(prev || []).filter((c) => !String(c).startsWith(name + '='));
  list.push(cookie);
  /* одна кука — строкой, как раньше */
  res.setHeader('Set-Cookie', list.length === 1 ? list[0] : list);
}

/**
 * Запомнить: этот браузер только что вошёл в аккаунт userId.
 * bind — хэш пароля аккаунта сейчас.
 */
function remember(req, res, userId, bind) {
  const uid = Number(userId);
  if (!uid || !Number.isSafeInteger(uid) || uid < 0) return;
  const list = entries(req);
  const mine = list.find((e) => e.uid === uid);
  /* номер браузера один на все его аккаунты */
  const dev = (mine && mine.dev) || (list[0] && list[0].dev) || crypto.randomBytes(8).toString('hex');
  const t = Math.floor(Date.now() / 1000).toString(36);
  const fresh = `${uid}-${dev}-${t}-${sign(String(uid), dev, t, bind)}`;
  const seen = new Set([uid]);
  const rest = [];
  for (const e of list) {
    if (seen.has(e.uid) || rest.length >= MAX_ENTRIES - 1) continue;
    seen.add(e.uid);
    rest.push(e.raw);
  }
  const value = [fresh].concat(rest).join('.');
  const secure = String(process.env.PUBLIC_URL || '').startsWith('https');
  putCookie(
    res,
    COOKIE,
    `${COOKIE}=${value}; Path=${COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE_SEC}${secure ? '; Secure' : ''}`
  );
}

module.exports = { proofFor, remember, entries, putCookie, COOKIE, COOKIE_PATH, MAX_ENTRIES };
