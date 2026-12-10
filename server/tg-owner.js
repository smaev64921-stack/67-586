/**
 * Telegram-админы магазина (пуш «Новый заказ» + кнопки в боте + авто-вход).
 * Не путать с ADMIN_EMAIL на сайте.
 *
 * Источники (объединяются):
 *   TELEGRAM_CHAT_ID / TELEGRAM_CHAT_IDS — через запятую
 *   data/tg-owner.json — chatId или chatIds[]
 *   removedIds[] — удалённые через бота (не возвращаются из env)
 *   первый /start — только если список ещё пуст
 *
 * Тот же список лежит и в базе (таблица meta, ключ tg-owner:list): файл
 * может пропасть или испортиться, а без removedIds удалённый админ из
 * TELEGRAM_CHAT_ID снова получил бы заказы и «Админку» (аудит 2026-12-09,
 * SA-05). Файл пишется атомарно (json-file.js) и остаётся главным: запись в
 * базе догоняет его при чтении. Удалённых из записи в базе добавляем, если
 * она не старше файла (поле at — время последней правки списка): старый файл
 * из копии не вернёт удалённого, а свежая правка файла, которую база не
 * успела догнать (была занята), не откатится.
 * Файл не читается — работаем по записи в базе. Нет и её — список
 * неизвестен: админов у бота нет, по /start владельцем не становится никто,
 * а файл не перезаписывается, пока его не исправят или не удалят.
 */
const path = require('path');
const dbm = require('./db');
const { readJson, writeJsonAtomic } = require('./json-file');

const FILE = path.join(dbm.DATA_DIR, 'tg-owner.json');
const MIRROR_KEY = 'tg-owner:list';

const UNKNOWN_ERR = 'Список админов сейчас не читается (файл tg-owner.json или его запись в базе) — изменения не сохранены. Подробности — в чате ошибок.';

function parseIds(raw) {
  return String(raw || '')
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter((s) => s && s !== 'Значение' && !/^change/i.test(s) && /^-?\d+$/.test(s));
}

function envChatIds() {
  const a = parseIds(process.env.TELEGRAM_CHAT_ID);
  const b = parseIds(process.env.TELEGRAM_CHAT_IDS);
  return [...new Set([...a, ...b])];
}

function cleanIds(list) {
  return [...new Set(parseIds((Array.isArray(list) ? list : []).map(String).join(',')))];
}

/* Время правки сравнивается строками, поэтому всегда в одном виде — ISO,
   как его пишет сервер. Вписанное руками в другом виде приводим к ISO,
   непонятное считаем пустым: тогда удалённые из записи в базе и из
   последнего списка процесса учитываются, как у файла без at. */
const AT_MAX = 253402300799999;        // 9999-12-31T23:59:59.999Z
function canonAt(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) return '';
  const p = Date.parse(s);
  return Number.isFinite(p) && p > 0 && p <= AT_MAX ? new Date(p).toISOString() : '';
}

/** Содержимое файла (или записи в базе) → один и тот же вид. */
function normalize(j) {
  const src = (j && typeof j === 'object') ? j : {};
  const ids = [];
  if (Array.isArray(src.chatIds)) ids.push(...src.chatIds.map(String));
  if (src.chatId != null && String(src.chatId).trim() !== '') ids.push(String(src.chatId));
  return {
    chatIds: cleanIds(ids),
    removedIds: cleanIds(src.removedIds),
    username: String(src.username || ''),
    name: String(src.name || ''),
    at: canonAt(src.at),
    names: (src.names && typeof src.names === 'object' && !Array.isArray(src.names)) ? src.names : {}
  };
}

/* ---- запись в базе ----
   db берём при каждом обращении: после неудачного восстановления базы
   (backup.js) соединение открывается заново. */
let metaDbFor = null;
function metaDb() {
  const d = dbm.db;
  if (metaDbFor !== d) {
    d.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');   // как в rev.js
    metaDbFor = d;
  }
  return d;
}

