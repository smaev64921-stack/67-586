/**
 * Очередь карточек «Новый заказ», которые ещё не дошли до Telegram.
 *
 * Зачем. Сервер в Москве ходит в Telegram через ретранслятор за границей
 * (tg-relay.js). Вечером 26.12.2026 у ретранслятора кончился сертификат, и
 * бот замолчал. Карточка нового заказа отправлялась один раз, а заказ
 * отмечался как «админы знают» при любом исходе: приди заказ в тот вечер —
 * сообщение о нём пропало бы, сам заказ остался бы только в админке.
 *
 * Как устроено. Карточка встаёт в очередь ДО отправки и уходит из неё, когда
 * Telegram её принял. Поэтому её не теряет ни обрыв связи, ни перезапуск
 * сервера посреди отправки. Когда и что досылать, решает telegram-bot.js
 * (deliverCard, resendOrderCards); здесь — только хранение.
 *
 * Почему в базе, а не в data/tg-*.json. На выкатке старый и новый контейнер
 * какое-то время работают вместе, и досылать могут оба. claim() забирает
 * карточку одним UPDATE, второму она уже не достанется. С файлом «прочитал —
 * записал» покупатель или админ мог бы получить две одинаковые.
 *
 * Записаны только номер заказа и чат. Саму карточку бот собирает по заказу
 * из базы в момент отправки: придёт нынешний статус, а не тот, что был при
 * сбое. Заказы, оформленные до появления очереди, в неё не попадают, поэтому
 * старое никому не рассылается.
 *
 * Карточка (job): who — 'owner' (админ бота) или 'buyer' (покупатель), num —
 * номер заказа, chatId — чат админа. У покупателя chatId пуст: его чат ищем
 * при отправке, за время сбоя он мог подключить другой Telegram или
 * отключить уведомления.
 */
const dbm = require('./db');

/* db берём при каждом обращении: после восстановления базы (backup.js)
   соединение открывается заново. */
let readyFor = null;
function table() {
  const d = dbm.db;
  if (readyFor !== d) {
    d.exec(`CREATE TABLE IF NOT EXISTS tg_order_queue (
      who TEXT NOT NULL,
      num TEXT NOT NULL,
      chat_id TEXT NOT NULL DEFAULT '',
      at INTEGER NOT NULL,
      busy_until INTEGER NOT NULL DEFAULT 0,
      refused INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (who, num, chat_id)
    )`);
    readyFor = d;
  }
  return d;
}

const ids = (job) => [String(job.who), String(job.num), String(job.chatId || '')];
const keyOf = (job) => ids(job).join('|');

/* Что не вышло записать в базу (занята дольше 5 с, кончилось место): ключ →
   карточка, null — уже доставлена. Пока процесс жив, это главнее записи в
   базе: иначе доставленная карточка, которую не удалось убрать, уходила бы в
   чат снова и снова. */
const overlay = new Map();

function warn(what, e) {
  console.warn(`TG очередь карточек: ${what} —`, e.message);
}

/** Поставить карточки в очередь. Те, что уже стоят, не трогаем. */
function add(jobs) {
  for (const job of jobs) {
    try {
      table().prepare('INSERT OR IGNORE INTO tg_order_queue (who, num, chat_id, at) VALUES (?, ?, ?, ?)')
        .run(...ids(job), Date.now());
      overlay.delete(keyOf(job));
    } catch (e) {
      warn('запись не прошла, держу в памяти', e);
      const [who, num, chatId] = ids(job);
      overlay.set(keyOf(job), { who, num, chatId, at: Date.now(), busyUntil: 0, refused: 0 });
    }
  }
}

/** Ждёт ли карточка отправки. */
function has(job) {
  const key = keyOf(job);
  if (overlay.has(key)) return !!overlay.get(key);
  try {
    return !!table().prepare('SELECT 1 FROM tg_order_queue WHERE who = ? AND num = ? AND chat_id = ?').get(...ids(job));
  } catch (_) {
    return false;
  }
}

/** Все карточки в очереди, старые сверху. */
function list() {
  let rows = [];
  try {
    rows = table().prepare('SELECT who, num, chat_id AS chatId, at, busy_until AS busyUntil, refused FROM tg_order_queue').all();
  } catch (e) {
    warn('не читается', e);
  }
  return rows.filter((r) => !overlay.has(keyOf(r)))
    .concat([...overlay.values()].filter(Boolean))
    .sort((a, b) => a.at - b.at);
}

/**
 * Забрать карточку на отправку. false — её уже отправляют (другой вызов или
 * соседний контейнер) или в очереди её больше нет. ms — на сколько: упади
 * сервер посреди отправки, карточка потом освободится сама.
 */
function claim(job, ms) {
  const now = Date.now();
  const mem = overlay.get(keyOf(job));
  if (overlay.has(keyOf(job))) {
    if (!mem || mem.busyUntil > now) return false;
    mem.busyUntil = now + ms;
    return true;
  }
  try {
    return table().prepare(`UPDATE tg_order_queue SET busy_until = ?
      WHERE who = ? AND num = ? AND chat_id = ? AND busy_until <= ?`)
      .run(now + ms, ...ids(job), now).changes === 1;
  } catch (e) {
    warn('карточка не взята', e);
    return false;
  }
}

/** Не ушла — карточка снова свободна. refused — сколько раз Telegram не принял само сообщение. */
function release(job, refused) {
  const mem = overlay.get(keyOf(job));
  if (mem) {
    mem.busyUntil = 0;
    mem.refused = refused;
    return;
  }
  try {
    table().prepare('UPDATE tg_order_queue SET busy_until = 0, refused = ? WHERE who = ? AND num = ? AND chat_id = ?')
      .run(refused, ...ids(job));
  } catch (e) {
    warn('карточка не освобождена', e);        // освободится сама, когда выйдет busy_until
  }
}

/** Ушла или больше не нужна. */
function done(job) {
  try {
    table().prepare('DELETE FROM tg_order_queue WHERE who = ? AND num = ? AND chat_id = ?').run(...ids(job));
    overlay.delete(keyOf(job));
  } catch (e) {
    warn('карточка не убрана', e);
    overlay.set(keyOf(job), null);
  }
}

module.exports = { add, has, list, claim, release, done };
