/**
 * Очередь сообщений бота, которые ещё не дошли до Telegram.
 *
 * Зачем. Сервер в Москве ходит в Telegram через ретранслятор за границей
 * (tg-relay.js). Вечером 26.12.2026 у ретранслятора кончился сертификат, и
 * бот замолчал. Сообщения отправлялись один раз, и всё, что случилось в тот
 * вечер, пропало бы: новый заказ, «покупатель отменил — верните деньги», «в
 * пути» с треком. А карточки в чатах так и остались бы с прежним статусом.
 *
 * Как устроено. Запись встаёт в очередь ДО отправки и уходит из неё, когда
 * Telegram сообщение принял. Поэтому его не теряет ни обрыв связи, ни
 * перезапуск сервера посреди отправки. Когда и что досылать, решает
 * telegram-bot.js (QUEUED, deliver, resendQueue); здесь — только хранение.
 *
 * Почему в базе, а не в data/tg-*.json. На выкатке старый и новый контейнер
 * какое-то время работают вместе, и досылать могут оба. claim() забирает
 * запись одним UPDATE, второму она уже не достанется. С файлом «прочитал —
 * записал» человек мог бы получить два одинаковых сообщения.
 *
 * Запись (job) — одна на сообщение и чат, сколько бы раз статус ни сменился:
 *   who    — что это: 'owner' и 'buyer' — карточка заказа у админа и у
 *            покупателя, остальные виды — в QUEUED (telegram-bot.js);
 *   num    — номер заказа (у отзыва — номер отзыва, у тревоги — о чём она);
 *   chatId — чат админа. У покупателя пуст: его чат ищем при отправке, за
 *            время сбоя он мог подключить другой Telegram или отключить бота;
 *   text   — готовый текст новости, status — статус заказа, о котором она. У
 *            карточек пусто: их бот собирает по заказу в момент отправки, и
 *            уходит нынешний статус, а не те, что были по дороге к нему;
 *   isNew  — первая карточка нового заказа, в этом чате её ещё не было;
 *   was, wasTrack — статус и трек, которые покупатель видит в чате сейчас, by —
 *            кто сменил их последним: по ним решается, звенеть ли (isLoudChange);
 *   at     — когда случилось последнее событие, rev — его метка. Пока сообщение
 *            летит, статус может смениться ещё раз: done() убирает запись,
 *            только если метка прежняя.
 * Заказы, оформленные до появления очереди, сами в неё не попадают: старое
 * никому не рассылается.
 *
 * add, release и done не бросают ошибок: с занятой базой обходятся памятью.
 * get, list и claim — бросают.
 */
const crypto = require('crypto');
const dbm = require('./db');

/* Чего нет в таблице, созданной 27.12.2026 первой версией очереди: в ней были
   только карточки новых заказов, поэтому is_new по умолчанию 1. */
const ADDED = {
  rev: "TEXT NOT NULL DEFAULT ''",
  is_new: 'INTEGER NOT NULL DEFAULT 1',
  was: 'TEXT',
  was_track: 'TEXT',
  changed_by: 'TEXT',
  text: 'TEXT',
  status: 'TEXT'
};

/* Свободная запись — не 0, а FREE. На выкатке рядом ещё работает версия от
   27.12.2026 (e69feb6): она знает только первые карточки новых заказов, а всё
   остальное сняла бы с очереди, не отправив. Запись с busy_until в будущем для
   неё занята, такую она не трогает. Свои она ставит с нулём — их отправит
   любая из двух. */
const FREE = Date.UTC(9999, 0);
const isBusy = (until, now) => until > now && until !== FREE;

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
    const has = d.prepare('PRAGMA table_info(tg_order_queue)').all().map((c) => c.name);
    for (const [name, def] of Object.entries(ADDED)) {
      if (has.includes(name)) continue;
      try {
        d.exec(`ALTER TABLE tg_order_queue ADD COLUMN ${name} ${def}`);
      } catch (e) {
        if (!/duplicate column/i.test(e.message)) throw e;     // соседний контейнер успел раньше
      }
    }
    readyFor = d;
  }
  return d;
}

const COLS = `who, num, chat_id AS chatId, at, busy_until AS busyUntil, refused, rev,
  is_new AS isNew, was, was_track AS wasTrack, changed_by AS "by", text, status`;
const THIS = 'who = ? AND num = ? AND chat_id = ?';
const ids = (job) => [String(job.who), String(job.num), String(job.chatId || '')];
const keyOf = (job) => ids(job).join('|');

/* Что не вышло записать в базу (занята дольше 5 с, кончилось место): ключ →
   запись, null — уже доставлена. Пока процесс жив, это главнее записи в базе:
   иначе доставленное сообщение, которое не удалось убрать, уходило бы в чат
   снова и снова. */
const overlay = new Map();

function warn(what, e) {
  console.warn(`TG очередь: ${what} —`, e.message);
}

/* Такая запись уже ждёт. Что человек видит в чате, знает она, а кто сменил
   статус последним — новая. То же самое делает ON CONFLICT в add(). */
function merge(old, r) {
  if (!old) return r;
  return {
    ...old,
    at: r.at,
    rev: r.rev,
    refused: 0,
    isNew: old.isNew || r.isNew,
    was: old.was ?? r.was,
    wasTrack: old.wasTrack ?? r.wasTrack,
    by: r.by ?? old.by,
    text: r.text ?? old.text,
    status: r.status ?? old.status
  };
}

