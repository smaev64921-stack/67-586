const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { db } = require('./db');

/* Подпись сессий — только сильным секретом, без публичной запасной строки.
   Подробности и почему — в server/secrets.js. */
const { serverSecret, PUBLIC_VALUES } = require('./secrets');
/* «в этом браузере уже входили в аккаунт» — см. known-device.js */
const knownDevice = require('./known-device');
const { authLog } = require('./auth-log');
const { clientIp } = require('./rate-limit');
const JWT_SECRET = () => serverSecret();
const JWT_VERIFY = { algorithms: ['HS256'] };
const COOKIE = 'lc_token';

function signUser(user) {
  return jwt.sign(
    { id: user.id, email: user.email, role: user.role, v: (user.token_ver | 0) },
    JWT_SECRET(),
    { algorithm: 'HS256', expiresIn: '30d' }
  );
}

function isPlaceholderEmail(email) {
  const em = String(email || '').trim();
  /* @device — аккаунт, заведённый ссылкой «Админ по ссылке» (admin-invite.js) */
  return /@phone\.luxecanvas$/i.test(em) || /@google\.luxecanvas$/i.test(em) || /@device\.luxecanvas$/i.test(em);
}

/* Покупатели, которым заставку «знак + LUXE CANVAS» при входе и обновлении
   не показываем (владелец, 2026-10-14). Здесь только sha256 от 'e:'+почта и
   't:'+последние 10 цифр телефона — сами адрес и номер клиента в код не
   кладём. Галочка в админке (Клиенты → карточка) пишет users.no_intro и
   перебивает этот список в обе стороны. */
const NO_INTRO = new Set([
  '04007b606ca56f074e55142dfc84d1f690ab8cb4a275178ab5a4413ed84d484e',
  '30bde0c26757795ef67645af0ef58939380f28d2c6e0cf48803c0b6f127ec022'
]);
const sha256 = (s) => require('crypto').createHash('sha256').update(s).digest('hex');

function introOff(row) {
  if (!row) return false;
  if (row.no_intro != null) return Number(row.no_intro) === 1;
  const email = String(row.email || '').trim().toLowerCase();
  const tel = String(row.phone || '').replace(/\D/g, '').slice(-10);
  return (!!email && NO_INTRO.has(sha256('e:' + email))) ||
    (tel.length === 10 && NO_INTRO.has(sha256('t:' + tel)));
}

function publicUser(row) {
  if (!row) return null;
  const rawEmail = String(row.email || '').trim();
  const email = isPlaceholderEmail(rawEmail) ? '' : rawEmail;
  return {
    id: row.id,
    email,
    name: row.name || '',
    last: row.last_name || '',
    middle: row.middle_name || '',
    phone: row.phone || '',
    admin: row.role === 'admin',
    /* без заставки при входе и обновлении — витрина запоминает на устройстве */
    noIntro: introOff(row)
  };
}

function findByEmail(email) {
  return db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').trim().toLowerCase());
}