let mirrorWarned = false;
/** { state: 'ok'|'missing'|'bad'|'error', data } — bad: запись есть, но не JSON; error: база не ответила. */
function mirrorRead() {
  let row;
  try {
    row = metaDb().prepare('SELECT v FROM meta WHERE k = ?').get(MIRROR_KEY);
  } catch (e) {
    if (!mirrorWarned) { mirrorWarned = true; console.warn('tg-owner: запись в базе не читается —', e.message); }
    return { state: 'error', data: null };
  }
  if (!row) return { state: 'missing', data: null };
  try {
    const j = JSON.parse(row.v);
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('не тот формат');
    return { state: 'ok', data: normalize(j) };
  } catch (e) {
    if (!mirrorWarned) { mirrorWarned = true; console.warn('tg-owner: запись в базе испорчена —', e.message); }
    return { state: 'bad', data: null };
  }
}

function mirrorWrite(data) {
  metaDb().prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
    .run(MIRROR_KEY, JSON.stringify(normalize(data)));
}

const HINT_FROM_DB = 'Список админов бота взят из записи в базе; файл перепишется при следующем изменении списка.';
const HINT_UNKNOWN = 'Записи в базе нет, поэтому список админов бота неизвестен: пока файл не исправят, у бота нет админов и по /start им не станет никто. Исправьте JSON по копии, которая лежит рядом (.bad). Если решите файл удалить, сначала впишите свой Telegram ID в TELEGRAM_CHAT_ID, иначе владельцем бота станет тот, кто первым нажмёт /start; тех, кого удаляли через бота, из TELEGRAM_CHAT_ID уберите.';

/* Запись в базе есть, но испорчена: удаление файла тут не поможет — без файла
   и с такой записью список так и останется неизвестным (loadState). */
const HINT_BOTH_BAD = 'Запись списка админов бота в базе тоже испорчена, поэтому список неизвестен: пока файл не исправят, у бота нет админов (ID из TELEGRAM_CHAT_ID тоже не действуют) и по /start им не станет никто. Удалять файл не поможет — без него бот так и останется без админов. Исправьте JSON по копии, которая лежит рядом (.bad), а если исправить нечего — запишите в tg-owner.json {"chatIds":["<ваш Telegram ID>"]}: запись в базе перепишется сама, и ID из TELEGRAM_CHAT_ID снова станут админами; тех, кого удаляли через бота, из TELEGRAM_CHAT_ID сначала уберите.';

/* База не ответила — это не «записи нет»: запись может быть, а этот процесс
   может уже знать список (lastGood). Сообщение уходит один раз на содержимое
   файла, поэтому оно верно и пока база занята, и после. */
const HINT_DB_BUSY = 'База не ответила (занята дольше 5 с), поэтому запись списка админов бота в ней сейчас не прочиталась. Пока так, бот работает по списку, который этот процесс уже читал (если ещё не читал — админов у бота пока нет), а когда база ответит — по записи в ней, если она цела, и файл перепишется при следующем изменении списка. Если записи в базе нет или она испорчена, админов у бота не будет, пока не исправите JSON по копии, которая лежит рядом (.bad).';

const HINT_ROW_BAD = 'Файла tg-owner.json нет, а запись списка админов бота в базе (таблица meta, ключ tg-owner:list) испорчена — у бота нет админов, по /start им не станет никто. Верните tg-owner.json из своей копии папки data/ — запись в базе перепишется сама; тех, кого удаляли через бота уже после этой копии, удалите снова. Если копии нет, создайте tg-owner.json с текстом {"chatIds":["<ваш Telegram ID>"]} — запись в базе перепишется сама, и ID из TELEGRAM_CHAT_ID снова станут админами; тех, кого удаляли через бота, из TELEGRAM_CHAT_ID сначала уберите.';

/* Последний список, который удалось прочитать. Нужен, когда файл не читается
   (или его нет), а база на миг занята дольше busy_timeout: тогда работаем по
   нему, а не оставляем бота без админов (в том числе из TELEGRAM_CHAT_ID,
   если файл ещё ни разу не писался). Удалённые в нём тоже есть. Испорченная
   или пропавшая запись в базе — не «занята»: там список неизвестен, пока файл
   не вернут. */
let lastGood = null;
let rowBadReported = false;

/* База хоть раз ответила этому процессу (запись прочиталась, её нет или она
   испорчена). До этого, пока база занята, список известен только по файлу —
   без удалённых, которые есть лишь в записи в базе (файл из старой копии), и
   без её времени правки. Читать по нему можно, а менять список нельзя: правка
   со свежим временем перебила бы запись в базе, и удалённый вернулся бы
   навсегда; или запись с более поздним временем отменила бы правку, которую
   бот уже подтвердил (проверка 45d93c7, R45-1 и R45-2). Запись одних имён
   тоже ждёт: база могла освободиться к записи и получить старый список. */
