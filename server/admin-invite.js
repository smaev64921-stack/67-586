/**
 * Админ по ссылке (владелец, 2026-11-30): «сделать для него ссылку, чтобы он
 * зашёл… и сайт запомнил его как админа навсегда; в любой аккаунт он зайдёт —
 * будет админом, сайт смотрит по устройству; пусть не просит регистрироваться,
 * а автоматически заводит как админа».
 *
 * Как устроено:
 *  - админ создаёт одноразовую ссылку (Админка → Клиенты → «Админ по ссылке»).
 *    Она живёт INVITE_DAYS дня, в базе лежит только sha256 кода;
 *  - кто первым открыл ссылку, становится админом без всякой формы: уже вошёл
 *    в аккаунт на этом устройстве — права получает этот аккаунт, не вошёл —
 *    для него сразу заводится новый аккаунт-админ;
 *  - вместе с правами устройство получает ключ: случайная строка в localStorage
 *    и в долгой HttpOnly-куке lc_adev, в базе — снова только sha256. С ключом
 *    устройство остаётся админом всегда: сессия кончилась — ключ входит заново,
 *    вошли на этом устройстве в другой аккаунт — тот аккаунт тоже админ;
 *  - ключ отключается в той же админке: аккаунты, получившие права через него,
 *    снова обычные, а аккаунт, заведённый ссылкой, ещё и выходит отовсюду.
 */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { db } = require('./db');

const INVITE_DAYS = 3;
const DEVICE_COOKIE = 'lc_adev';
/* «навсегда»: десять лет. Кука ставится ответом сервера — Safari не режет
   её до семи дней, как то, что пишет сам скрипт страницы. */
const DEVICE_MAX_AGE = 10 * 365 * 86400;
/* аккаунт, заведённый ссылкой: адрес-заглушка, на витрине его не видно */
const AUTO_EMAIL_RE = /@device\.luxecanvas$/i;

db.exec(`
  CREATE TABLE IF NOT EXISTS admin_invites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code_hash TEXT NOT NULL UNIQUE,
    note TEXT NOT NULL DEFAULT '',
    created_by INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    used_at TEXT,
    used_by INTEGER,
    revoked_at TEXT
  );
  CREATE TABLE IF NOT EXISTS admin_devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key_hash TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL,
    invite_id INTEGER,
    label TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen_at TEXT,
    revoked_at TEXT
  );
  CREATE TABLE IF NOT EXISTS admin_device_users (
    device_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    was_admin INTEGER NOT NULL DEFAULT 0,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (device_id, user_id)
  );
`);

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const fail = (status, message) => Object.assign(new Error(message), { status });
const findUser = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(+id);

/* Короткая подпись устройства для списка в админке: «iPhone», «Mac»… */
function deviceLabel(ua) {
  const s = String(ua || '');
  const os = /iPhone/.test(s) ? 'iPhone' : /iPad/.test(s) ? 'iPad' : /Android/.test(s) ? 'Android'
    : /Macintosh|Mac OS X/.test(s) ? 'Mac' : /Windows/.test(s) ? 'Windows' : /Linux/.test(s) ? 'Linux' : 'Устройство';
  const br = /YaBrowser/.test(s) ? 'Яндекс Браузер' : /EdgA?\//.test(s) ? 'Edge' : /CriOS|Chrome\//.test(s) ? 'Chrome'
    : /FxiOS|Firefox\//.test(s) ? 'Firefox' : /Safari\//.test(s) ? 'Safari' : '';
  return br ? `${os} · ${br}` : os;
}

function createInvite(byUser, note) {
  const code = crypto.randomBytes(18).toString('base64url');
  const expiresAt = new Date(Date.now() + INVITE_DAYS * 86400e3).toISOString();
  db.prepare('INSERT INTO admin_invites (code_hash, note, created_by, expires_at) VALUES (?, ?, ?, ?)')
    .run(sha(code), String(note || '').trim().slice(0, 60), byUser ? byUser.id : null, expiresAt);
  return { code, expiresAt };
}

function inviteState(r) {
  if (r.used_at) return 'used';
  if (r.revoked_at) return 'revoked';
  return Date.parse(r.expires_at) > Date.now() ? 'active' : 'expired';
}

