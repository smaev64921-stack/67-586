/**
 * Анти-брут кодов 0000–9999: лимиты по IP и телефону.
 */
const net = require('net');
const dns = require('dns');

const buckets = new Map();

function key(parts) {
  return parts.map((p) => String(p || '')).join('|');
}

function prune(now) {
  if (buckets.size < 2000) return;
  for (const [k, v] of buckets) {
    if (!v || now > (v.resetAt || 0)) buckets.delete(k);
  }
}

/**
 * @returns {{ ok: true, left: number } | { ok: false, waitSec: number, error: string }}
 */
function hit(scope, id, { limit = 10, windowMs = 15 * 60 * 1000, label = 'Слишком много попыток' } = {}) {
  const now = Date.now();
  prune(now);
  const k = key([scope, id]);
  let row = buckets.get(k);
  if (!row || now > row.resetAt) {
    row = { count: 0, resetAt: now + windowMs };
    buckets.set(k, row);
  }
  row.count += 1;
  if (row.count > limit) {
    const waitSec = Math.max(1, Math.ceil((row.resetAt - now) / 1000));
    return {
      ok: false,
      waitSec,
      error: `${label}. Подождите ${waitSec} с`
    };
  }
  return { ok: true, left: Math.max(0, limit - row.count) };
}

/* ==========================================================
   АДРЕС ПОСЕТИТЕЛЯ

   Сначала брали ПЕРВЫЙ адрес из X-Forwarded-For — а его пишет сам клиент:
   подставил новый адрес в каждый запрос — и каждый запрос шёл с чистым
   счётчиком (перебор кодов входа, SMS за счёт магазина, подбор паролей).
   Потом стали брать ПОСЛЕДНИЙ: его дописывает прокси, подделать его нельзя.
   Но на Bothost перед сайтом не один прокси, и последним в цепочке
   оказывался адрес общего прокси хостинга — 94.156.131.235, он же A-запись
   luxecanvas.ru (проверено на живом сайте 2026-12-10). У всех посетителей
   был один «адрес», и лимит «на адрес» был лимитом на весь магазин.

   Теперь идём по цепочке справа налево и пропускаем свои прокси: локальные
   и частные сети, адреса домена магазина из DNS и TRUSTED_PROXIES из
   окружения. Первый не свой адрес — посетитель. Левее него не смотрим
   никогда: левее стоит то, что мог прислать сам клиент. Попалось справа
   что-то, что не разобрать («unknown», мусор), — тоже стоп: это дописал
   наш прокси, а левее опять слова клиента.

   Но и адрес левее своего прокси бывает словами клиента: если общий прокси
   хостинга не дописывает адрес посетителя, а передаёт X-Forwarded-For
   клиента как есть, то в «<что угодно>, 94.156.131.235» левое — подделка,
   и с новым адресом в каждом запросе любой лимит «на адрес» обходится
   (вход, коды, промокоды). Как устроена цепочка на Bothost, изнутри не
   узнать. Поэтому по умолчанию верим только ПОСЛЕДНЕМУ адресу — его
   дописал ближайший к нам прокси, подделать его нельзя: свой прокси там —
   адрес посетителя неизвестен, чужой адрес — это посетитель. Левее своих
   прокси идём, только если задано PROXY_APPENDS_CLIENT_IP=1 — после
   проверки на живом сайте, что прокси хостинга дописывает адрес
   посетителя сам (как проверить — .env.example).

   Все адреса в цепочке свои (прокси не передал адрес посетителя) — адрес
   неизвестен. Тогда clientIp отдаёт ровно то же, что раньше (последний в
   цепочке), и прежние лимиты работают как раньше, а clientIpInfo говорит
   known: false — по этому признаку лимиты, введённые аудитом, не
   становятся общими на весь магазин (index.js, password-reset.js).
   ========================================================== */

/* Локальные, частные, link-local, CGNAT и «нулевые» сети: так адреса
   посетителей из интернета не выглядят, это внутренности хостинга. */