let rowSeen = false;
const BUSY_ERR = 'База сейчас занята — список админов не изменён. Попробуйте ещё раз через несколько секунд.';

/**
 * Текущий список: { fileState, known, blind, cur }.
 * known — список известен: файл целый, или есть запись в базе, или нет ни
 * файла, ни записи (новый бот), или база занята дольше busy_timeout, но
 * список уже читался или писался этим процессом (lastGood). Файл не читается
 * (или его нет), а запись в базе испорчена, или база не ответила, а список
 * этим процессом ещё не читался, — список неизвестен: иначе на это время
 * вернулись бы удалённые админы из TELEGRAM_CHAT_ID, а бот достался бы
 * первому, кто нажмёт /start.
 * blind — база этому процессу ещё ни разу не ответила (rowSeen): список
 * читать можно, менять нельзя.
 */
function loadState() {
  const m = mirrorRead();
  if (m.state !== 'error') rowSeen = true;
  const mirror = m.state === 'ok' ? m.data : null;
  const f = readJson(FILE, {
    hint: mirror ? HINT_FROM_DB : m.state === 'error' ? HINT_DB_BUSY : m.state === 'bad' ? HINT_BOTH_BAD : HINT_UNKNOWN
  });
  const file = f.state === 'ok' ? normalize(f.data) : null;
  let cur = null;
  if (file) {
    /* Запись в базе (и последний список этого процесса) не старше файла —
       их удалённых тоже считаем удалёнными: файл из старой копии, правка
       файла руками. Файл новее — его правку база просто не успела догнать
       (была занята), и главная она. Время у сложенного списка — самое
       свежее из сложенных: со старым at из копии запись в базе и lastGood
       «постарели» бы, и следующая, чуть менее старая копия вернула бы
       удалённых (проверка 48aa1c1, OWN-1). */
    const refs = [mirror, lastGood].filter((r) => r && !(file.at && r.at < file.at));
    const at = refs.reduce((a, r) => (r.at > a ? r.at : a), file.at);
    cur = refs.length
      ? Object.assign({}, file, { removedIds: cleanIds(file.removedIds.concat(...refs.map((r) => r.removedIds))), at })
      : file;
    /* Запись в базе догоняет файл: первый запуск после обновления,
       восстановленная старая копия базы, правка файла руками. */
    if (m.state !== 'error' && (!mirror || JSON.stringify(mirror) !== JSON.stringify(cur))) {
      try { mirrorWrite(cur); } catch (e) { console.warn('tg-owner: запись в базе не обновилась —', e.message); }
    }
  } else if (mirror) {
    /* Файла нет. Этот процесс менял список позже, чем обновилась запись в
       базе (база тогда была занята), — берём своё, и запись догоняет. */
    cur = lastGood && lastGood.at && mirror.at < lastGood.at ? lastGood : mirror;
    if (cur !== mirror) {
      try { mirrorWrite(cur); } catch (e) { console.warn('tg-owner: запись в базе не обновилась —', e.message); }
    }
  } else if (f.state === 'missing' && m.state === 'missing') {
    cur = normalize({});                 // новый бот: ни файла, ни записи
  } else if (m.state === 'error' && lastGood) {
    cur = lastGood;                      // база занята — список прежний
  }
  if (!cur && f.state === 'missing' && m.state === 'bad' && !rowBadReported) {
    rowBadReported = true;
    console.error(HINT_ROW_BAD);
  }
  if (cur) lastGood = cur;
  return { fileState: f.state, known: !!cur, blind: !rowSeen, cur: cur || normalize({}) };
}

/** Файл и запись в базе — одним содержимым. Файл не записался — бросает, база не трогается. */
function save(data) {
  writeJsonAtomic(FILE, data);
  lastGood = normalize(data);          // запись в базе может не пройти — помним сами
  try { mirrorWrite(data); } catch (e) { console.warn('tg-owner: запись в базе не обновилась —', e.message); }
}