function findById(id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

function findByGoogleId(googleId) {
  const gid = String(googleId || '').trim();
  if (!gid) return null;
  return db.prepare('SELECT * FROM users WHERE google_id = ?').get(gid);
}

/* Служебный аккаунт админа — тот же адрес и то же умолчание, что в seed.js
   и ensureAdminUser(). */
function adminEmail() {
  return (process.env.ADMIN_EMAIL || 'admin@luxecanvas.ru').trim().toLowerCase();
}

/* Пределы полей профиля (аудит 2026-12-09): без них в имя и адрес клали по
   3 млн символов — пухли база, бэкапы и списки в админке. */
const NAME_MAX = 60;
const PHONE_MAX = 32;
const EMAIL_MAX = 254;
/* Новый пароль — от 8 символов. Старые короче по-прежнему входят: правило
   только для новых паролей (регистрация, сброс). */
const PASS_MIN = 8;
const PASS_MAX = 200;

function tooLong(value, max, what) {
  if (String(value || '').length > max) {
    throw Object.assign(new Error(`${what}: не длиннее ${max} символов`), { status: 400 });
  }
}

/** Проверка нового пароля: те же правила при регистрации и при сбросе. */
function checkNewPassword(password) {
  const pass = String(password || '');
  if (pass.length < PASS_MIN) throw Object.assign(new Error(`Пароль минимум ${PASS_MIN} символов`), { status: 400 });
  if (pass.length > PASS_MAX) throw Object.assign(new Error(`Пароль слишком длинный — до ${PASS_MAX} символов`), { status: 400 });
  return pass;
}

/**
 * Отвязать от аккаунта Telegram-чаты и push-подписки.
 *
 * Зовётся, когда доступ к аккаунту переходит к хозяину почты: сброс пароля,
 * вход Google поверх чужого пароля. Почту при регистрации не подтверждают,
 * поэтому аккаунт мог завести на чужой адрес кто-то другой и подключить свой
 * Telegram — дальше туда шли бы заказы настоящего хозяина с адресом
 * доставки. Своё устройство хозяин подключит заново (витрина сама
 * переподписывает push при запуске).
 */
function forgetLinkedDevices(userId) {
  const uid = +userId;
  if (!uid) return;
  try {
    const gone = require('./tg-users').unlinkUser(uid);
    if (gone.length) console.log('TG: чаты аккаунта отвязаны (доступ сменился):', uid, gone.join(', '));
  } catch (e) {
    console.warn('TG unlink:', e.message);
  }
  try {
    db.prepare('DELETE FROM push_subs WHERE user_id = ?').run(uid);
  } catch (_) {}
}

/** «Выйти»: гасим все выданные токены аккаунта, а не только куку. */
function revokeSessions(userId) {
  const uid = +userId;
  if (!uid) return;
  db.prepare('UPDATE users SET token_ver = token_ver + 1 WHERE id = ?').run(uid);
}

/** Вход / регистрация через Google. */
async function upsertGoogleUser({ googleId, email, name, last, emailVerified }) {
  const gid = String(googleId || '').trim();
  if (!gid) throw Object.assign(new Error('Нет Google ID'), { status: 400 });

  let row = findByGoogleId(gid);
  if (row) return row;

  /* Хэш случайного пароля считаем заранее, асинхронно: bcrypt не держит
     сервер, а проверки и запись ниже идут без пауз — параллельный вход не
     вклинится между «адрес свободен» и INSERT. */
  const randomHash = await bcrypt.hash(cryptoRandomPass(), 10);
  row = findByGoogleId(gid);
  if (row) return row;

  const em = String(email || '').trim().toLowerCase();
  /* К существующему аккаунту по почте привязываем, только если Google
     подтвердил, что почта принадлежит этому человеку. */
  if (emailVerified !== false && em && em.includes('@') && !isPlaceholderEmail(em)) {
    row = findByEmail(em);
    if (row) {
      /* Предзахват. Почту при регистрации у нас не подтверждают, поэтому
         злоумышленник мог заранее завести аккаунт на чужой адрес со своим
         паролем. Когда настоящий владелец входит через Google, он
         попадал в этот аккаунт, а пароль злоумышленника продолжал
         работать — и тот видел все его заказы и адреса.

         Google только что доказал, чья это почта. Значит, пароль, заданный
         неизвестно кем, больше не действует, а все выданные сессии
         отзываются. Настоящий владелец при желании задаст пароль заново
         через «Забыли пароль» — письмо придёт ему. */
      db.prepare(`UPDATE users SET google_id = ?, password_hash = ?, token_ver = token_ver + 1 WHERE id = ?`)
        .run(gid, randomHash, row.id);
      if (name && !row.name) {
        db.prepare(`UPDATE users SET name = ? WHERE id = ?`).run(String(name).trim().slice(0, NAME_MAX), row.id);
      }
      if (last && !row.last_name) {
        db.prepare(`UPDATE users SET last_name = ? WHERE id = ?`).run(String(last).trim().slice(0, NAME_MAX), row.id);
      }
      /* Telegram и push, подключённые прежним «хозяином», тоже снимаем. */
      forgetLinkedDevices(row.id);
      return findById(row.id);
    }
  }

  /* Неподтверждённая почта — не наша забота, чья она: новый аккаунт живёт
     на служебном адресе. Иначе ветка ниже («крайне редко») находила по этой
     почте чужой аккаунт и привязывала Google к нему — в обход проверки выше. */
  const finalEmail = (emailVerified !== false && em && em.includes('@'))
    ? em
    : `g${gid}@google.luxecanvas`;
  if (findByEmail(finalEmail)) {
    /* крайне редко */
    const existing = findByEmail(finalEmail);
    db.prepare(`UPDATE users SET google_id = ? WHERE id = ?`).run(gid, existing.id);
    return findById(existing.id);
  }

  /* Новый аккаунт — всегда покупатель, даже на адрес ADMIN_EMAIL: служебный
     админ заводится только при запуске (seed.js) и ensureAdminUser(). */
  const info = db.prepare(`
    INSERT INTO users (email, password_hash, name, last_name, middle_name, phone, role, google_id)
    VALUES (?, ?, ?, ?, '', '', 'user', ?)
  `).run(
    finalEmail,
    randomHash,
    String(name || '').trim().slice(0, NAME_MAX) || 'Покупатель',
    String(last || '').trim().slice(0, NAME_MAX),
    gid
  );
  return findById(info.lastInsertRowid);
}

async function register({ email, password, name, last, phone }) {
  const em = String(email || '').trim().toLowerCase();
  if (!em.includes('@') || em.length > EMAIL_MAX) throw Object.assign(new Error('Некорректный email'), { status: 400 });
  /* адреса-заглушки служебных аккаунтов (телефон, Google, «Админ по ссылке») */
  if (isPlaceholderEmail(em)) throw Object.assign(new Error('Укажите свой email'), { status: 400 });
  const pass = checkNewPassword(password);
  if (findByEmail(em)) throw Object.assign(new Error('Этот email уже зарегистрирован'), { status: 409 });

  /* #ADMIN в имени права не даёт. И адрес ADMIN_EMAIL тоже: регистрация
     всегда заводит покупателя. Раньше на ADMIN_EMAIL сразу ставилась роль
     admin — освободи кто-то этот адрес, первый зарегистрировавшийся стал бы
     админом навсегда (почту при регистрации не подтверждают). */
  const cleanName = String(name || '').trim().replace(/#\s*ADMIN\b/gi, '').replace(/\s+/g, ' ').trim();
  const cleanLast = String(last || '').trim();
  const cleanPhone = String(phone || '').trim();
  tooLong(cleanName, NAME_MAX, 'Имя');
  tooLong(cleanLast, NAME_MAX, 'Фамилия');
  tooLong(cleanPhone, PHONE_MAX, 'Телефон');

  /* bcrypt — асинхронно: синхронный держал весь сервер на время хэша */
  const hash = await bcrypt.hash(pass, 10);
  /* пока считался хэш, адрес мог занять параллельный запрос */
  if (findByEmail(em)) throw Object.assign(new Error('Этот email уже зарегистрирован'), { status: 409 });
  const info = db.prepare(`
    INSERT INTO users (email, password_hash, name, last_name, phone, role)
    VALUES (?, ?, ?, ?, ?, 'user')
  `).run(em, hash, cleanName, cleanLast, cleanPhone);

  return findById(info.lastInsertRowid);
}

/* ---- подбор пароля к одной почте ----
   Лимит по IP (index.js) не мешает перебору с сотни адресов. Здесь счётчик
   неудачных входов на почту — с любых адресов: после LOGIN_FAILS_MAX неудач
   за 15 минут почта отдыхает. Считаем и несуществующие адреса, так что ответ
   один и тот же, есть такой аккаунт или нет. Память ограничена.

   Хозяина эта блокировка больше не держит (аудит, второй круг, SA-01).
   Раньше посторонний, повторяя 8 неверных паролей раз в 15 минут, держал
   закрытым любой аккаунт, и верный пароль тоже получал 429. Теперь браузер,
   где в этот аккаунт уже входили (known-device.js), идёт мимо почтовой
   блокировки со своим счётчиком: DEVICE_FAILS_MAX неудач за 15 минут на
   пару «браузер + почта». Кончились и они — дальше как любое устройство.
   Чужие и новые устройства закрыты, как раньше; лимит по IP — для всех. */
const LOGIN_FAILS_MAX = 8;
const LOGIN_FAILS_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_FAILS_KEEP = 50000;
const DEVICE_FAILS_MAX = 5;

/** Счётчик неудач по ключу в окне windowMs от первой неудачи. */
function failCounter(max, windowMs, keep) {
  const map = new Map();
  return {
    /** Сколько мс ещё ждать (0 — можно пробовать). */
    lockedMs(k) {
      const row = k && map.get(k);
      if (!row) return 0;
      const left = row.resetAt - Date.now();
      if (left <= 0) {
        map.delete(k);
        return 0;
      }
      return row.count >= max ? left : 0;
    },
    note(k) {
      if (!k) return;
      const now = Date.now();
      if (map.size >= keep) {
        for (const [key, v] of map) if (now > v.resetAt) map.delete(key);
        /* и всё равно много — забываем самые старые записи */
        for (const key of map.keys()) {
          if (map.size < keep) break;
          map.delete(key);
        }
      }
      let row = map.get(k);
      if (!row || now > row.resetAt) {
        map.delete(k);
        row = { count: 0, resetAt: now + windowMs };
        map.set(k, row);
      }
      row.count += 1;
    },
    clear(k) {
      map.delete(k);
    }
  };
}
const emailFails = failCounter(LOGIN_FAILS_MAX, LOGIN_FAILS_WINDOW_MS, LOGIN_FAILS_KEEP);
const deviceFails = failCounter(DEVICE_FAILS_MAX, LOGIN_FAILS_WINDOW_MS, LOGIN_FAILS_KEEP);

const loginFailKey = (email) => String(email || '').trim().toLowerCase().slice(0, EMAIL_MAX);

function clearLoginFails(email) {
  emailFails.clear(loginFailKey(email));
}

/* Почту служебного админа закрыли подбором — сказать владельцу: Telegram всем
   админам бота и push админам сайта. Не чаще раза в час: подбор может идти
   сутками.

   Рассылка своя, а не rateLimitAlert из orders.js: у тех тревог общий предел
   «шумных» — 20 в час на всех, и посторонний двадцатью потоками «Оплатить» без
   входа глушил эту тревогу (аудит, второй круг, проверка SA-01). Свой предел
   у неё есть — раз в час, — общий ей не нужен. */
const ADMIN_LOCK_ALERT_MS = 60 * 60 * 1000;
const ADMIN_LOCK_TITLE = 'Слишком частые попытки: вход в аккаунт админа (подбор пароля)';
let adminLockAlertAt = 0;
const escTg = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function alertAdminLocked(row, req) {
  const now = Date.now();
  if (now - adminLockAlertAt < ADMIN_LOCK_ALERT_MS) return;
  adminLockAlertAt = now;
  const ip = (req ? clientIp(req) : '') || 'неизвестен';
  authLog('admin_login_locked', { user: row.id, ip });
  const who = `аккаунт #${row.id}`;
  console.warn('[ALERT]', ADMIN_LOCK_TITLE, '·', `${who}, IP ${ip}`);
  const text = [
    `⚠️ <b>${escTg(ADMIN_LOCK_TITLE)}</b>`,
    `${escTg(who)}${row.email ? ' ' + escTg(row.email) : ''} · IP <code>${escTg(ip)}</code>`,
    'Вход паролем с новых устройств закрыт на 15 минут. Ваш браузер, где вы уже входили, и «Админка» из бота работают как обычно.'
  ].join('\n');
  (async () => {
    try {
      const { sendText } = require('./telegram-bot');
      const { getOwnerChatIds } = require('./tg-owner');
      for (const id of getOwnerChatIds()) {
        try { await sendText(id, text); } catch (_) {}
      }
    } catch (e) {
      console.warn('admin lock alert (Telegram):', e.message);
    }
  })();
  try {
    const push = require('./push');
    if (push.configured()) {
      Promise.resolve(push.sendToAdmins({
        title: ADMIN_LOCK_TITLE.slice(0, 80),
        body: `${who}, IP ${ip}`.slice(0, 180),
        tag: 'lc-alert-admin-lock',
        url: '/#admin'
      })).catch(() => {});
    }
  } catch (e) {
    console.warn('admin lock alert (push):', e.message);
  }
}

/**
 * Вход по почте и паролю. opts.req — сам запрос: по его кукам видно
 * браузер, где в аккаунт уже входили, а по адресу — откуда подбор.
 */
async function login({ email, password }, opts = {}) {
  const req = opts && opts.req;
  const em = loginFailKey(email);
  const row = findByEmail(email);
  /* Свой браузер хозяина — мимо почтовой блокировки, пока не кончились его
     собственные попытки. */
  const proof = row && req ? knownDevice.proofFor(req, row.id, row.password_hash) : null;
  const deviceKey = proof ? proof.dev + '|' + em : '';
  const ownDevice = !!deviceKey && !deviceFails.lockedMs(deviceKey);
  if (ownDevice) {
    deviceFails.note(deviceKey);
  } else {
    const waitMs = emailFails.lockedMs(em);
    if (waitMs) {
      const min = Math.max(1, Math.ceil(waitMs / 60000));
      throw Object.assign(
        new Error(`Слишком много неудачных попыток входа — подождите ${min} мин или восстановите пароль через «Забыли пароль»`),
        { status: 429 }
      );
    }
    /* Попытку засчитываем сразу, до сверки: иначе пачка параллельных
       запросов прошла бы проверку целиком, пока bcrypt считает первый.
       Удачный вход счётчик обнуляет. */
    emailFails.note(em);
  }
  const pass = String(password || '');
  /* сверка асинхронно; запредельно длинное — сразу мимо, без bcrypt */
  const ok = !!row && pass.length <= 1024 && await bcrypt.compare(pass, String(row.password_hash || ''));
  if (!ok) {
    if (!ownDevice && row && em === adminEmail() && emailFails.lockedMs(em)) alertAdminLocked(row, req);
    throw Object.assign(new Error('Неверный email или пароль'), { status: 401 });
  }
  /* Пароль админа по умолчанию напечатан в коде и в .env.example, а те
     лежат в открытом репозитории. Кто прочитал — тот вошёл в админку.
     Поэтому такой пароль больше не открывает ничего: владелец входит
     ссылкой из бота или задаёт новый через ADMIN_PASSWORD. */
  if (row.role === 'admin' && PUBLIC_VALUES.has(String(password || '').trim().toLowerCase())) {
    throw Object.assign(
      new Error('Этот пароль опубликован и больше не действует. Войдите в админку ссылкой из Telegram-бота или задайте новый пароль в ADMIN_PASSWORD.'),
      { status: 403, code: 'PUBLIC_ADMIN_PASSWORD' }
    );
  }
  /* Вход со своего браузера снимает только его счётчик: почта остаётся
     закрытой для чужих устройств, пока не выйдет время. */
  if (ownDevice) deviceFails.clear(deviceKey);
  else emailFails.clear(em);
  return row;
}

function readToken(req) {
  const hdr = req.headers.authorization || '';
  if (hdr.startsWith('Bearer ')) return hdr.slice(7);
  const cookie = req.headers.cookie || '';
  const m = cookie.match(new RegExp('(?:^|; )' + COOKIE + '=([^;]+)'));
  if (!m) return null;
  /* Битая кука (lc_token=%E0%A4%A) — как будто её нет. Раньше URIError
     вылетал из общего middleware: любой запрос с такой кукой падал в 500
     и слал владельцу отчёт об ошибке. */
  try { return decodeURIComponent(m[1]); } catch (_) { return null; }
}

function authOptional(req, _res, next) {
  req.user = null;
  const token = readToken(req);
  if (token) {
    try {
      const payload = jwt.verify(token, JWT_SECRET(), JWT_VERIFY);
      const row = findById(payload.id);
      /* Токен старой версии отозван. У токенов, выданных до появления
         версии, поля v нет — это 0, и они живут до первого отзыва. */
      if (row && (payload.v | 0) === (row.token_ver | 0)) req.user = row;
    } catch (_) {}
  }
  next();
}

function authRequired(req, res, next) {
  authOptional(req, res, () => {
    if (!req.user) return res.status(401).json({ error: 'Нужен вход' });
    next();
  });
}

function adminRequired(req, res, next) {
  authRequired(req, res, () => {
    if (!req.user || req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Нет доступа' });
    }
    next();
  });
}

/* Кука сессии — рядом с уже выставленными в этом ответе (метка Google, ключ
   устройства), а не вместо них. Вместе с ней — кука «в этом браузере уже
   входили в аккаунт» (known-device.js): она снимает с хозяина чужую
   блокировку подбора пароля. Сюда приходят все входы: пароль, регистрация,
   сброс пароля, Google, «Админка» из бота, «Админ по ссылке». */
function setAuthCookie(res, token) {
  const secure = String(process.env.PUBLIC_URL || '').startsWith('https');
  knownDevice.putCookie(
    res,
    COOKIE,
    `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${secure ? '; Secure' : ''}`
  );
  try {
    const payload = jwt.decode(token);
    const user = payload && payload.id && res && res.req ? findById(payload.id) : null;
    if (user) knownDevice.remember(res.req, res, user.id, user.password_hash);
  } catch (e) {
    console.warn('known device:', e.message);
  }
}

function clearAuthCookie(res) {
  knownDevice.putCookie(res, COOKIE, `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

/** Гарантировать пользователя ADMIN_EMAIL с ролью admin. */
function ensureAdminUser() {
  const adminEmail = (process.env.ADMIN_EMAIL || 'admin@luxecanvas.ru').trim().toLowerCase();
  /* Пароль из переменной берём, только если он не из опубликованных.
     Иначе админ заводится со случайным паролем, который никто не знает:
     войти можно ссылкой из бота, а пароль — задать потом. */
  const envPass = String(process.env.ADMIN_PASSWORD || '').trim();
  const ownPass = envPass && !PUBLIC_VALUES.has(envPass.toLowerCase()) ? envPass : '';
  const adminPass = ownPass || require('crypto').randomBytes(24).toString('base64url');
  let row = findByEmail(adminEmail);
  /* Уже заведённый админ с опубликованным паролем: владелец задал свой в
     ADMIN_PASSWORD — ставим его. Раньше хэш писался только при создании,
     и заданный потом пароль не менял ничего. */
  if (row && ownPass && bcrypt.compareSync('ChangeMe123!', row.password_hash || '')) {
    db.prepare('UPDATE users SET password_hash = ?, token_ver = token_ver + 1 WHERE id = ?').run(bcrypt.hashSync(ownPass, 10), row.id);
    console.log('Пароль админа по умолчанию заменён на ADMIN_PASSWORD');
    row = findById(row.id);
  }
  if (!row) {
    const hash = bcrypt.hashSync(adminPass, 10);
    const info = db.prepare(`
      INSERT INTO users (email, password_hash, name, last_name, phone, role)
      VALUES (?, ?, 'Admin', '', '', 'admin')
    `).run(adminEmail, hash);
    row = findById(info.lastInsertRowid);
  } else if (row.role !== 'admin') {
    /* Адрес ADMIN_EMAIL занят обычным аккаунтом (аудит, второй круг, SA-04).
       Свой аккаунт владельца сюда больше не попадает: снять права у
       ADMIN_EMAIL нельзя ни в админке, ни в боте (setUserRole).
       Почту при регистрации и в профиле не подтверждают: если владелец
       перевёл ADMIN_EMAIL на адрес, который заранее занял посторонний,
       молчаливое повышение отдало бы админку ему — его пароль, сессии, вход
       через Google (Google мог быть привязан ещё до смены почты в профиле),
       push и Telegram работали бы дальше. Поэтому сначала гасим всё, чем в
       этот аккаунт входили до сих пор, и только потом даём права. Владелец
       входит «Админкой» из бота (или паролем ADMIN_PASSWORD, если задан),
       свой пароль потом задаёт через «Забыли пароль». */
    db.prepare(`
      UPDATE users SET password_hash = ?, token_ver = token_ver + 1, google_id = NULL, phone_verified = 0
      WHERE id = ?
    `).run(bcrypt.hashSync(adminPass, 10), row.id);
    forgetLinkedDevices(row.id);
    authLog('admin_email_reclaimed', { user: row.id, email: adminEmail, google: !!row.google_id });
    console.warn(`ADMIN_EMAIL ${adminEmail} был у обычного аккаунта #${row.id}: пароль, сессии и привязки сброшены, роль admin выдана`);
    db.prepare(`UPDATE users SET role = 'admin' WHERE id = ?`).run(row.id);
    row = findById(row.id);
  }
  return row;
}

/** Токен входа в админку с бота (для TELEGRAM_CHAT_ID админов).
 *  Срок жизни задаёт бот (15 минут), наружу токен не выходит: в ссылке
 *  только одноразовый код, токен лежит рядом с ним на сервере. */
function issueTgAdminToken(chatId, ttlMs) {
  const sec = Math.max(300, Math.round((+ttlMs || 30 * 60 * 1000) / 1000));
  return jwt.sign(
    { purpose: 'tg-admin', chatId: String(chatId) },
    JWT_SECRET(),
    { algorithm: 'HS256', expiresIn: sec }
  );
}

/* Ссылка «Админка» одноразовая и живёт 15 минут: старая кнопка в чате
   сама не обновится, свежая — в меню бота по /start. */
const TG_ADMIN_STALE = 'Ссылка в админку одноразовая и действует 15 минут. Откройте бота, отправьте /start и нажмите «🛠 Админка» в новом меню';
/* Сожжённые коды ещё и в памяти: не запишется файл (кончилось место) —
   код всё равно второй раз не войдёт. Коды живут 15 минут, список мелкий. */
const usedTgAdminCodes = new Set();

/* Какой аккаунт открывать по ссылке «Админка», если на устройстве ни в
   какой не вошли: тот, которому владелец последним дал права по ссылке
   («Сделать админом» на странице). Чат → id аккаунта. Без этого из
   Telegram (свой браузер, без сессии) ссылка снова открывала старый
   аккаунт, хотя владелец уже работает в новом. */
function tgAdminPickFile() {
  const path = require('path');
  const { DATA_DIR } = require('./db');
  return path.join(DATA_DIR, 'tg-admin-pick.json');
}
function readTgAdminPicks() {
  try { return JSON.parse(require('fs').readFileSync(tgAdminPickFile(), 'utf8')) || {}; } catch (_) { return {}; }
}
function rememberTgAdminPick(chatId, userId) {
  const map = readTgAdminPicks();
  if (String(map[String(chatId)]) === String(userId)) return;
  map[String(chatId)] = userId;
  try {
    require('./json-file').writeJsonAtomic(tgAdminPickFile(), map, { space: 0 });
  } catch (e) {
    console.warn('TG admin pick:', e.message);
  }
}

/**
 * Вход по ссылке «Админка» из бота.
 * opts.mode === 'current' — ссылку открыли там, где уже вошли в аккаунт,
 *   и страница это подтвердила: права получает ЭТОТ аккаунт (opts.current,
 *   то есть req.user), без перескока в другой. Раньше ссылка всегда входила
 *   в привязанный к чату или служебный аккаунт, и владелец из своего нового
 *   аккаунта попадал в старый (Иван, 2026-12-19). Новой лазейки это не
 *   открывает: ссылка и так даёт админку тому, кто её открыл; а каждое
 *   повышение уходит в журнал и владельцу в Telegram (opts.info.lifted).
 * Без mode — как раньше, но первым идёт аккаунт, выбранный в прошлый раз.
 */
function redeemTgAdminToken(token, opts) {
  const { isOwnerChat } = require('./tg-owner');
  const stale = () => Object.assign(new Error(TG_ADMIN_STALE), { status: 401 });
  const raw = String(token || '').trim();
  const o = opts || {};
  const info = o.info || {};

  const finish = (chatId) => {
    if (!isOwnerChat(chatId)) {
      throw Object.assign(new Error('Нет доступа'), { status: 403 });
    }
    info.chatId = String(chatId);
    if (o.mode === 'current') {
      const cur = o.current && o.current.id != null ? findById(o.current.id) : null;
      /* сессия кончилась между проверкой на странице и этим запросом: в
         чужой аккаунт молча не входим, код не тратим */
      if (!cur) {
        throw Object.assign(
          new Error('Вход в аккаунт на этом устройстве закончился. Войдите в свой аккаунт и откройте ссылку из бота ещё раз'),
          { status: 401, code: 'TGA_NO_SESSION' }
        );
      }
      if (cur.role !== 'admin') {
        db.prepare(`UPDATE users SET role = 'admin' WHERE id = ?`).run(cur.id);
        info.lifted = true;
      }
      rememberTgAdminPick(chatId, cur.id);
      return findById(cur.id);
    }
    /* Выбранный в прошлый раз аккаунт — если он всё ещё админ (права могли
       снять в «Клиентах» — тогда он не годится). */
    const pickId = readTgAdminPicks()[String(chatId)];
    if (pickId) {
      const pick = findById(pickId);
      if (pick && pick.role === 'admin') return pick;
    }
    /* В аккаунт, привязанный к чату, входим, только если он УЖЕ админ;
       иначе — служебный ADMIN_EMAIL. Раньше вход по ссылке повышал
       привязанный аккаунт до админа, а привязать к чату владельца чужой
       аккаунт можно было одной ссылкой с сайта (аудит 2026-12-09). */
    try {
      const { getLink } = require('./tg-users');
      const link = getLink(chatId);
      if (link && link.userId) {
        const user = findById(link.userId);
        if (user && user.role === 'admin') return user;
      }
    } catch (e) {
      console.warn('TG admin link:', e.message);
    }
    return ensureAdminUser();
  };

  /* Только короткий код из кнопки бота. Он одноразовый: первый удачный вход
     его сжигает. Превью ссылок делают GET и скриптов не исполняют, а код
     тратит только POST со страницы — им одноразовость не мешает. Голый
     токен вместо кода больше не принимаем: его не сжечь. */
  if (!/^[a-f0-9]{32}$/i.test(raw) || usedTgAdminCodes.has(raw.toLowerCase())) throw stale();
  const fs = require('fs');
  const path = require('path');
  const { DATA_DIR } = require('./db');
  const file = path.join(DATA_DIR, 'tg-admin-codes.json');
  let map = {};
  try { map = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (_) {}
  const codeKey = Object.keys(map).find((k) => k.toLowerCase() === raw.toLowerCase());
  const row = codeKey ? map[codeKey] : null;
  if (!row || !row.token || Date.now() > (row.exp || 0)) throw stale();
  let payload;
  try {
    payload = jwt.verify(row.token, JWT_SECRET(), JWT_VERIFY);
  } catch (_) {
    throw stale();
  }
  if (!payload || payload.purpose !== 'tg-admin' || !payload.chatId) {
    throw Object.assign(new Error('Неверная ссылка'), { status: 401 });
  }
  const user = finish(payload.chatId);
  /* Всё выше — без единого await, так что второй запрос с тем же кодом
     сюда не вклинится: он прочтёт файл уже без кода. */
  if (usedTgAdminCodes.size > 2000) usedTgAdminCodes.clear();
  usedTgAdminCodes.add(raw.toLowerCase());
  delete map[codeKey];
  try { require('./json-file').writeJsonAtomic(file, map, { space: 0 }); } catch (_) {}
  return user;
}

/**
 * Аккаунт по номеру — только среди ПОДТВЕРЖДЁННЫХ номеров.
 *
 * Все вызовы — это маршрутизация входа: чей аккаунт открыть и куда слать
 * код. Раньше годился любой номер из профиля, а его можно вписать без
 * проверки и без уникальности — и перехватить вход настоящего владельца.
 */
function findByPhone(phone) {
  const { normalizePhone } = require('./sms');
  const p = normalizePhone(phone);
  if (!p) return null;
  const rows = db.prepare(`SELECT * FROM users WHERE phone_verified = 1 AND phone IS NOT NULL AND trim(phone) != '' ORDER BY id`).all();
  for (const row of rows) {
    if (normalizePhone(row.phone) === p) return row;
  }
  return null;
}

function phoneEmail(phone) {
  const { normalizePhone } = require('./sms');
  return `p${normalizePhone(phone)}@phone.luxecanvas`;
}

/** Создать / найти пользователя по телефону (после OTP или Telegram contact). */
function upsertUserByPhone({ phone, name, last, middle, via }) {
  const { normalizePhone, formatPhoneDisplay } = require('./sms');
  const p = normalizePhone(phone);
  if (!p) throw Object.assign(new Error('Некорректный номер'), { status: 400 });

  let row = findByPhone(p);
  if (row) {
    /* имя/фамилию пользователь заполняет сам в профиле — не затираем */
    return row;
  }

  const em = phoneEmail(p);
  if (findByEmail(em)) {
    const existing = findByEmail(em);
    db.prepare(`UPDATE users SET phone = ?, phone_verified = 1 WHERE id = ?`).run(formatPhoneDisplay(p), existing.id);
    return findById(existing.id);
  }

  const hash = bcrypt.hashSync(cryptoRandomPass(), 10);
  const display = formatPhoneDisplay(p);
  /* email-заглушка только внутри БД (UNIQUE). На сайт не отдаём. */
  const info = db.prepare(`
    INSERT INTO users (email, password_hash, name, last_name, middle_name, phone, role, phone_verified)
    VALUES (?, ?, ?, ?, ?, ?, 'user', 1)
  `).run(
    em,
    hash,
    String(name || '').trim(),
    String(last || '').trim(),
    String(middle || '').trim(),
    display
  );
  const created = findById(info.lastInsertRowid);
  console.log('User by phone:', display, via || 'otp');
  return created;
}

/** Обновить ФИО + email из «Личные данные». Телефон не меняем. */
function updateProfile(userId, { name, last, middle, email, phone }) {
  const row = findById(userId);
  if (!row) throw Object.assign(new Error('Пользователь не найден'), { status: 404 });

  const cleanName = String(name || '').trim();
  const cleanLast = String(last || '').trim();
  const cleanMiddle = String(middle || '').trim();
  if (!cleanName) throw Object.assign(new Error('Укажите имя'), { status: 400 });
  if (!cleanLast) throw Object.assign(new Error('Укажите фамилию'), { status: 400 });
  tooLong(cleanName, NAME_MAX, 'Имя');
  tooLong(cleanLast, NAME_MAX, 'Фамилия');
  tooLong(cleanMiddle, NAME_MAX, 'Отчество');

  let nextEmail = String(email || '').trim().toLowerCase();
  if (!nextEmail || !nextEmail.includes('@') || !nextEmail.includes('.') || nextEmail.length > EMAIL_MAX) {
    throw Object.assign(new Error('Укажите корректный email'), { status: 400 });
  }
  if (isPlaceholderEmail(nextEmail)) {
    throw Object.assign(new Error('Укажите свой email'), { status: 400 });
  }
  /* Почту служебного аккаунта админа не меняем: освободившийся адрес
     ADMIN_EMAIL мог бы занять кто угодно, а вход «Админка» из бота ведёт
     именно в аккаунт с этим адресом. */
  const prevEmail = String(row.email || '').trim().toLowerCase();
  if (prevEmail === adminEmail() && nextEmail !== prevEmail) {
    throw Object.assign(
      new Error('Почту служебного аккаунта администратора сменить нельзя — она задана в настройках сервера (ADMIN_EMAIL)'),
      { status: 403 }
    );
  }

  const taken = findByEmail(nextEmail);
  if (taken && +taken.id !== +userId) {
    throw Object.assign(new Error('Этот email уже занят'), { status: 409 });
  }

  const cleanPhone = String(phone != null ? phone : row.phone || '').trim();
  const phoneDigits = cleanPhone.replace(/\D/g, '');
  if ((cleanPhone && phoneDigits.length < 10) || cleanPhone.length > PHONE_MAX) {
    throw Object.assign(new Error('Укажите корректный телефон'), { status: 400 });
  }

  const { normalizePhone } = require('./sms');
  const nextNorm = cleanPhone ? normalizePhone(cleanPhone) : '';
  const prevNorm = row.phone ? normalizePhone(row.phone) : '';
  const phoneChanged = nextNorm !== prevNorm;

  /* Номер, который уже подтверждён в чужом аккаунте, вписать нельзя: это
     и есть способ перехватить чужой вход по телефону. */
  if (phoneChanged && nextNorm) {
    const owner = findByPhone(nextNorm);
    if (owner && +owner.id !== +userId) {
      throw Object.assign(new Error('Этот номер уже привязан к другому аккаунту'), { status: 409 });
    }
  }

  /* Вписанный руками номер — только контакт для курьера. Входить по нему
     и получать коды можно после подтверждения через Telegram, поэтому
     смена номера снимает отметку. Тот же номер — отметка остаётся. */
  db.prepare(`
    UPDATE users
    SET name = ?, last_name = ?, middle_name = ?, email = ?, phone = ?,
        phone_verified = CASE WHEN ? THEN 0 ELSE phone_verified END
    WHERE id = ?
  `).run(cleanName, cleanLast, cleanMiddle, nextEmail, cleanPhone, phoneChanged ? 1 : 0, userId);

  return findById(userId);
}

function cryptoRandomPass() {
  return require('crypto').randomBytes(24).toString('hex');
}

/** Короткий код входа после регистрации через TG-контакт (кнопка в боте). */
function issueTgPhoneToken(phone, chatId) {
  const { normalizePhone } = require('./sms');
  const p = normalizePhone(phone);
  if (!p) throw Object.assign(new Error('Некорректный номер'), { status: 400 });

  const full = jwt.sign(
    { purpose: 'tg-phone', phone: p, chatId: String(chatId || '') },
    JWT_SECRET(),
    { algorithm: 'HS256', expiresIn: '15m' }
  );

  /* короткий код — длинный JWT в URL-кнопке Telegram часто ломает отправку */
  const fs = require('fs');
  const path = require('path');
  const { DATA_DIR } = require('./db');
  const file = path.join(DATA_DIR, 'tg-phone-codes.json');
  const code = require('crypto').randomBytes(16).toString('hex');
  let map = {};
  try { map = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (_) {}
  const now = Date.now();
  for (const [k, v] of Object.entries(map)) {
    if (!v || now > (v.exp || 0)) delete map[k];
  }
  map[code] = { token: full, at: now, exp: now + 15 * 60 * 1000 };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  require('./json-file').writeJsonAtomic(file, map, { space: 0 });
  return code;
}

function redeemTgPhoneToken(token) {
  let raw = String(token || '').trim();
  if (!raw) {
    throw Object.assign(new Error('Ссылка устарела — откройте снова из бота'), { status: 401 });
  }

  if (/^[a-f0-9]{32}$/i.test(raw)) {
    const fs = require('fs');
    const path = require('path');
    const { DATA_DIR } = require('./db');
    const file = path.join(DATA_DIR, 'tg-phone-codes.json');
    let map = {};
    try { map = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (_) {}
    const code = raw;
    const row = map[code];
    if (!row || !row.token || Date.now() > (row.exp || 0)) {
      throw Object.assign(new Error('Ссылка устарела — откройте снова из бота'), { status: 401 });
    }
    raw = row.token;
    delete map[code];
    try { require('./json-file').writeJsonAtomic(file, map, { space: 0 }); } catch (_) {}
  }

  let payload;
  try {
    payload = jwt.verify(raw, JWT_SECRET(), JWT_VERIFY);
  } catch (_) {
    throw Object.assign(new Error('Ссылка устарела — откройте снова из бота'), { status: 401 });
  }
  if (!payload || payload.purpose !== 'tg-phone' || !payload.phone) {
    throw Object.assign(new Error('Неверная ссылка'), { status: 401 });
  }
  const user = upsertUserByPhone({ phone: payload.phone, via: 'telegram' });
  return linkOwnerChat(payload.chatId, user, payload.phone);
}

/** Выдать / снять роль admin у пользователя сайта. */
function setUserRole(userId, role) {
  const id = +userId;
  if (!id) return null;
  const r = role === 'admin' ? 'admin' : 'user';
  const row = findById(id);
  if (!row) return null;
  if (row.role === r) return row;
  /* Служебный аккаунт ADMIN_EMAIL прав не лишаем — как и бот (reason
     'primary' в demoteChatFromSiteAdmin). «Админка» из бота ведёт в него и
     снятые права вернула бы, а аккаунт на этом адресе без прав для неё —
     чужой, заведённый заранее: пароль, Google, сессии и push сбрасываются
     (ensureAdminUser, SA-04). Помощник-админ одной галочкой в «Клиентах»
     сбросил бы всё это владельцу (аудит, второй круг, проверка SA-04). */
  if (r !== 'admin' && String(row.email || '').trim().toLowerCase() === adminEmail()) {
    throw Object.assign(
      new Error('У служебного аккаунта администратора права снять нельзя — в него ведёт «Админка» из бота'),
      { status: 403, code: 'PRIMARY_ADMIN' }
    );
  }
  db.prepare(`UPDATE users SET role = ? WHERE id = ?`).run(r, id);
  return findById(id);
}

function promoteUserToAdmin(userId) {
  return setUserRole(userId, 'admin');
}

/**
 * Привязать чат Telegram к аккаунту и, если это админ магазина, сразу выдать
 * роль admin. Без этого первый вход через бота создавал обычного
 * пользователя, и админка появлялась только после следующего /start.
 *
 * Признаком админа считаем ДВА независимых источника, оба приходят от самого
 * Telegram, а не из тела запроса:
 *   - chat_id в списке владельцев бота;
 *   - номер телефона в ADMIN_PHONES.
 *
 * verifiedPhone — номер, который только что подтвердил Telegram в этом же
 * входе. Брать user.phone из БД нельзя: его можно поменять в «Личных
 * данных», и тогда любой покупатель, вписавший себе номер админа, получил бы
 * права. По той же причине привязка чата засчитывается только при статусе
 * ok / already_same: если чат уже занят другим аккаунтом, tryLink ничего не
 * пишет, и повышать вошедшего нельзя.
 */
function linkOwnerChat(chatId, user, verifiedPhone) {
  if (!user || !user.id) return user;
  const id = String(chatId || '');
  let linked = false;
  if (id) {
    try {
      const r = require('./tg-users').tryLink(id, {}, user.id);
      linked = r && (r.status === 'ok' || r.status === 'already_same');
      if (!linked && r && r.status) {
        console.warn('TG link skipped:', r.status, 'chat', id, 'user', user.id);
      }
    } catch (e) {
      console.warn('TG link:', e.message);
    }
  }
  try {
    const { isOwnerChat, isOwnerPhone } = require('./tg-owner');
    const byChat = linked && isOwnerChat(id);
    const byPhone = verifiedPhone != null && isOwnerPhone(verifiedPhone);
    if ((byChat || byPhone) && user.role !== 'admin') {
      const promoted = promoteUserToAdmin(user.id);
      if (promoted) {
        console.log('Telegram admin →', promoted.email, byChat ? '(chat ' + id + ')' : '(по номеру)');
        return promoted;
      }
    }
  } catch (e) {
    console.warn('TG admin promote:', e.message);
  }
  return user;
}

module.exports = {
  signUser,
  publicUser,
  introOff,
  register,
  login,
  authOptional,
  authRequired,
  adminRequired,
  setAuthCookie,
  clearAuthCookie,
  findByEmail,
  findById,
  findByPhone,
  findByGoogleId,
  upsertUserByPhone,
  upsertGoogleUser,
  updateProfile,
  setUserRole,
  promoteUserToAdmin,
  linkOwnerChat,
  ensureAdminUser,
  issueTgAdminToken,
  redeemTgAdminToken,
  issueTgPhoneToken,
  redeemTgPhoneToken,
  isPlaceholderEmail,
  checkNewPassword,
  clearLoginFails,
  forgetLinkedDevices,
  revokeSessions,
  COOKIE
};