const LOCAL_NETS = [
  ['127.0.0.0', 8, 'ipv4'], ['10.0.0.0', 8, 'ipv4'], ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'], ['169.254.0.0', 16, 'ipv4'], ['100.64.0.0', 10, 'ipv4'],
  ['0.0.0.0', 8, 'ipv4'],
  ['::1', 128, 'ipv6'], ['::', 128, 'ipv6'], ['fc00::', 7, 'ipv6'], ['fe80::', 10, 'ipv6']
];
const localNets = new net.BlockList();
for (const [a, p, t] of LOCAL_NETS) localNets.addSubnet(a, p, t);
const loopback = new net.BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');

/** Один адрес из заголовка → { ip, type } или null («unknown», мусор).
 *  Снимает порт (1.2.3.4:5678, [::1]:80), скобки, зону (%eth0), кавычки;
 *  ::ffff:1.2.3.4 → 1.2.3.4; IPv6 — в одном написании. */
function normIp(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s || s.length > 80) return null;
  if (s.length > 1 && s[0] === '"' && s[s.length - 1] === '"') s = s.slice(1, -1).trim();
  let m = /^\[([^\]]*)\](?::\d{1,5})?$/.exec(s);
  if (m) s = m[1];
  else if ((m = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(s))) s = m[1];
  if (s.includes(':')) s = s.replace(/%.*$/, '');
  const kind = net.isIP(s);
  if (kind === 4) return { ip: s, type: 'ipv4' };
  if (kind !== 6) return null;
  let v6;
  try {
    v6 = new URL(`http://[${s}]/`).hostname.slice(1, -1);
  } catch (_) {
    return null;
  }
  m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
  if (m) {
    const hi = parseInt(m[1], 16);
    const lo = parseInt(m[2], 16);
    return { ip: `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, type: 'ipv4' };
  }
  return { ip: v6, type: 'ipv6' };
}

/* Свои прокси, кроме локальных сетей: адреса домена магазина из DNS и
   TRUSTED_PROXIES (через запятую: адреса и сети, 1.2.3.4, 5.6.0.0/16,
   2a00:1::/32). */
let trusted = new net.BlockList();
const fromDns = new Map();            // хост → { v4, v6, at, err }
let fromEnv = { list: [], bad: [] };

function parseEnvProxies() {
  const list = [];
  const bad = [];
  const parts = String(process.env.TRUSTED_PROXIES || '').split(',').map((x) => x.trim()).filter(Boolean);
  for (const part of parts.slice(0, 64)) {
    const m = /^(.+?)(?:\/(\d{1,3}))?$/.exec(part);
    const n = m && normIp(m[1]);
    const max = n && n.type === 'ipv4' ? 32 : 128;
    const prefix = m && m[2] != null ? +m[2] : max;
    if (!n || prefix > max) {
      bad.push(part.slice(0, 60));
      continue;
    }
    list.push({ ip: n.ip, prefix, type: n.type });
  }
  return { list, bad };
}

function rebuild() {
  const b = new net.BlockList();
  for (const e of fromEnv.list) {
    try { b.addSubnet(e.ip, e.prefix, e.type); } catch (_) {}
  }
  for (const r of fromDns.values()) {
    for (const ip of r.v4.concat(r.v6)) {
      const n = normIp(ip);
      if (n) b.addAddress(n.ip, n.type);
    }
  }
  trusted = b;
}

function isOurs(n) {
  return localNets.check(n.ip, n.type) || trusted.check(n.ip, n.type);
}

/* PROXY_APPENDS_CLIENT_IP=1 — прокси хостинга сами дописывают адрес
   посетителя, и левее своего прокси стоит записанное им, а не клиентом.
   Читаем на каждый запрос: это дёшево, и тесты меняют окружение на ходу. */
function chainTrusted() {
  return /^(1|true|yes|on)$/i.test(String(process.env.PROXY_APPENDS_CLIENT_IP || '').trim());
}

/**
 * Адрес посетителя: { ip, known }.
 * known: false — прокси не передал адрес посетителя (вся цепочка — свои
 * прокси; без PROXY_APPENDS_CLIENT_IP — последний адрес в ней свой) или
 * его не разобрать; ip тогда тот же, что отдавал старый clientIp, чтобы
 * прежние лимиты считали как раньше.
 * Без X-Forwarded-For (запрос пришёл не через прокси) посетитель — тот, кто
 * подключился: свой компьютер (127.0.0.1, ::1) или внешний адрес. Частный
 * адрес без цепочки — это прокси, не передавший адрес: неизвестен.
 */
function clientIpInfo(req) {
  const h = (req && req.headers) || {};
  const peerRaw = (req && req.socket && req.socket.remoteAddress) || '';
  const chain = String(h['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  const old = (chain.length ? chain[chain.length - 1] : '') || peerRaw || (req && req.ip) || 'unknown';
  if (chain.length) {
    const depth = chainTrusted() ? 32 : 1;
    for (let i = chain.length - 1; i >= 0 && i >= chain.length - depth; i--) {
      const n = normIp(chain[i]);
      if (!n) break;
      if (isOurs(n)) continue;
      return { ip: n.ip, known: true };
    }
    return { ip: old, known: false };
  }
  const peer = normIp(peerRaw);
  if (peer && (loopback.check(peer.ip, peer.type) || !isOurs(peer))) return { ip: peer.ip, known: true };
  return { ip: old, known: false };
}

/** Адрес клиента для лимитов (см. clientIpInfo). */
function clientIp(req) {
  return clientIpInfo(req).ip;
}

/* ---- адреса своих прокси из DNS ----
   Домен магазина указывает на общий прокси хостинга — с этого адреса и
   приходят все запросы. Узнаём его при запуске и раз в полчаса, в фоне;
   на запрос посетителя DNS не спрашиваем никогда. Не ответил DNS — живём
   с тем, что узнали раньше. Пока не узнали (первые секунды после запуска),
   адрес прокси считается адресом посетителя — как было до этой правки. */
const REFRESH_MS = 30 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const DNS_TIMEOUT_MS = 5000;
let watching = false;
let refreshing = null;
let retryTimer = null;
let lastDesc = '';

function proxyHosts() {
  const hosts = new Set();
  const add = (u) => {
    const raw = String(u || '').trim();
    if (!raw) return;
    let h = '';
    try {
      h = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : 'https://' + raw).hostname.toLowerCase();
    } catch (_) {
      return;
    }
    if (!h || net.isIP(h) || h.startsWith('[') || !h.includes('.')) return;
    if (h === 'localhost' || h.endsWith('.localhost')) return;
    hosts.add(h);
  };
  try { add(require('./public-url').resolvePublicUrl(+process.env.PORT || 3000)); } catch (_) {}
  add(process.env.PUBLIC_URL);
  add(process.env.DOMAIN);
  add(process.env.WEBHOOK_URL);
  return [...hosts].slice(0, 8);
}

function withTimeout(p) {
  let t;
  const timer = new Promise((_, rej) => {
    t = setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), DNS_TIMEOUT_MS * 2);
    if (t.unref) t.unref();
  });
  return Promise.race([p, timer]).finally(() => clearTimeout(t));
}

/** { v4, v6 }: массив — ответ получен, null — нет (оставить прежнее). */
async function resolveHost(host) {
  const r = new dns.promises.Resolver({ timeout: DNS_TIMEOUT_MS, tries: 2 });
  const [a, b] = await Promise.allSettled([withTimeout(r.resolve4(host)), withTimeout(r.resolve6(host))]);
  const v4 = a.status === 'fulfilled' && Array.isArray(a.value) ? a.value : null;
  const v6 = b.status === 'fulfilled' && Array.isArray(b.value) ? b.value : null;
  if (v4 || v6) return { v4, v6 };
  /* свой DNS-сервер не ответил — системный резолвер (getaddrinfo) */
  try {
    const all = await withTimeout(dns.promises.lookup(host, { all: true }));
    const list = Array.isArray(all) ? all : [];
    return {
      v4: list.filter((x) => x.family === 4).map((x) => x.address),
      v6: list.filter((x) => x.family === 6).map((x) => x.address)
    };
  } catch (e) {
    throw (a.reason && a.reason.code) ? a.reason : e;
  }
}

function proxyStatus() {
  const dnsOut = {};
  for (const [h, r] of fromDns) dnsOut[h] = { addrs: r.v4.concat(r.v6), at: r.at, err: r.err };
  return {
    local: LOCAL_NETS.map(([a, p]) => `${a}/${p}`),
    dns: dnsOut,
    env: fromEnv.list.map((e) => `${e.ip}/${e.prefix}`),
    envBad: fromEnv.bad.slice(),
    appendsClientIp: chainTrusted(),
    watching
  };
}

/* Строка для журнала: только адреса своих прокси, адресов посетителей тут нет. */
function describeProxies() {
  const parts = [];
  if (!fromDns.size) parts.push('из DNS — нет (адрес сайта локальный)');
  for (const [h, r] of fromDns) {
    const addrs = r.v4.concat(r.v6);
    parts.push(`${h} → ${addrs.length ? addrs.join(', ') : '?'}${r.err ? ` (DNS не ответил: ${r.err})` : ''}`);
  }
  parts.push(`TRUSTED_PROXIES — ${fromEnv.list.length ? fromEnv.list.map((e) => `${e.ip}/${e.prefix}`).join(', ') : 'нет'}`);
  if (fromEnv.bad.length) parts.push(`не разобрать в TRUSTED_PROXIES: ${fromEnv.bad.join(', ')}`);
  parts.push(chainTrusted()
    ? 'левее своих прокси — адрес посетителя (PROXY_APPENDS_CLIENT_IP=1)'
    : 'левее последнего адреса не смотрим (PROXY_APPENDS_CLIENT_IP не задан)');
  return parts.join('; ');
}

function refreshProxies() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    fromEnv = parseEnvProxies();
    const hosts = proxyHosts();
    for (const h of [...fromDns.keys()]) if (!hosts.includes(h)) fromDns.delete(h);
    await Promise.all(hosts.map(async (h) => {
      const prev = fromDns.get(h) || { v4: [], v6: [], at: '', err: '' };
      try {
        const got = await resolveHost(h);
        fromDns.set(h, {
          v4: (got.v4 || prev.v4).slice(0, 16),
          v6: (got.v6 || prev.v6).slice(0, 16),
          at: new Date().toISOString(),
          err: ''
        });
      } catch (e) {
        fromDns.set(h, Object.assign({}, prev, { err: String((e && e.code) || 'нет ответа').slice(0, 40) }));
      }
    }));
    rebuild();
    /* DNS не ответил, а адресов хоста ещё не знаем (сбой сразу после
       запуска) — до следующей попытки адрес прокси считался бы адресом
       посетителя. Полчаса не ждём: пробуем снова через минуту. */
    const missing = [...fromDns.values()].some((r) => r.err && !r.v4.length && !r.v6.length);
    if (missing && watching && !retryTimer) {
      retryTimer = setTimeout(() => { retryTimer = null; refreshProxies(); }, RETRY_MS);
      if (retryTimer.unref) retryTimer.unref();
    }
    const desc = describeProxies();
    if (desc !== lastDesc) {
      lastDesc = desc;
      console.log(`Адрес посетителя: свои прокси — ${desc}; и локальные/частные сети`);
    }
  })().catch(() => {}).finally(() => { refreshing = null; });
  return refreshing;
}

/** Запуск: TRUSTED_PROXIES — сразу, DNS — в фоне и раз в полчаса. */
function watchProxies() {
  if (watching) return refreshing || Promise.resolve();
  watching = true;
  try {
    fromEnv = parseEnvProxies();
    rebuild();
  } catch (_) {}
  const p = refreshProxies();
  setInterval(refreshProxies, REFRESH_MS).unref();
  return p;
}

/** Для админа (/api/health): как сервер видит этот запрос. */
function ipDiagnostics(req) {
  const h = (req && req.headers) || {};
  const info = clientIpInfo(req);
  return {
    chain: String(h['x-forwarded-for'] || '').split(',').map((x) => x.trim().slice(0, 80)).filter(Boolean).slice(0, 20),
    realIp: String(h['x-real-ip'] || '').slice(0, 200),
    forwarded: String(h.forwarded || '').slice(0, 300),
    peer: (req && req.socket && req.socket.remoteAddress) || '',
    client: info.ip,
    known: info.known,
    proxies: proxyStatus()
  };
}

module.exports = {
  hit, clientIp, clientIpInfo, watchProxies, ipDiagnostics,
  _test: { normIp, refreshProxies, proxyStatus }
};