function fileShape(cur, patch = {}) {
  const next = Object.assign({}, cur, patch);
  return {
    chatId: next.chatIds[0] || '',
    chatIds: next.chatIds,
    removedIds: next.removedIds,
    username: next.username || '',
    name: next.name || '',
    at: next.at || '',
    names: next.names || {}
  };
}

/* Время правки списка только растёт. Часы сервера могли уйти вперёд и
   вернуться (NTP) — тогда копия файла из того «будущего» выглядела бы
   новее свежей правки и вернула бы удалённых (проверка 48aa1c1, OWN-2).
   prevAt уже прошёл canonAt: ISO или пусто. */
function nextAt(prevAt) {
  const p = Date.parse(prevAt);
  const n = Date.now();
  return new Date(Number.isFinite(p) && p >= n && p < AT_MAX ? p + 1 : n).toISOString();
}

/** Список известен — записывает и возвращает данные; неизвестен (или база
    этому процессу ещё не ответила) — null. */
function writeStored(chatIds, from = {}, removedIds = null, state = null) {
  const s = state || loadState();
  if (!s.known || s.blind) return null;
  const prev = s.cur;
  const uniq = cleanIds(chatIds);
  const removed = removedIds != null ? cleanIds(removedIds) : prev.removedIds;
  const data = fileShape(prev, {
    chatIds: uniq,
    removedIds: removed,
    username: (from && from.username) || prev.username || '',
    name: from
      ? [from.first_name, from.last_name].filter(Boolean).join(' ').trim()
      : (prev.name || ''),
    at: nextAt(prev.at)
  });
  save(data);
  return data;
}

/* ---- имена админов ----
   В списке «Админы» были одни цифры ID — не понять, кто есть кто. Имя
   запоминаем, когда админ пишет боту, а для остальных бот спрашивает его
   у Telegram (getChat) и тоже кладёт сюда. */
function ownerNames() {
  const s = loadState();
  return s.known ? s.cur.names : {};
}

function rememberOwnerName(chatId, from = {}) {
  const id = String(chatId || '');
  if (!/^-?\d+$/.test(id) || !from) return;
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  const username = String(from.username || '').trim();
  if (!name && !username) return;
  const s = loadState();
  /* Список неизвестен — файл не трогаем: запись одних имён стёрла бы его.
     База ещё не ответила — тоже: имя запомним при следующем сообщении. */
  if (!s.known || s.blind) return;
  const prev = s.cur.names[id] || {};
  const same = prev.name === name && prev.username === username;
  /* Файл испорчен или пропал, а список известен по базе — заодно вернём файл. */
  if (same && s.fileState === 'ok') return;
  const names = Object.assign({}, s.cur.names, {
    [id]: same ? prev : { name, username, at: new Date().toISOString() }
  });
  try {
    save(fileShape(s.cur, { names }));
  } catch (e) {
    console.warn('tg-owner: имя админа не сохранено —', e.message);
  }
}

/** Админы по известному списку: env + файл − удалённые. Список неизвестен — никого. */
function ownerIdsOf(s) {
  if (!s.known) return [];
  const removed = new Set(s.cur.removedIds);
  return [...new Set([...envChatIds(), ...s.cur.chatIds])].filter((id) => !removed.has(String(id)));
}

/** Все chat_id админов бота (env + файл − удалённые). */
function getOwnerChatIds() {
  return ownerIdsOf(loadState());
}

/** Первый админ (совместимость). */
function getOwnerChatId() {
  return getOwnerChatIds()[0] || '';
}

function isOwnerChat(chatId) {
  const id = String(chatId || '');
  if (!id) return false;
  return getOwnerChatIds().includes(id);
}

/* ---- админы по номеру телефона ----
   Бот получает номер от самого Telegram (кнопка «Поделиться контактом»),
   подделать его в запросе нельзя. Список задаётся в ADMIN_PHONES, например:
   ADMIN_PHONES=+79001234567,+79007654321
   Работает вместе со списком chat_id: достаточно совпасть чему-то одному. */
function normPhone(raw) {
  try {
    return require('./sms').normalizePhone(raw) || '';
  } catch (_) {
    return '';
  }
}

function getOwnerPhones() {
  const raw = String(process.env.ADMIN_PHONES || process.env.TELEGRAM_ADMIN_PHONES || '');
  /* режем только по запятой/точке с запятой: внутри номера бывают пробелы
     и дефисы («+7 900 123-45-67»), и по \s он бы развалился на куски */
  return [...new Set(
    raw.split(/[,;\n]+/).map((s) => normPhone(s)).filter(Boolean)
  )];
}