function listAll() {
  const invites = db.prepare(`
    SELECT i.*, u.name AS user_name FROM admin_invites i
    LEFT JOIN users u ON u.id = i.used_by
    ORDER BY i.id DESC LIMIT 30`).all().map((r) => ({
    id: r.id,
    note: r.note,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    usedAt: r.used_at || null,
    userName: r.user_name || '',
    state: inviteState(r)
  }));
  const devices = db.prepare(`
    SELECT d.*, u.name AS user_name, u.email AS user_email, u.phone AS user_phone FROM admin_devices d
    LEFT JOIN users u ON u.id = d.user_id
    ORDER BY d.revoked_at IS NOT NULL, d.id DESC LIMIT 30`).all().map((d) => ({
    id: d.id,
    label: d.label,
    createdAt: d.created_at,
    lastSeenAt: d.last_seen_at || null,
    revoked: !!d.revoked_at,
    userName: d.user_name || '',
    userContact: AUTO_EMAIL_RE.test(String(d.user_email || '')) ? (d.user_phone || '') : (d.user_email || d.user_phone || ''),
    accounts: db.prepare('SELECT COUNT(*) AS n FROM admin_device_users WHERE device_id = ?').get(d.id).n
  }));
  return { invites, devices };
}

function revokeInvite(id) {
  db.prepare("UPDATE admin_invites SET revoked_at = datetime('now') WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL").run(+id);
}

/* Дать аккаунту права админа от имени устройства и запомнить, был ли он
   админом раньше: отключая устройство, права снимаем только у тех, кому их
   дало оно. */
function grantVia(deviceId, user) {
  db.prepare('INSERT OR IGNORE INTO admin_device_users (device_id, user_id, was_admin) VALUES (?, ?, ?)')
    .run(deviceId, user.id, user.role === 'admin' ? 1 : 0);
  if (user.role !== 'admin') db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(user.id);
  return findUser(user.id);
}

/**
 * Открыли ссылку. currentUser — аккаунт, в который на этом устройстве уже
 * вошли (тогда права получает он), иначе заводим новый аккаунт-админ.
 * Возвращает аккаунт и ключ устройства (ключ отдаётся один раз).
 */
function claimInvite(code, currentUser, ua) {
  const raw = String(code || '').trim();
  const row = raw && db.prepare('SELECT * FROM admin_invites WHERE code_hash = ?').get(sha(raw));
  if (!row || row.revoked_at) throw fail(404, 'Ссылка недействительна — попросите новую');
  if (row.used_at) throw fail(410, 'По этой ссылке уже вошли — попросите новую');
  if (!(Date.parse(row.expires_at) > Date.now())) throw fail(410, 'Срок ссылки вышел — попросите новую');
  /* одноразовость: два одновременных захода — второй получит отказ */
  const took = db.prepare("UPDATE admin_invites SET used_at = datetime('now') WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL").run(row.id);
  if (!took.changes) throw fail(410, 'По этой ссылке уже вошли — попросите новую');

  let user = currentUser ? findUser(currentUser.id) : null;
  if (!user) {
    const email = 'admin-' + crypto.randomBytes(6).toString('hex') + '@device.luxecanvas';
    /* пароля никто не знает и он не нужен: входит ключ устройства */
    const hash = bcrypt.hashSync(crypto.randomBytes(24).toString('base64url'), 10);
    const info = db.prepare("INSERT INTO users (email, password_hash, name, role) VALUES (?, ?, ?, 'user')")
      .run(email, hash, row.note || 'Админ');
    user = findUser(info.lastInsertRowid);
  }
  const key = crypto.randomBytes(32).toString('base64url');
  const dev = db.prepare("INSERT INTO admin_devices (key_hash, user_id, invite_id, label, last_seen_at) VALUES (?, ?, ?, ?, datetime('now'))")
    .run(sha(key), user.id, row.id, deviceLabel(ua));
  user = grantVia(dev.lastInsertRowid, user);
  db.prepare('UPDATE admin_invites SET used_by = ? WHERE id = ?').run(user.id, row.id);
  return { user, key };
}