/** Поставить в очередь. Уже ждёт — запись остаётся одна, с новой меткой. */
function add(jobs) {
  if (!jobs.length) return;
  const rows = jobs.map((job) => {
    const [who, num, chatId] = ids(job);
    return merge(overlay.get(keyOf(job)), {
      who,
      num,
      chatId,
      at: Date.now(),
      busyUntil: FREE,
      refused: 0,
      rev: crypto.randomBytes(6).toString('hex'),
      isNew: job.isNew ? 1 : 0,
      was: job.was ?? null,
      wasTrack: job.was == null ? null : String(job.wasTrack || ''),
      by: job.by ?? null,
      text: job.text ?? null,
      status: job.status ?? null
    });
  });
  try {
    const d = table();
    for (const r of rows) {
      /* прежняя доставлена, но не убралась — новая не должна к ней пристать */
      if (overlay.get(keyOf(r)) === null) d.prepare(`DELETE FROM tg_order_queue WHERE ${THIS}`).run(...ids(r));
    }
    /* одним запросом: занятую базу ждём один раз, а не на каждой строке */
    d.prepare(`INSERT INTO tg_order_queue (who, num, chat_id, at, busy_until, rev, is_new, was, was_track, changed_by, text, status)
      VALUES ${rows.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}
      ON CONFLICT (who, num, chat_id) DO UPDATE SET
        at = excluded.at,
        rev = excluded.rev,
        refused = 0,
        is_new = MAX(is_new, excluded.is_new),
        was = COALESCE(was, excluded.was),
        was_track = COALESCE(was_track, excluded.was_track),
        changed_by = COALESCE(excluded.changed_by, changed_by),
        text = COALESCE(excluded.text, text),
        status = COALESCE(excluded.status, status)`)
      .run(...rows.flatMap((r) => [...ids(r), r.at, r.busyUntil, r.rev, r.isNew, r.was, r.wasTrack, r.by, r.text, r.status]));
    for (const r of rows) overlay.delete(keyOf(r));
  } catch (e) {
    warn('запись не прошла, держу в памяти', e);
    for (const r of rows) {
      let old = null;
      try { old = get(r); } catch (_) {}
      overlay.set(keyOf(r), merge(old, r));
    }
  }
}

/** Запись, если она ещё ждёт отправки, иначе null. */
function get(job) {
  const key = keyOf(job);
  if (overlay.has(key)) return overlay.get(key);
  return table().prepare(`SELECT ${COLS} FROM tg_order_queue WHERE ${THIS}`).get(...ids(job)) || null;
}

/** Вся очередь: кто раньше встал, тот раньше и уйдёт. */
function list() {
  return table().prepare(`SELECT ${COLS} FROM tg_order_queue ORDER BY rowid`).all()
    .filter((r) => !overlay.has(keyOf(r)))
    .concat([...overlay.values()].filter(Boolean));
}

/**
 * Забрать запись на отправку. null — её уже отправляют (другой вызов или
 * соседний контейнер) или в очереди её больше нет. ms — на сколько: упади
 * сервер посреди отправки, запись потом освободится сама.
 */
function claim(job, ms) {
  const key = keyOf(job);
  const now = Date.now();
  if (overlay.has(key)) {
    const mem = overlay.get(key);
    if (!mem || isBusy(mem.busyUntil, now)) return null;
    mem.busyUntil = now + ms;
    return { ...mem };
  }
  return table().prepare(`UPDATE tg_order_queue SET busy_until = ? WHERE ${THIS} AND (busy_until <= ? OR busy_until = ${FREE}) RETURNING ${COLS}`)
    .get(now + ms, ...ids(job), now) || null;
}

const PATCH = { refused: 'refused', isNew: 'is_new', was: 'was', wasTrack: 'was_track' };

/** Отпустить: запись ещё нужна. patch — что в ней теперь иначе (ключи — в PATCH). */
function release(job, patch = {}) {
  const mem = overlay.get(keyOf(job));
  if (mem) {
    Object.assign(mem, { busyUntil: FREE }, patch);
    return;
  }
  const keys = Object.keys(patch);
  try {
    table().prepare(`UPDATE tg_order_queue SET busy_until = ${FREE}${keys.map((k) => `, ${PATCH[k]} = ?`).join('')} WHERE ${THIS}`)
      .run(...keys.map((k) => patch[k]), ...ids(job));
  } catch (e) {
    warn('запись не освобождена', e);          // освободится сама, когда выйдет busy_until
  }
}

/**
 * Ушло или больше не нужно. job — запись из claim() или get(). false — с тех
 * пор случилось новое, и запись осталась в очереди.
 */
function done(job) {
  const key = keyOf(job);
  const mem = overlay.get(key);
  if (mem && mem.rev !== job.rev) return false;
  try {
    /* запись из памяти главнее той, что в базе, — ту убираем с любой меткой */
    const gone = mem
      ? table().prepare(`DELETE FROM tg_order_queue WHERE ${THIS}`).run(...ids(job))
      : table().prepare(`DELETE FROM tg_order_queue WHERE ${THIS} AND rev = ?`).run(...ids(job), job.rev);
    if (!mem && !gone.changes && get(job)) return false;
    overlay.delete(key);
  } catch (e) {
    warn('запись не убрана', e);
    overlay.set(key, null);
  }
  return true;
}

module.exports = { add, get, list, claim, release, done };