function isOwnerPhone(phone) {
  const list = getOwnerPhones();
  if (!list.length) return false;
  const p = normPhone(phone);
  return !!p && list.includes(p);
}

function hasOwner() {
  return getOwnerChatIds().length > 0;
}

/**
 * Закрепить первого владельца при /start, если список ещё пуст.
 * Уже известные TELEGRAM_CHAT_ID не перезаписываются. Файл списка есть, но
 * не читается, или в списке кого-то уже удаляли — не закрепляем никого:
 * иначе бот достался бы первому, кто нажмёт /start.
 */
function claimOwner(chatId, from = {}) {
  const id = String(chatId);
  const s = loadState();
  if (!s.known || s.fileState === 'bad') {
    return { claimed: false, already: false, blocked: true, chatId: '' };
  }
  const existing = ownerIdsOf(s);
  if (existing.includes(id)) {
    return { claimed: false, already: true, chatId: id };
  }
  if (existing.length) {
    return { claimed: false, already: true, chatId: existing[0] };
  }
  /* База ещё не ответила — удалённые из записи в ней неизвестны: не закрепляем. */
  if (s.cur.removedIds.length || s.blind) {
    return { claimed: false, already: false, blocked: true, chatId: '' };
  }
  try {
    writeStored([id], from, [], s);
  } catch (e) {
    console.error('Telegram owner: не сохранён —', e.message);
    return { claimed: false, already: false, chatId: '' };
  }
  console.log('Telegram owner claimed:', id, from.username || '');
  return { claimed: true, already: false, chatId: id };
}

/** Добавить админа бота (пишется в data/tg-owner.json, env тоже учитывается). */
function addOwner(chatId, from = {}) {
  const id = String(chatId || '').trim();
  if (!/^-?\d+$/.test(id)) {
    return { ok: false, error: 'Нужен числовой Telegram ID' };
  }
  const s = loadState();
  if (!s.known) return { ok: false, error: UNKNOWN_ERR };
  if (s.blind) return { ok: false, error: BUSY_ERR };
  const removed = s.cur.removedIds.filter((x) => String(x) !== id);
  const all = ownerIdsOf(s);
  try {
    if (all.includes(id)) {
      writeStored(all, from, removed, s);
      return { ok: true, already: true, chatId: id, chatIds: all };
    }
    const next = [...all, id];
    writeStored(next, from, removed, s);
    return { ok: true, already: false, chatId: id, chatIds: next };
  } catch (e) {
    return { ok: false, error: 'Не удалось сохранить список: ' + e.message };
  }
}

/** Убрать админа. Нельзя удалить себя и последнего. */
function removeOwner(chatId, byChatId) {
  const id = String(chatId || '').trim();
  const by = String(byChatId || '').trim();
  if (!/^-?\d+$/.test(id)) {
    return { ok: false, error: 'Нужен числовой Telegram ID' };
  }
  const s = loadState();
  if (!s.known) return { ok: false, error: UNKNOWN_ERR };
  if (s.blind) return { ok: false, error: BUSY_ERR };
  const all = ownerIdsOf(s);
  if (!all.includes(id)) {
    return { ok: false, error: 'Этого ID нет в списке админов' };
  }
  if (by && id === by) {
    return { ok: false, error: 'Нельзя удалить самого себя' };
  }
  if (all.length <= 1) {
    return { ok: false, error: 'Нельзя удалить последнего админа' };
  }
  const next = all.filter((x) => String(x) !== id);
  const removed = [...new Set([...s.cur.removedIds, id])];
  try {
    writeStored(next, {}, removed, s);
  } catch (e) {
    return { ok: false, error: 'Не удалось сохранить список: ' + e.message };
  }
  return { ok: true, chatId: id, chatIds: next };
}

module.exports = {
  getOwnerChatId,
  getOwnerChatIds,
  isOwnerChat,
  getOwnerPhones,
  isOwnerPhone,
  hasOwner,
  claimOwner,
  addOwner,
  removeOwner,
  ownerNames,
  rememberOwnerName,
  FILE,
  MIRROR_KEY
};