function deviceByKey(key) {
  const k = String(key || '').trim();
  if (!k || k.length > 200) return null;
  const d = db.prepare('SELECT * FROM admin_devices WHERE key_hash = ?').get(sha(k));
  return d && !d.revoked_at ? d : null;
}

/**
 * Устройство с ключом. Вошли в аккаунт — он админ (даже если это другой
 * аккаунт); не вошли — входим в аккаунт устройства. null — ключ не действует.
 * info (необязательно) — сюда кладём устройство и lifted: true, если аккаунт
 * админом до этого не был: маршрут сообщает о таком владельцу.
 */
function useDevice(key, currentUser, info) {
  const d = deviceByKey(key);
  if (!d) return null;
  db.prepare("UPDATE admin_devices SET last_seen_at = datetime('now') WHERE id = ?").run(d.id);
  const user = currentUser ? findUser(currentUser.id) : findUser(d.user_id);
  if (!user) return null;
  const wasAdmin = user.role === 'admin';
  const out = grantVia(d.id, user);
  if (info) {
    /* подпись приглашения («Алёша») — владельцу понятнее, чьё устройство */
    let note = '';
    if (!wasAdmin && d.invite_id) {
      try { note = (db.prepare('SELECT note FROM admin_invites WHERE id = ?').get(d.invite_id) || {}).note || ''; } catch (_) {}
    }
    Object.assign(info, { device: { id: d.id, label: d.label, note }, lifted: !wasAdmin });
  }
  return out;
}

function revokeDevice(id) {
  const d = db.prepare('SELECT * FROM admin_devices WHERE id = ?').get(+id);
  if (!d || d.revoked_at) return false;
  db.prepare("UPDATE admin_devices SET revoked_at = datetime('now') WHERE id = ?").run(d.id);
  const owner = String(process.env.ADMIN_EMAIL || 'admin@luxecanvas.ru').trim().toLowerCase();
  db.prepare('SELECT user_id FROM admin_device_users WHERE device_id = ? AND was_admin = 0').all(d.id).forEach(({ user_id: uid }) => {
    const u = findUser(uid);
    if (!u || (owner && String(u.email || '').toLowerCase() === owner)) return;
    /* права дало и другое, ещё включённое устройство — их оставляем */
    const other = db.prepare(`SELECT 1 FROM admin_device_users x JOIN admin_devices o ON o.id = x.device_id
      WHERE x.user_id = ? AND x.device_id != ? AND o.revoked_at IS NULL LIMIT 1`).get(uid, d.id);
    if (other) return;
    /* аккаунт, заведённый ссылкой, без прав никому не нужен — его сессии
       гасим; обычный аккаунт человека просто становится покупательским */
    if (AUTO_EMAIL_RE.test(String(u.email || ''))) {
      db.prepare("UPDATE users SET role = 'user', token_ver = token_ver + 1 WHERE id = ?").run(uid);
    } else {
      db.prepare("UPDATE users SET role = 'user' WHERE id = ?").run(uid);
    }
  });
  return true;
}

function readDeviceCookie(req) {
  const m = String(req.headers.cookie || '').match(new RegExp('(?:^|; )' + DEVICE_COOKIE + '=([^;]+)'));
  if (!m) return '';
  /* битая кука — как будто её нет (раньше URIError и 500 на /api/auth/me) */
  try { return decodeURIComponent(m[1]); } catch (_) { return ''; }
}

/* Ещё одна кука к уже выставленным (сессия ставит свою через setHeader) */
function setDeviceCookie(res, key) {
  const secure = String(process.env.PUBLIC_URL || '').startsWith('https');
  const c = `${DEVICE_COOKIE}=${encodeURIComponent(key)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${DEVICE_MAX_AGE}${secure ? '; Secure' : ''}`;
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', [].concat(prev || [], c));
}

/* Ключ из куки отключён — куку убираем, чтобы витрина больше не стучалась */
function clearDeviceCookie(res) {
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', [].concat(prev || [], `${DEVICE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`));
}

module.exports = {
  createInvite,
  listAll,
  revokeInvite,
  claimInvite,
  deviceByKey,
  useDevice,
  revokeDevice,
  readDeviceCookie,
  setDeviceCookie,
  clearDeviceCookie,
  AUTO_EMAIL_RE,
  INVITE_DAYS
};
