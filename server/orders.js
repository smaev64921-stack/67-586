const crypto = require('crypto');
const { db } = require('./db');
const { getProduct, checkStock, stockTx, deductStock, restoreStock, CUSTOM_SIZE, MADE_DAYS } = require('./products');
const { createPayment, configured, getPayment, lookupPayment, cancelPayment, payMethodType, paidWithLabel } = require('./yookassa');
const shipLive = require('./ship-live');

/* Сколько ждём оплату. Меньше — быстрее возвращается остаток на склад
   и меньше висит «мёртвых» заказов. Столько же показывает таймер на
   витрине (payUntilMs), их нельзя разводить. */
const PAY_WAIT_MS = 10 * 60 * 1000;

/* Когда заказ впервые стал «Доставлен» (ISO 8601): от этой даты считается
   срок возврата, а не от даты оформления — пошив «под заказ» и дорога
   съедали бы его целиком. Пусто — старый заказ или ещё не доставлен.
   Колонку добавляем тут, как db.js добавляет свои: повторный запуск ничего
   не меняет. */
try { db.exec('ALTER TABLE orders ADD COLUMN delivered_at TEXT'); } catch (_) {}

/* Сколько вещей со склада может держать за собой один покупатель (админ —
   без пределов, «под заказ» — тоже: такие вещи склад не занимают). Без
   предела новый аккаунт одним заказом бронировал все размеры, и остальные
   видели «нет в наличии». Цифры можно поменять переменными окружения. */
function envInt(name, def, min, max) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n >= min && n <= max ? n : def;
}
const maxPerSize = () => envInt('CHECKOUT_MAX_PER_SIZE', 5, 1, 99);
const maxUnpaidUnits = () => envInt('CHECKOUT_MAX_UNPAID_UNITS', 10, 1, 9999);

/* Для разметки Telegram: всё пришедшее извне экранируем */
const escTg = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/* Тревога владельцу: Telegram всем админам бота и push админам сайта — о
   том, что требует рук (вернуть деньги, присмотреться к покупателю). Один и
   тот же повод (key) — не чаще раза в час: повторы ЮKassa и скрипты иначе
   засыпали бы чат одинаковыми сообщениями. */
const _alertAt = new Map();
/* «Шумные» тревоги (частые попытки, предел брони) — не больше 20 в час на
   всех: скрипт с сотен адресов иначе превратил бы Telegram владельца в ленту
   спама. Тревоги о деньгах (вернуть оплату) этот предел не трогает. */
const NOISY_PER_HOUR = 20;
let _noisyHour = 0;
let _noisyCount = 0;
/* refund — заказ, за который вернуть деньги: { num, status }. */
function ownerAlert(key, { title, lines = [], push: pushText = '', tag = '', noisy = false, refund = null } = {}) {
  if (key) {
    const now = Date.now();
    const at = _alertAt.get(key);
    if (at && now - at < 60 * 60 * 1000) return;
    if (_alertAt.size > 2000) _alertAt.clear();
    _alertAt.set(key, now);
  }
  if (noisy) {
    const hour = Math.floor(Date.now() / 3600000);
    if (hour !== _noisyHour) { _noisyHour = hour; _noisyCount = 0; }
    if (++_noisyCount > NOISY_PER_HOUR) {
      console.warn('[ALERT, без рассылки — предел в час]', title, '·', String(pushText || '').slice(0, 200));
      return;
    }
  }
  console.warn('[ALERT]', title, '·', String(pushText || '').slice(0, 200));
  (async () => {
    try {
      const { sendText, tellOwners } = require('./telegram-bot');
      const { getOwnerChatIds } = require('./tg-owner');
      const text = [`⚠️ <b>${escTg(title)}</b>`].concat(lines).join('\n');
      /* О деньгах — через очередь бота: нет связи с Telegram — дойдёт, когда
         появится. «Частые попытки» потом уже ни к чему. */
      if (refund) return await tellOwners('refund', refund.num, text, refund.status);
      for (const id of getOwnerChatIds()) {
        try { await sendText(id, text); } catch (_) {}
      }
    } catch (_) {}
  })();
  pushSafe((push) => push.sendToAdmins({
    title: String(title || '').slice(0, 80),
    body: String(pushText || '').slice(0, 180),
    tag: tag || ('lc-alert-' + String(key || Date.now()).slice(0, 40)),
    url: '/#admin'
  }));
}

function orderCreatedMs(row) {
  const s = String((row && row.created_at) || '').trim();
  if (!s) return 0;
  const iso = /Z$|[+-]\d{2}:?\d{2}$/.test(s) ? s.replace(' ', 'T') : s.replace(' ', 'T') + 'Z';
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

function awaitingPayRow(row) {
  return !!(row && row.status === 'Ожидает оплаты' && row.pay_status !== 'paid' && row.pay_status !== 'manual');
}

/* Вещи заказа из базы. Испорченная строка не должна навсегда закрыть отмену
   или оплату: двигаем то, что прочли. */
function orderItems(row) {
  let items = [];
  try { items = JSON.parse(row.items_json || '[]'); } catch (_) {}
  return Array.isArray(items) ? items.filter((it) => it && it.id != null) : [];
}

/* Вещи уходят со склада и возвращаются только тут и только вместе с отметкой
   stock_reserved: «сравнить и записать» одной записью. Отметка уже такая —
   склад своё получил, второй раз не двигаем. Склад не сдвинулся (база занята,
   сбой) — и отметка прежняя, повтор сделает всё заново. По отдельности отметка
   менялась первой: отмена срывалась на складе, повтор видел «уже вернули», и
   вещи пропадали из продажи. */
function takeStock(id, items) {
  stockTx(() => {
    const up = db.prepare('UPDATE orders SET stock_reserved = 1 WHERE id = ? AND stock_reserved = 0').run(id);
    if (up.changes === 1) deductStock(items);
  });
}
function returnStock(id, items) {
  stockTx(() => {
    const up = db.prepare('UPDATE orders SET stock_reserved = 0 WHERE id = ? AND stock_reserved = 1').run(id);
    if (up.changes === 1) restoreStock(items);
  });
}

/* Время вышло, а оплаты нет. Раньше строка отсюда УДАЛЯЛАСЬ, и это стоило
   слишком дорого:
     — уведомление от ЮKassa могло опоздать (её вебхук повторяется, а сервер
       перезапускается при каждом выкате) — деньги списаны, а заказа нет;
     — возврат покупателя с оплаты идёт через getOrderByNum, а тот сначала
       чистит просрочку и только потом читает строку: запрос, который должен
       был подтвердить оплату, сам же заказ и уносил;
     — номера выдаются как «последний в таблице плюс один», поэтому после
       удаления они начинали повторяться, и поздний вебхук от стёртого заказа
       мог пометить оплаченным чужой новый.
   Теперь заказ не исчезает, а становится отменённым. Владелец видит его в
   панели, номер занят навсегда, а если оплата всё-таки придёт — markPaid
   поднимет заказ обратно в работу. */
function expireUnpaidOrder(row) {
  if (!row || !awaitingPayRow(row)) return false;
  const created = orderCreatedMs(row);
  if (!created || Date.now() - created < PAY_WAIT_MS) return false;
  /* Отмена и возврат на склад — одной записью: сорвалось — заказ остаётся
     неоплаченным, и следующий обход повторит всё целиком. За отменённым
     заказом вещи уже никто не ищет. */
  const off = stockTx(() => {
    const info = db.prepare(`
      UPDATE orders
         SET status = 'Отменён',
             pay_status = 'expired',
             updated_at = datetime('now')
      WHERE id = ? AND status = 'Ожидает оплаты' AND pay_status != 'paid' AND pay_status != 'manual'
    `).run(row.id);
    if (!info.changes) return null;
    returnStock(row.id, orderItems(row));
    return db.prepare('SELECT yookassa_id FROM orders WHERE id = ?').get(row.id);
  });
  if (!off) return false;
  if (off.yookassa_id) {
    cancelPayment(off.yookassa_id).catch(() => {});
  }
  return true;
}

/* Заказ с платежом ЮKassa по таймеру отменяет только минутный обход
   (expireUnpaidOrdersChecked): он сперва спрашивает ЮKassa, не оплачен ли
   заказ. Остальные места, где чистится просрочка, такие заказы не трогают —
   иначе оплаченный заказ, о котором не дошло уведомление, отменился бы
   раньше, чем его успели проверить. */
function expireUnpaidOrders() {
  const rows = db.prepare(`
    SELECT * FROM orders
    WHERE status = 'Ожидает оплаты' AND pay_status != 'paid' AND pay_status != 'manual'
  `).all();
  let n = 0;
  for (const row of rows) {
    if (row.yookassa_id && configured()) continue;
    try {
      if (expireUnpaidOrder(row)) n += 1;
    } catch (e) {
      /* База занята дольше, чем мы ждём. Чистку зовёт каждое чтение заказов —
         список из-за неё не должен падать: заказ остался как был, снимем в
         следующий раз. И дальше не идём: каждый заказ — ещё 5 секунд, пока
         сервер никому не отвечает. */
      console.warn('expire unpaid:', row.num, e.message);
      break;
    }
  }
  return n;
}

/* Минутный обход неоплаченных — с вопросом к ЮKassa.

   Узнавать об оплате только из уведомлений ЮKassa ненадёжно: адрес
   уведомлений задан в её кабинете и может указывать на старый домен,
   сервер перезапускается при каждом выкате, а покупатель после оплаты
   часто закрывает вкладку и на сайт не возвращается. Тогда оплаченный
   заказ через 10 минут уходил в «Отменён», а деньги оставались списанными.

   Поэтому перед отменой по таймеру спрашиваем ЮKassa сами: оплачен —
   заказ идёт в работу. ЮKassa не ответила — ждём следующей минуты, но не
   дольше PAY_ASK_GRACE_MS, чтобы её сбой не держал остаток на складе вечно.
   И ещё PAY_LATE_HOURS досматриваем отменённые по таймеру: оплату, которую
   покупатель довёл до конца уже после десяти минут, markPaid поднимет
   обратно в работу. */
const PAY_ASK_GRACE_MS = 15 * 60 * 1000;
const PAY_LATE_HOURS = 3;
const PAY_LATE_EVERY_MS = 5 * 60 * 1000;
let payLateLast = 0;

/* Вопрос к ЮKassa: { state: 'ok' | 'not_found' | 'unavailable', payment }. */
async function askPayment(paymentId) {
  try { return await lookupPayment(paymentId); } catch (_) { return { state: 'unavailable', payment: null }; }
}

/* Платёж прошёл и не возвращён. После возврата ЮKassa оставляет статус
   succeeded и лишь добавляет refunded_amount — такой платёж не должен
   поднимать заказ в работу. */
function paymentRefunded(p) {
  return !!(p && p.refunded_amount && parseFloat(p.refunded_amount.value) > 0);
}
function paymentSettled(p, order) {
  return !!p && p.status === 'succeeded' && !paymentRefunded(p) && amountsMatch(p, order);
}

/* Просроченный заказ с платежом и ответ ЮKassa по нему: оплачен — в работу,
   ответила «не оплачен» — отмена с возвратом склада. 'paid' | 'expired' | ''. */
function settleOverdueRow(row, p) {
  if (paymentSettled(p, row)) { markPaid(row, p.id, p); return 'paid'; }
  const cur = db.prepare('SELECT * FROM orders WHERE id = ?').get(row.id);
  return expireUnpaidOrder(cur) ? 'expired' : '';
}

function overdue(row) {
  const created = orderCreatedMs(row);
  return !!created && Date.now() - created >= PAY_WAIT_MS;
}

/* Таймер на витрине дошёл до нуля, и страница спросила заказ — решаем сразу,
   не дожидаясь минутного обхода: покупатель должен увидеть вещи снова в
   каталоге, как и раньше. ЮKassa не ответила — пусть решит обход. */
async function settleOverdueOrder(num) {
  const row = db.prepare('SELECT * FROM orders WHERE num = ?').get(String(num || ''));
  if (!row || !awaitingPayRow(row) || !row.yookassa_id || !configured() || !overdue(row)) return;
  const a = await askPayment(row.yookassa_id);
  if (a.state !== 'unavailable') settleOverdueRow(row, a.payment);
}

async function expireUnpaidOrdersChecked() {
  if (!configured()) return { expired: expireUnpaidOrders(), paid: 0 };
  let expired = 0;
  let paid = 0;
  /* ЮКасса не ответила — до конца обхода её больше не дёргаем: при зависшем
     API каждый вопрос ждал бы тайм-аута, и обход растягивался бы на часы. */
  let down = false;
  const rows = db.prepare(`
    SELECT * FROM orders
    WHERE status = 'Ожидает оплаты' AND pay_status != 'paid' AND pay_status != 'manual'
  `).all();
  for (const row of rows) {
    if (!overdue(row)) continue;
    if (row.yookassa_id) {
      const a = down ? { state: 'unavailable', payment: null } : await askPayment(row.yookassa_id);
      if (a.state === 'unavailable') {
        down = true;
        const age = Date.now() - orderCreatedMs(row);
        if (age < PAY_WAIT_MS + PAY_ASK_GRACE_MS) continue;
      } else {
        /* not_found — платежа нет, значит и не оплачен: обычная отмена */
        const r = settleOverdueRow(row, a.payment);
        if (r === 'paid') paid += 1;
        if (r === 'expired') expired += 1;
        continue;
      }
    }
    if (expireUnpaidOrder(row)) expired += 1;
  }

  /* Поздние оплаты. Окно — от создания заказа (отменяется он на 10–25-й
     минуте), а не от updated_at: правка заметки в отменённом заказе не
     должна продлевать досмотр. */
  if (!down && Date.now() - payLateLast >= PAY_LATE_EVERY_MS) {
    payLateLast = Date.now();
    const late = db.prepare(`
      SELECT * FROM orders
      WHERE pay_status = 'expired' AND status = 'Отменён' AND yookassa_id != ''
        AND created_at >= datetime('now', ?)
    `).all(`-${PAY_LATE_HOURS * 60 + 25} minutes`);
    for (const row of late) {
      const a = await askPayment(row.yookassa_id);
      if (a.state === 'unavailable') break;
      if (paymentSettled(a.payment, row)) {
        markPaid(row, a.payment.id, a.payment);
        paid += 1;
      }
    }
  }
  if (paid) console.log(`[PAY] оплату нашли сами, без уведомления ЮKassa: ${paid}`);
  return { expired, paid };
}

function nextOrderNum() {
  const row = db.prepare(`SELECT num FROM orders ORDER BY id DESC LIMIT 1`).get();
  if (!row) return '10001';
  const n = parseInt(row.num, 10);
  return String((Number.isFinite(n) ? n : 10000) + 1);
}

function newAccessToken() {
  return crypto.randomBytes(32).toString('hex');
}

function tokensEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (!ba.length || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** Старые заказы: «Оформлен → Оплата». Новые: «Оплата → Оформлен». */
function normalizeCheckoutSteps(steps) {
  if (!Array.isArray(steps) || steps.length < 2) return steps || [];
  const a = steps[0];
  const b = steps[1];
  if (Array.isArray(a) && Array.isArray(b) && a[0] === 'Оформлен' && b[0] === 'Оплата') {
    return [['Оплата', b[1] || ''], ['Оформлен', a[1] || '']].concat(steps.slice(2));
  }
  return steps;
}

function stampStep(steps, name, date) {
  if (!Array.isArray(steps)) return;
  const row = steps.find((s) => Array.isArray(s) && s[0] === name);
  if (row) row[1] = date;
}

function formatOrderDate(createdAt) {
  const s = String(createdAt || '');
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  const m2 = /^(\d{2})\.(\d{2})\.(\d{4})/.exec(s);
  if (m2) return s.slice(0, 10);
  return s.slice(0, 16).replace('T', ' ') || '';
}

function rowToOrder(row) {
  if (!row) return null;
  let items = [], steps = [], pvz = null;
  try { items = JSON.parse(row.items_json || '[]'); } catch (_) {}
  try { steps = JSON.parse(row.steps_json || '[]'); } catch (_) {}
  try { pvz = row.pvz_json ? JSON.parse(row.pvz_json) : null; } catch (_) {}
  return {
    id: row.id,
    num: row.num,
    date: formatOrderDate(row.created_at),
    status: row.status,
    payStatus: row.pay_status,
    yookassaId: row.yookassa_id,
    confirmationUrl: row.confirmation_url,
    price: row.price,
    goods: row.goods,
    discount: row.discount,
    ship: row.ship,
    shipMode: row.ship_mode,
    promoCode: row.promo_code,
    payName: row.pay_name,
    customerName: row.customer_name,
    email: row.email,
    phone: row.phone,
    addr: row.addr,
    pvz,
    items,
    steps: normalizeCheckoutSteps(steps),
    now: row.step_now,
    tracking: row.tracking || '',
    note: row.note || '',
    guest: !!row.guest,
    userId: row.user_id,
    accessToken: row.access_token || '',
    createdAt: row.created_at,
    /* дата доставки (ISO) — от неё витрина считает срок возврата */
    deliveredAt: row.delivered_at || null,
    payUntil: awaitingPayRow(row) && orderCreatedMs(row) ? orderCreatedMs(row) + PAY_WAIT_MS : null,
    stockReserved: !!row.stock_reserved
  };
}

/** Ответ клиенту: без accessToken / внутренних полей. */
function toPublicOrder(order, { admin = false } = {}) {
  if (!order) return null;
  const o = Object.assign({}, order);
  delete o.accessToken;
  delete o.stockReserved;
  if (!admin) {
    delete o.note;
    delete o.yookassaId;
    /* Ссылку на оплату оставляем только для неоплаченных — чтобы можно было доплатить */
    if (o.payStatus !== 'pending') delete o.confirmationUrl;
  }
  return o;
}

/** Владелец / админ / токен из return URL после оплаты (не по одному email). */
function canAccessOrder(order, user, accessToken) {
  if (!order) return false;
  if (user && user.role === 'admin') return true;
  if (user && order.userId && +order.userId === +user.id) return true;
  if (accessToken && order.accessToken && tokensEqual(accessToken, order.accessToken)) return true;
  return false;
}

function getCms() {
  const row = db.prepare('SELECT data_json FROM cms WHERE id = 1').get();
  if (!row) return { promos: [], shipping: { pickup: 190, freeFrom: 15000 } };
  try { return JSON.parse(row.data_json); } catch (_) { return { promos: [], shipping: {} }; }
}

function saveCms(cms) {
  db.prepare(`UPDATE cms SET data_json = ? WHERE id = 1`).run(JSON.stringify(cms));
}

function isFreeShipPromo(promo) {
  const t = promo && promo.type;
  return t === 'freeship' || t === 'free_ship' || t === 'shipping';
}

function findActivePromo(code) {
  const c = String(code == null ? '' : code).trim().toUpperCase();
  if (!c) return null;
  return (getCms().promos || []).find(
    (p) => p && p.on && String(p.code || '').toUpperCase() === c
  ) || null;
}

/* Сколько раз код уже занят: оплаченные заказы (used растёт в markPaid)
   плюс заказы, которые ещё ждут оплаты. Раньше лимит проверялся при
   оформлении, а учитывался только при оплате, и код с лимитом 1 уходил в
   три заказа сразу. Бронь неоплаченного освобождается сама: заказ оплатят
   (тогда он уже в used) или отменят. */
function promoTaken(promo) {
  let pending = 0;
  try {
    const row = db.prepare(`
      SELECT COUNT(*) AS n FROM orders
      WHERE promo_code = ? COLLATE NOCASE AND status = 'Ожидает оплаты'
        AND pay_status != 'paid' AND pay_status != 'manual'
    `).get(String(promo.code || ''));
    pending = (row && row.n) || 0;
  } catch (_) {}
  return (+promo.used || 0) + pending;
}

function calcPromo(code, goodsSum) {
  const promo = findActivePromo(code);
  if (!promo) return { discount: 0, promo: null, error: code ? 'Промокод не найден' : null };
  if (promo.minSum && goodsSum < promo.minSum) {
    return { discount: 0, promo: null, error: `Минимальная сумма ${promo.minSum} ₽` };
  }
  if (promo.limit && promoTaken(promo) >= promo.limit) {
    return { discount: 0, promo: null, error: 'Промокод исчерпан' };
  }
  let discount = 0;
  if (isFreeShipPromo(promo)) discount = 0;
  else if (promo.type === 'percent') discount = Math.round((goodsSum * (+promo.value || 0)) / 100);
  else discount = Math.min(goodsSum, Math.round(+promo.value || 0));
  return { discount, promo, error: null };
}

/* ==========================================================
   ПРОМОКОД ДЛЯ ВИТРИНЫ

   Раньше витрина получала все коды в /api/cms (с лимитом, счётчиком и
   заметкой владельца) и сверяла их сама — любой видел коды «для своих».
   Теперь коды знает только сервер: витрина спрашивает про введённый код
   (POST /api/promo/check) и получает лишь его правило.

   Неверные коды с одного адреса считаем: после PROMO_MISS_MAX за 10 минут
   коды с него не проверяем вовсе — ни здесь, ни в расчёте доставки (он
   тоже показывает скидку по коду). Иначе короткие коды подбирали бы
   перебором.

   who — адрес посетителя, а без него (прокси не передал адрес) — аккаунт
   «u:<id>» или PROMO_WHO_SHARED: общий счёт всех гостей без адреса (index.js,
   promoWho). У общего счёта предел в 10 раз выше: двадцать опечаток одного
   человека не должны закрывать промокоды всем покупателям, а 200 разных
   неверных кодов за 10 минут живые покупатели не набирают — это перебор.
   Скрипт, нарочно набравший 200 неверных кодов, закроет проверку кодов
   всем гостям без адреса на 10 минут — это принятый остаток: вошедшие
   покупатели считаются по аккаунту, а оформление заказа (только после
   входа) promoBlocked не смотрит.
   ========================================================== */
const PROMO_MISS_MAX = 20;
const PROMO_MISS_MAX_SHARED = 200;
const PROMO_WHO_SHARED = '*';
const PROMO_MISS_MS = 10 * 60 * 1000;
const promoMisses = new Map();

function promoMissMax(k) {
  return k === PROMO_WHO_SHARED ? PROMO_MISS_MAX_SHARED : PROMO_MISS_MAX;
}

function promoBlocked(who) {
  const r = who ? promoMisses.get(String(who)) : null;
  return !!(r && Date.now() < r.resetAt && r.n >= promoMissMax(String(who)));
}

function promoMiss(who, code) {
  if (!who) return;
  const now = Date.now();
  const k = String(who);
  let r = promoMisses.get(k);
  if (!r || now >= r.resetAt) {
    if (promoMisses.size > 5000) {
      for (const [key, v] of promoMisses) if (now >= v.resetAt) promoMisses.delete(key);
    }
    r = { n: 0, codes: new Set(), resetAt: now + PROMO_MISS_MS };
    promoMisses.set(k, r);
  }
  /* Один и тот же неверный код — одна попытка: опечатка, оставленная в
     поле, уходит в каждый пересчёт доставки, и человек не должен из-за
     неё упереться в предел. Перебор — это разные коды. */
  const c = String(code == null ? '' : code).trim().toUpperCase();
  if (r.codes.has(c)) return;
  if (r.codes.size < promoMissMax(k) * 5) r.codes.add(c);
  r.n += 1;
}

/** Правило кода — то, что витрине нужно для пересчёта скидки при правке корзины. */
function promoRule(promo) {
  return {
    code: String(promo.code || ''),
    type: isFreeShipPromo(promo) ? 'freeship' : promo.type === 'percent' ? 'percent' : 'fixed',
    value: +promo.value || 0,
    minSum: +promo.minSum || 0
  };
}

/** POST /api/promo/check: { ok, rule, discount, kind, value, minSum, label, error }. */
function checkPromo(code, subtotal, who) {
  const c = String(code == null ? '' : code).trim().slice(0, 40);
  if (!c) return { ok: false, error: 'Введите промокод' };
  if (promoBlocked(who)) {
    return { ok: false, status: 429, error: 'Слишком много попыток — подождите 10 минут' };
  }
  const goods = Math.max(0, Math.round(+subtotal || 0));
  const promo = findActivePromo(c);
  if (!promo) {
    promoMiss(who, c);
    return { ok: false, error: 'Промокод не найден' };
  }
  if (promo.limit && promoTaken(promo) >= promo.limit) return { ok: false, error: 'Промокод исчерпан' };
  const rule = promoRule(promo);
  /* правило отдаём и тут: доберёт корзину до суммы — скидка включится сама */
  if (rule.minSum && goods < rule.minSum) {
    return { ok: false, rule, minSum: rule.minSum, error: `Минимальная сумма ${rub(rule.minSum)}` };
  }
  const { discount } = calcPromo(promo.code, goods);
  return {
    ok: true,
    rule,
    discount,
    kind: rule.type,
    value: rule.value,
    minSum: rule.minSum,
    label: rule.type === 'freeship' ? 'Доставка бесплатно' : 'Скидка −' + rub(discount)
  };
}

/* ==========================================================
   СКОЛЬКО СТОИТ ДОСТАВКА

   Считается только здесь и только на сервере: эта же цифра уходит
   в ЮKassa, поэтому клиент её не присылает, а спрашивает.

   Два способа — до пункта выдачи и курьером до двери — и таблица зон
   в админке, где у каждой зоны свой список городов и своя цена. Первая
   подошедшая зона побеждает: порядок в списке и есть приоритет.
   ========================================================== */

const normRu = (x) => String(x || '').toLowerCase().replace(/ё/g, 'е').trim();

/* Ищем название города как отдельное слово, а не как кусок строки:
   иначе «Орёл» найдётся внутри «Орёл-Изумруд», а «Пермь» — внутри
   «Пермский», и человек уедет по чужому тарифу. */
function mentions(hay, needle) {
  const n = normRu(needle);
  if (n.length < 2) return false;
  const h = normRu(hay);
  let i = h.indexOf(n);
  while (i !== -1) {
    const before = i === 0 ? '' : h[i - 1];
    const after = h[i + n.length] || '';
    const wordChar = (c) => /[a-zа-я0-9]/.test(c);
    if (!wordChar(before) && !wordChar(after)) return true;
    i = h.indexOf(n, i + 1);
  }
  return false;
}

function findZone(place) {
  const zones = (getCms().shipping || {}).zones || [];
  if (!Array.isArray(zones) || !zones.length) return null;
  const hay = [place && place.city, place && place.region, place && place.addr]
    .filter(Boolean).join(' | ');
  if (!hay.trim()) return null;
  return zones.find((z) => {
    const list = Array.isArray(z.match) ? z.match
      : String(z.match || '').split(',').map((v) => v.trim()).filter(Boolean);
    return list.some((m) => mentions(hay, m));
  }) || null;
}

const COURIER = 'courier';

/** Единственный расчёт доставки в проекте. place = {city, region, addr}.
    live — ответ калькулятора СДЭК (server/ship-live.js), если он есть. */
function shipQuote({ mode, place, goodsAfterDiscount, promo, live, liveOn } = {}) {
  const s = getCms().shipping || {};
  const courier = String(mode) === COURIER;
  const zone = findZone(place);

  /* Цена зоны — решение владельца («по Екатеринбургу 0 ₽»), она сильнее
     тарифа СДЭК. Тариф СДЭК сильнее базовой цены: та одна на всю страну. */
  const zoneRaw = zone ? (courier ? zone.courier : zone.pickup) : null;
  const zoneCost = zoneRaw != null && zoneRaw !== '' ? +zoneRaw : NaN;
  const byZone = Number.isFinite(zoneCost) && zoneCost >= 0;
  const byCdek = !byZone && !!(live && live.cost > 0);
  const baseRaw = +(courier ? s.courier : s.pickup);
  const base = byZone ? zoneCost
    : byCdek ? live.cost
    : Number.isFinite(baseRaw) && baseRaw >= 0 ? baseRaw : (courier ? 490 : 190);
  const days = (byCdek && live.days) || (zone && zone.days) ||
    (courier ? s.courierDays : s.pickupDays) || '';

  /* У курьера свой порог бесплатной доставки. Ноль означает «бесплатным
     не бывает»: возить до двери дороже, и общий порог тут не годится. */
  const freeFrom = courier ? (+s.freeFromCourier || 0) : (+s.freeFrom || 0);

  let cost = Math.max(0, Math.round(base));
  let free = '';
  if (isFreeShipPromo(promo)) { cost = 0; free = 'promo'; }
  else if (freeFrom > 0 && +goodsAfterDiscount >= freeFrom) { cost = 0; free = 'sum'; }

  return {
    cost,
    mode: courier ? COURIER : 'pickup',
    zone: zone ? String(zone.name || '') : '',
    days: String(days),
    freeFrom,
    free,
    by: byZone ? 'zone' : byCdek ? 'cdek' : 'base',
    liveOn: !!liveOn
  };
}

/* Тариф СДЭК спрашиваем, только когда он что-то решает: при бесплатной
   доставке и при цене зоны его ответ всё равно не пригодится. СДЭК не
   ответил — остаётся базовая цена, заказ из-за этого не срывается. */
async function shipQuoteLive({ mode, place, cityCode, qty, goodsAfterDiscount, promo } = {}) {
  const s = getCms().shipping || {};
  const liveOn = shipLive.enabled(s);
  const plain = shipQuote({ mode, place, goodsAfterDiscount, promo, liveOn });
  if (!liveOn || plain.free || plain.by === 'zone') return plain;
  if (!cityCode) {
    /* Города нет или СДЭК такого не знает — нет и цены: базовые 190 ₽
       выглядели бы настоящими, а до Владивостока доставка втрое дороже.
       cityMiss — что-то вписали, но город не нашёлся. */
    plain.noCity = true;
    plain.cityMiss = !!String((place && (place.city || place.addr)) || '').trim();
    return plain;
  }
  const live = await shipLive.liveQuote({ mode, cityCode, qty, shipping: s });
  return live ? shipQuote({ mode, place, goodsAfterDiscount, promo, live, liveOn }) : plain;
}

/* Push доходит и до закрытого приложения, и не требует Телеграма. Каналы
   не заменяют друг друга: Телеграм есть у тех, кто подключил бота, push —
   у тех, кто разрешил уведомления. Шлём в оба, лишнего дубля не будет:
   в приложении показывается push, в Телеграме — сообщение бота. */
function pushSafe(fn) {
  try {
    const push = require('./push');
    if (!push.configured()) return;
    Promise.resolve(fn(push)).catch(() => {});
  } catch (_) {}
}

/* Заголовок несёт суть, номер уходит в строку под ним: в шторке телефона
   видно прежде всего заголовок, и «Заказ №10003» там не говорит ничего. */
const PUSH_TITLES = {
  'В обработке': 'Заказ принят',
  'Едет': 'Заказ в пути',
  'Доставка': 'Заказ в пути',
  'Доставлен': 'Заказ у вас',
  'Отменён': 'Заказ отменён',
  'Возврат': 'Оформлен возврат',
  'Ожидает оплаты': 'Ждём оплату'
};

/** «2 390 ₽» с неразрывным пробелом — как на сайте и в Telegram. */
const rub = (n) => `${Math.round(+n || 0).toLocaleString('ru-RU')} ₽`;

/** Страница СДЭК с треком — та же, что у кнопки в Telegram. */
function cdekTrackUrl(track) {
  const t = String(track || '').trim();
  return t ? 'https://www.cdek.ru/ru/tracking?order_id=' + encodeURIComponent(t) : '';
}

/* Что статус значит для человека — одной короткой фразой после номера:
   в шторке видно строки две, и они должны отвечать на «что с заказом». */
function pushStatusLine(order, st) {
  const paid = String(order.payStatus || order.pay_status || '') === 'paid';
  const courier = String(order.shipMode || order.ship_mode || '') === 'courier';
  if (st === 'В обработке') return 'собираем посылку';
  if (st === 'Едет' || st === 'Доставка') return courier ? 'курьер везёт к вам' : 'едет в пункт выдачи';
  if (st === 'Доставлен') return 'спасибо, что выбрали Luxe Canvas';
  /* Срок — как в условиях возврата на сайте (до 10 дней по закону): возврат
     делают руками в кабинете ЮKassa, и обещание «в течение дня» было
     неправдой. */
  if (st === 'Отменён') return paid ? 'деньги вернём в течение 10 дней' : '';
  if (st === 'Возврат') return 'деньги вернём тем же способом, каким вы платили';
  return '';
}

/** Короткий состав заказа: «Косметичка-чехол и ещё 2». */
function orderItemsLine(order) {
  let items = [];
  try {
    items = Array.isArray(order.items)
      ? order.items
      : JSON.parse((order.items_json) || '[]');
  } catch (_) {}
  if (!items.length) return '';
  const first = String(items[0].name || '').trim();
  if (!first) return '';
  const more = items.length - 1;
  return more > 0 ? first + ' и ещё ' + more : first;
}

/** Фото первой позиции — Android показывает его крупно под текстом. */
function orderImage(order) {
  let items = [];
  try {
    items = Array.isArray(order.items)
      ? order.items
      : JSON.parse((order.items_json) || '[]');
  } catch (_) {}
  const img = items.length ? String(items[0].img || '') : '';
  /* Только свои адреса: data:URL в уведомление не пролезет, чужой хост
     показывать незачем. */
  return img.startsWith('/media/') ? img : '';
}

/** Владельцам — о новом заказе. */
function pushOrderToAdmins(order) {
  if (!order) return;
  const who = order.customerName || order.name || 'Покупатель';
  const what = orderItemsLine(order);
  pushSafe((push) => push.sendToAdmins({
    title: 'Новый заказ · ' + rub(order.price),
    body: ['№' + order.num, who, what].filter(Boolean).join(' · '),
    image: orderImage(order),
    tag: 'lc-new-' + order.num,
    url: '/#admin',
    actions: [{ action: 'open', title: 'Открыть заказ' }]
  }));
}

/** Покупателю — о смене статуса его заказа. */
function pushOrderToBuyer(order, status) {
  if (!order || order.userId == null) return;
  const st = String(status || order.status || '');
  const what = orderItemsLine(order);
  /* «Отследить» — сразу на страницу СДЭК с этим треком, первой кнопкой */
  const track = cdekTrackUrl(order.tracking);
  const actions = [{ action: 'open', title: 'Открыть заказ' }];
  if (track && (st === 'Едет' || st === 'Доставка')) actions.unshift({ action: 'track', title: 'Отследить', url: track });
  pushSafe((push) => push.sendToUser(order.userId, {
    title: PUSH_TITLES[st] || ('Заказ · ' + st),
    body: ['№' + order.num, what, pushStatusLine(order, st)].filter(Boolean).join(' · '),
    image: orderImage(order),
    tag: 'lc-order-' + order.num,
    /* «Открыть заказ» — сразу на его отслеживание */
    url: '/#track/' + encodeURIComponent(order.num),
    actions
  }));
}

async function pushNewOrder(order) {
  try {
    const { notifyOwnerNewOrder, notifyCustomerNewOrder } = require('./telegram-bot');
    /* Вместе, а не друг за другом: обе карточки сразу встают в очередь на
       диске (tg-order-queue.js), и связь с админами не держит покупателя. */
    await Promise.all([notifyOwnerNewOrder(order), notifyCustomerNewOrder(order)]);
  } catch (_) {}
  pushOrderToAdmins(order);
}

/* Деньги пришли, а заказ под них не нашёлся — молчать тут нельзя.
   Раньше такой случай оставался строкой в логе, которую никто не читает,
   и владелец узнавал о нём только от покупателя. */
const _anomalySeen = new Set();

async function pushPaymentAnomaly(what, payment, order) {
  try {
    /* ЮKassa повторяет уведомление, пока не получит 200, — сутками. Без этой
       памяти владелец получил бы одну и ту же тревогу десятки раз. Список
       живёт в памяти процесса: после перезапуска напомнить один раз не
       страшно, а вот сыпать повторами страшно. */
    const key = (payment && payment.id) || '';
    if (key) {
      if (_anomalySeen.has(key)) return;
      _anomalySeen.add(key);
    }
    /* Push — тем админам, кто не в Telegram: сюда попадают и двойные оплаты,
       и оплата отменённого заказа, деньги по которым надо вернуть. */
    pushSafe((push) => push.sendToAdmins({
      title: 'Оплата не сошлась — проверьте',
      body: [order ? '№' + order.num : '', String(what || '')].filter(Boolean).join(' · ').slice(0, 180),
      tag: 'lc-pay-' + (key || Date.now()),
      url: '/#admin'
    }));
    const paid = payment && payment.amount ? `${payment.amount.value} ${payment.amount.currency}` : '?';
    /* Бот шлёт с HTML-разметкой: всё пришедшее извне экранируем, иначе
       «<» в тексте платежа молча уронил бы саму тревогу. */
    const h = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const text = [
      '⚠️ <b>Оплата пришла, но заказ не сошёлся</b>',
      `<blockquote>${h(what)}</blockquote>`,
      `Платёж: <code>${h((payment && payment.id) || '?')}</code>`,
      `Сумма: <b>${h(paid)}</b>`,
      order ? `Заказ в базе: <code>№${h(order.num)}</code> на ${h(rub(order.price))}` : 'Заказ в базе не найден',
      '',
      'Проверьте платёж в кабинете ЮKassa и заказ в админке.'
    ].join('\n');
    await require('./telegram-bot').tellOwners('alert', `платёж ${key || Date.now()}`, text);
  } catch (_) {}
}

/** Привязать гостевые заказы с тем же email к аккаунту. */
/* Гостевые заказы привязываем только по ДОКАЗАННОЙ почте: адрес из Google
   (подтверждён Google) или из сброса пароля (код пришёл на эту почту).
   Почту при регистрации и в профиле никто не проверяет — вписав чужой
   адрес, можно было бы забрать чужие заказы с адресом и телефоном.
   Без второго аргумента — ничего не делаем. */
function claimOrdersForUser(user, provenEmail) {
  if (!user || !user.id || !provenEmail) return 0;
  const em = String(provenEmail).trim().toLowerCase();
  if (!em.includes('@') || /@(phone|google|device)\.luxecanvas$/i.test(em)) {
    return 0;
  }
  const info = db.prepare(`
    UPDATE orders
    SET user_id = ?, guest = 0, updated_at = datetime('now')
    WHERE user_id IS NULL AND lower(email) = lower(?)
  `).run(user.id, em);
  return info.changes || 0;
}

/* Пункт выдачи, которого нет в справочнике (адрес вписан руками или пункт
   новее справочника): город для тарифа ищем в самом адресе, а не берём
   присланный отдельным полем — к владивостокскому адресу приписали бы
   «Екатеринбург» и уехали по дешёвому тарифу. */
function cityFromAddr(addr) {
  const code = shipLive.cityCodeFromText(addr);
  if (!code) return { code: 0, city: '', region: '' };
  let c = null;
  try { c = require('./cdek-open').cities().find((x) => x.code === code) || null; } catch (_) {}
  return { code, city: (c && c.city) || '', region: (c && c.region) || '' };
}

/* Тот же расчёт, что при оформлении, но ничего не сохраняет: витрина
   спрашивает цену на шаге доставки, чтобы показанная сумма совпала
   с той, что уйдёт в оплату. Товары пересчитываем по своей базе —
   присланной сумме верить нельзя. who — адрес спрашивающего: по нему
   считаются неверные промокоды (см. promoBlocked). */
async function quoteForCart({ items, promoCode, delivery, pvz, hint, who } = {}) {
  /* Больше 50 разных позиций в одной корзине не бывает — а без предела
     открытый маршрут перебирал бы присланный массив любой длины. */
  const list = Array.isArray(items) ? items.slice(0, 50) : [];
  let goods = 0;
  let qty = 0;
  /* Для суммы нужна только цена. getProduct разобрал бы весь товар вместе
     с галереей (фото лежат в базе, мегабайты на товар), и корзина из 50
     строк занимала бы сервер на десятки миллисекунд, а маршрут открыт, и
     его лимит без адреса посетителя считается на аккаунт и общим счётом
     гостей, а не один на весь магазин. */
  const priceOf = db.prepare('SELECT price FROM products WHERE id = ?');
  for (const i of list) {
    const p = priceOf.get(i && i.id);
    if (!p) continue;
    const n = Math.max(1, Math.round(+(i && i.qty) || 1));
    goods += p.price * n;
    qty += Math.min(99, n);
  }
  /* с адреса, где перебирали коды, код не проверяем вовсе — ответ иначе
     выдал бы, какой код настоящий */
  const askedCode = promoBlocked(who) ? '' : String(promoCode == null ? '' : promoCode).slice(0, 40);
  const { discount, promo, error: promoErr } = calcPromo(askedCode, goods);
  if (promoErr === 'Промокод не найден') promoMiss(who, askedCode);
  const after = Math.max(0, goods - discount);

  const mode = String((delivery && delivery.mode) || 'pickup') === COURIER ? COURIER : 'pickup';

  /* Пункт — по справочнику, как при оформлении. Кода в справочнике нет —
     город ищем в самом адресе (cityFromAddr), присланному городу не верим. */
  let pvzPlace = null;
  let pvzCity = 0;
  if (pvz) {
    pvzPlace = {
      city: '',
      region: '',
      addr: String(pvz.addr || '').trim().slice(0, 300)
    };
    let known = false;
    const code = String(pvz.code || '').trim();
    if (code && code !== 'manual') {
      try {
        const dir = require('./cdek-open');
        const found = dir.deliveryPoints({ q: code, limit: 40 }).find((p) => p.code === code);
        if (found) {
          known = true;
          pvzPlace = { city: found.city, region: found.region, addr: found.addr };
          pvzCity = found.cityCode;
        }
      } catch (_) {}
    }
    if (!known) {
      const t = cityFromAddr(pvzPlace.addr);
      if (t.code || pvz.manual === true || !code || code === 'manual') {
        pvzPlace.city = t.city;
        pvzPlace.region = t.region;
        pvzCity = t.code;
      } else {
        /* пункт живого API СДЭК, которого ещё нет в справочнике, а города
           в его адресе нет — город тот, что витрина взяла из ответа API */
        pvzPlace.city = String(pvz.city || '').trim().slice(0, 100);
        pvzPlace.region = String(pvz.region || '').trim().slice(0, 100);
        pvzCity = shipLive.cityCodeByName(pvzPlace.city, pvzPlace.region);
      }
    }
  }
  /* Те же пределы, что при оформлении (длиннее там — ошибка): цену по
     строке, которую заказ не примет, считать незачем, а длинная строка
     дорого обходится поиску города. */
  const courierPlace = {
    city: String((delivery && delivery.city) || (hint && hint.courierCity) || '').trim().slice(0, 100),
    region: '',
    addr: String((delivery && delivery.street) || (hint && hint.courierStreet) || '').trim().slice(0, 200)
  };
  /* Тёзок («Бор» у Нижнего Новгорода и под Новосибирском) различают
     область из выбранной подсказки и точка с карты — и на вкладке курьера,
     и в цене курьера, которую показывают, пока открыта вкладка пунктов
     (тогда они приходят в hint). При оформлении — те же, цена совпадёт.
     В place область не кладём: по place ищется зона тарифа, а при
     оформлении её там нет. */
  const courierFrom = delivery && delivery.city
    ? { region: delivery.region, lat: delivery.lat, lng: delivery.lng }
    : { region: hint && hint.courierRegion, lat: hint && hint.courierLat, lng: hint && hint.courierLng };
  const courierCity = shipLive.cityCodeByName(courierPlace.city,
    String(courierFrom.region || '').trim().slice(0, 100),
    { lat: courierFrom.lat, lng: courierFrom.lng });

  /* Город, который человек смотрит на карте, пока пункт не выбран, — чтобы
     цена появилась сразу после выбора города. Только для показа: при
     оформлении цену считает createCheckout по самому пункту. */
  let hintCity = 0;
  let hintName = '';
  const hc = +(hint && hint.cityCode) || 0;
  if (hc) {
    try {
      const c = require('./cdek-open').cities().find((x) => x.code === hc);
      if (c) { hintCity = c.code; hintName = c.city; }
    } catch (_) {}
  }

  const base = { goodsAfterDiscount: after, promo, qty };
  const pickupArgs = pvzPlace
    ? { mode: 'pickup', place: pvzPlace, cityCode: pvzCity }
    : { mode: 'pickup', place: { city: hintName || courierPlace.city, region: '', addr: '' }, cityCode: hintCity || courierCity };
  /* Курьер без вписанного города — в том же городе, что и пункт: вкладка
     показывает, сколько стоит привезти туда же, только до двери. */
  const courierArgs = courierCity || courierPlace.city || !shipLive.enabled(getCms().shipping || {})
    ? { mode: COURIER, place: courierPlace, cityCode: courierCity }
    : { mode: COURIER, place: { city: (pvzPlace && pvzPlace.city) || hintName, region: '', addr: '' }, cityCode: pvzCity || hintCity };

  const [pick, door] = await Promise.all([
    shipQuoteLive(Object.assign({}, base, pickupArgs)),
    shipQuoteLive(Object.assign({}, base, courierArgs))
  ]);
  const q = mode === COURIER ? door : pick;
  const alt = mode === COURIER ? pick : door;
  return Object.assign({}, q, { goods, discount, total: after + q.cost, alt });
}

/**
 * Мерки для пошива «по меркам»: рост, обхват груди и длина рукава — целые
 * сантиметры в разумных пределах, пожелание — до 200 знаков одной строкой.
 * Без любой из трёх мерок не шьют, поэтому заказ без них не принимаем.
 */
const MEASURE = [
  ['height', 'рост', 120, 220],
  ['chest', 'обхват груди', 60, 170],
  ['sleeve', 'длину рукава', 40, 100]
];
function cleanMeasure(m) {
  const src = m && typeof m === 'object' ? m : {};
  const out = {};
  for (const [k, label, min, max] of MEASURE) {
    const v = Math.round(+String(src[k] == null ? '' : src[k]).replace(',', '.').trim());
    if (!Number.isFinite(v) || v < min || v > max) {
      throw Object.assign(new Error(`Укажите ${label} в сантиметрах — от ${min} до ${max}`), { status: 400 });
    }
    out[k] = v;
  }
  const note = String(src.note == null ? '' : src.note)
    .replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (note) out.note = note;
  return out;
}

/* Предел брони на покупателя: не больше maxPerSize() штук одного размера в
   заказе и не больше maxUnpaidUnits() штук во всех его неоплаченных заказах
   вместе с этим. «Под заказ» не считаем — такие вещи склад не держат.
   Сработал предел — владельцу тревога: живому покупателю столько сразу не
   нужно, похоже на скрипт, который держит склад «проданным». */
function limitAlert(user, what) {
  ownerAlert('limit:' + user.id, {
    title: 'Покупатель упёрся в предел брони',
    lines: [
      `Аккаунт: <code>#${escTg(user.id)}</code> ${escTg(user.email || '')}`,
      escTg(what),
      '',
      'Заказ не принят, склад не занят. Если таких попыток много — присмотритесь к аккаунту.'
    ],
    push: `Аккаунт #${user.id}: ${what}`,
    noisy: true
  });
}

/* Слишком частые «Оформить» / «Оплатить» (предел в index.js): каждый такой
   запрос бронирует склад или создаёт платёж — живой человек столько не
   нажимает. */
function rateLimitAlert(what, user, ip) {
  const who = user && user.id ? `аккаунт #${user.id}` : 'без входа';
  ownerAlert('rate:' + what + ':' + (user && user.id ? 'u' + user.id : 'ip' + ip), {
    title: 'Слишком частые попытки: ' + what,
    lines: [
      `${escTg(who)}${user && user.email ? ' ' + escTg(user.email) : ''} · IP <code>${escTg(ip)}</code>`,
      'Запросы сверх предела отклонены. Если повторяется — похоже на скрипт.'
    ],
    push: `${who}, IP ${ip}`,
    noisy: true
  });
}

function checkUnitLimits(user, items) {
  if (!user || user.role === 'admin') return;
  const per = new Map();
  let want = 0;
  for (const it of items) {
    if (!it || it.mto) continue;
    const q = +it.qty || 0;
    const k = it.id + '|' + it.size;
    const v = per.get(k) || { qty: 0, name: it.name, size: it.size };
    v.qty += q;
    per.set(k, v);
    want += q;
  }
  const lim = maxPerSize();
  for (const v of per.values()) {
    if (v.qty <= lim) continue;
    const sz = v.size && v.size !== 'ONESIZE' ? ', размер ' + v.size : '';
    limitAlert(user, `${v.qty} шт одного размера в заказе: «${v.name}»${sz}`);
    throw Object.assign(new Error(`Не больше ${lim} шт одного размера в заказе: «${v.name}»${sz}`), { status: 400 });
  }
  if (!want) return;
  let held = 0;
  const rows = db.prepare(`
    SELECT items_json FROM orders
    WHERE user_id = ? AND status = 'Ожидает оплаты' AND pay_status != 'paid' AND pay_status != 'manual'
  `).all(user.id);
  for (const r of rows) {
    let list = [];
    try { list = JSON.parse(r.items_json || '[]'); } catch (_) {}
    for (const it of Array.isArray(list) ? list : []) if (it && !it.mto) held += +it.qty || 0;
  }
  const cap = maxUnpaidUnits();
  if (held + want <= cap) return;
  limitAlert(user, `в неоплаченных заказах ${held} шт, в новом ещё ${want} (предел ${cap})`);
  throw Object.assign(new Error(held
    ? `В неоплаченных заказах уже ${held} шт — оплатите их или подождите 10 минут, пока они отменятся`
    : `В одном заказе — не больше ${cap} шт`), { status: held ? 429 : 400 });
}

/* Длина полей заказа: имя и адрес по три миллиона знаков раньше честно
   ложились в базу и в каждый её бэкап, а уведомление владельцу о таком
   заказе не уходило вовсе (у Telegram предел 4096 знаков). */
function fieldTooLong(value, max, msg) {
  if (String(value || '').length > max) throw Object.assign(new Error(msg), { status: 400 });
}

async function createCheckout({ items, guest, pvz, delivery, promoCode, user, publicUrl, payMethod }) {
  if (!user || !user.id) {
    throw Object.assign(new Error('Войдите в аккаунт, чтобы оформить заказ'), { status: 401 });
  }
  if (!Array.isArray(items) || !items.length) {
    throw Object.assign(new Error('Корзина пуста'), { status: 400 });
  }
  if (items.length > 50) {
    throw Object.assign(new Error('Слишком много позиций в одном заказе'), { status: 400 });
  }

  /* Товар списывается со склада в момент оформления и возвращается, только
     если за 10 минут не оплатили. Без предела один бесплатный аккаунт
     оформлял бы заказ за заказом и держал весь склад «проданным» — живые
     покупатели видели бы «нет в наличии». Три неоплаченных за раз хватает
     любому честному покупателю. Админ тестирует без ограничений. */
  const checkPending = () => {
    if (user && user.role === 'admin') return;
    const pending = db.prepare(`
      SELECT COUNT(*) AS n FROM orders
      WHERE user_id = ? AND status = 'Ожидает оплаты' AND pay_status != 'paid' AND pay_status != 'manual'
    `).get(user.id);
    if (pending && pending.n >= 3) {
      throw Object.assign(new Error('У вас уже есть неоплаченные заказы — оплатите их или подождите 10 минут, пока они отменятся'), { status: 429 });
    }
  };
  checkPending();

  const normalized = items.map((i) => {
    /* Строка без id (или null) раньше давала английское «Provided value
       cannot be bound to SQLite parameter 1.» / «Cannot read properties
       of null» — прямо на экран покупателю. */
    const id = i && Number.isInteger(+i.id) && +i.id > 0 ? +i.id : 0;
    const p = id ? getProduct(id) : null;
    if (!p || (!p.on && !(user && user.role === 'admin'))) {
      throw Object.assign(new Error('Товар не найден'), { status: 400 });
    }
    /* Размер — только из тех, что есть у товара. Раньше в заказ писалась
       любая присланная строка: и мусорный размер, которого не сошьют, и
       разметка со скриптом, которая потом показывалась владельцу в
       админке. Без размеров (аксессуары) — ONESIZE. */
    const sizes = Array.isArray(p.sizes) ? p.sizes.map(String) : [];
    const want = String(i.size || '').trim();
    /* «По меркам» — отдельный размер, если товар так шьют (админка, «Свой
       размер по меркам»): со склада его нет, шьют после оплаты. */
    const made = p.made || {};
    const own = made.custom === true && want === CUSTOM_SIZE;
    const size = sizes.length || own ? want : 'ONESIZE';
    if (sizes.length && !sizes.includes(size) && !own) {
      throw Object.assign(new Error('Такого размера у товара нет: ' + (p.name || '')), { status: 400 });
    }
    /* Количество — разумное: сотня тысяч штук в одной строке заказа
       бронировала бы весь склад одним запросом. */
    const qty = Math.max(1, Math.min(99, Math.round(+i.qty || 1)));
    const item = {
      id: p.id,
      name: p.name,
      /* снимок фото — один раз в order_photos, в заказе ссылка (media.js) */
      img: require('./media').storeOrderPhoto(p.img),
      size,
      qty,
      price: p.price
    };
    /* Под заказ — отметка и срок в самой строке заказа: по ней склад не
       списывается и не возвращается, а владелец и покупатель видят, что
       вещь сначала шьют. Срок — тот, что был на витрине в момент заказа. */
    if (made.mto === true || own) {
      item.mto = true;
      item.days = made.days || MADE_DAYS;
    }
    if (own) item.measure = cleanMeasure(i.measure);
    return item;
  });

  const stockErr = checkStock(normalized);
  if (stockErr) throw Object.assign(new Error(stockErr), { status: 409 });
  checkUnitLimits(user, normalized);

  const g = guest || {};
  const adminOrder = !!(user && user.role === 'admin');
  const fallbackName = [user && user.last_name, user && user.name, user && user.middle_name]
    .map((s) => String(s || '').trim()).filter(Boolean).join(' ');
  const name = String(g.name || fallbackName || (adminOrder ? 'Администратор' : '')).trim();
  const phone = String(g.phone || (user && user.phone) || '').trim();
  /* .local в чек не годится: ЮKassa отбивает такой адрес вместе со всем чеком */
  const adminFallbackEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const email = String(
    g.email || (user && user.email) || (adminOrder ? adminFallbackEmail : '')
  ).trim().toLowerCase();
  if (!adminOrder && !name) throw Object.assign(new Error('Укажите имя'), { status: 400 });
  if (!adminOrder && !phone) throw Object.assign(new Error('Укажите телефон'), { status: 400 });
  if (!email.includes('@')) throw Object.assign(new Error('Укажите email'), { status: 400 });
  fieldTooLong(name, 200, 'Имя слишком длинное — сократите его');
  fieldTooLong(phone, 32, 'Проверьте телефон — слишком длинный');
  fieldTooLong(email, 254, 'Проверьте email — слишком длинный');
  const shipMode = String((delivery && delivery.mode) || 'pickup') === COURIER ? COURIER : 'pickup';

  /* Курьером — собираем адрес из полей формы сами. Строку целиком клиенту
     не доверяем: по ней считается тариф, а значит и сумма к оплате. */
  let courierAddr = null;
  if (shipMode === COURIER) {
    const c = delivery || {};
    const city = String(c.city || '').trim();
    const street = String(c.street || '').trim();
    const flat = String(c.flat || '').trim().slice(0, 40);
    /* Подъезд, этаж и домофон приходят отдельными полями — курьеру же они
       нужны одной строкой рядом с адресом, поэтому склеиваем их сюда. */
    const entrance = String(c.entrance || '').trim().slice(0, 10);
    const floor = String(c.floor || '').trim().slice(0, 10);
    const intercom = String(c.intercom || '').trim().slice(0, 20);
    const note = String(c.comment || '').trim().slice(0, 500);
    fieldTooLong(city, 100, 'Название города слишком длинное');
    fieldTooLong(street, 200, 'Адрес слишком длинный — оставьте улицу и дом');
    const comment = [
      entrance && ('подъезд ' + entrance),
      floor && ('этаж ' + floor),
      intercom && ('домофон ' + intercom),
      note
    ].filter(Boolean).join(', ').slice(0, 300);
    if (city.length < 2) throw Object.assign(new Error('Укажите город доставки'), { status: 400 });
    if (street.length < 5) throw Object.assign(new Error('Укажите улицу и дом'), { status: 400 });
    /* Точка с карты — подсказка курьеру, а не адрес: едут по строке. */
    const lat = +c.lat;
    const lng = +c.lng;
    const geoOk = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
    courierAddr = {
      city, street, flat, entrance, floor, intercom, comment,
      /* только чтобы различить тёзок, в заказ не идёт */
      region: String(c.region || '').trim().slice(0, 100),
      lat: geoOk ? lat : 0,
      lng: geoOk ? lng : 0,
      text: [city, street, flat && ('кв./офис ' + flat)].filter(Boolean).join(', ')
    };
  } else if (!pvz || !String(pvz.addr || '').trim() || String(pvz.addr).trim().length < 8) {
    throw Object.assign(new Error('Укажите адрес пункта выдачи СДЭК'), { status: 400 });
  } else {
    fieldTooLong(String(pvz.addr).trim(), 300, 'Адрес пункта выдачи слишком длинный');
  }

  const cleanPvz = shipMode === COURIER ? {
    code: 'courier',
    id: 'courier',
    type: 'COURIER',
    mode: COURIER,
    city: courierAddr.city,
    cityCode: 0,
    addr: courierAddr.text,
    street: courierAddr.street,
    flat: courierAddr.flat,
    entrance: courierAddr.entrance,
    floor: courierAddr.floor,
    intercom: courierAddr.intercom,
    addressComment: courierAddr.comment,
    hours: '',
    lat: courierAddr.lat,
    lng: courierAddr.lng,
    phone: '',
    manual: false
  } : {
    /* поля пункта — разумной длины: справочник их всё равно перепишет, а
       присланное руками иначе ложилось бы в базу любой длины */
    code: String(pvz.code || 'manual').trim().slice(0, 40) || 'manual',
    id: String(pvz.id || pvz.code || 'manual').trim().slice(0, 40) || 'manual',
    type: String(pvz.type || 'PVZ').trim().slice(0, 20),
    ownerCode: String(pvz.ownerCode || '').trim().slice(0, 40),
    city: String(pvz.city || '').trim().slice(0, 100),
    region: String(pvz.region || '').trim().slice(0, 100),
    cityCode: +pvz.cityCode || 0,
    addr: String(pvz.addr || '').trim(),
    addressComment: String(pvz.addressComment || '').trim().slice(0, 300),
    hours: String(pvz.hours || '').trim().slice(0, 200),
    lat: Number.isFinite(+pvz.lat) ? +pvz.lat : 0,
    lng: Number.isFinite(+pvz.lng) ? +pvz.lng : 0,
    phone: String(pvz.phone || '').trim().slice(0, 40),
    manual: pvz.manual === true || String(pvz.code || '') === 'manual',
    haveCashless: pvz.haveCashless === true,
    haveCash: pvz.haveCash === true,
    allowedCod: pvz.allowedCod === true,
    isHandout: pvz.isHandout !== false,
    isReception: pvz.isReception === true,
    isDressingRoom: pvz.isDressingRoom === true,
    weightMin: +pvz.weightMin || 0,
    weightMax: +pvz.weightMax || 0
  };

  /* Только JWT-user; гостевые заказы привязываются при входе (claim), не по чужому email. */
  let userId = user && user.id ? +user.id : null;
  let asGuest = userId ? 0 : 1;

  /* Пункт выдачи сверяем со справочником по коду и переписываем город,
     регион и адрес его данными. Клиент мог прислать настоящий код
     владивостокского пункта и приписать ему «Екатеринбург», чтобы
     доставка посчиталась по дешёвой зоне. */
  let pvzKnown = false;
  if (shipMode !== COURIER && cleanPvz.code && !cleanPvz.manual) {
    try {
      const dir = require('./cdek-open');
      const found = dir.deliveryPoints({ q: cleanPvz.code, limit: 40 })
        .find((p) => p.code === cleanPvz.code);
      if (found) {
        pvzKnown = true;
        cleanPvz.city = found.city;
        cleanPvz.region = found.region;
        cleanPvz.cityCode = found.cityCode;
        cleanPvz.addr = found.addr;
        cleanPvz.hours = found.hours;
        cleanPvz.lat = found.lat;
        cleanPvz.lng = found.lng;
      }
    } catch (_) { /* справочник не поднялся — город ищем в адресе, ниже */ }
  }
  /* Пункта в справочнике нет: город и регион — из текста адреса, а не из
     присланных полей. Адрес вписан руками — только из текста. Пункт живого
     API СДЭК, которого ещё нет в справочнике, а города в адресе нет, —
     по присланному городу: витрина взяла его из ответа того же API, и без
     него такой пункт нельзя было бы выбрать вовсе. */
  if (shipMode !== COURIER && !pvzKnown) {
    const t = cityFromAddr(cleanPvz.addr);
    if (t.code || cleanPvz.manual || cleanPvz.code === 'manual') {
      cleanPvz.city = t.city;
      cleanPvz.region = t.region;
      cleanPvz.cityCode = t.code;
    } else {
      cleanPvz.cityCode = shipLive.cityCodeByName(cleanPvz.city, cleanPvz.region);
    }
  }

  const goods = normalized.reduce((s, i) => s + i.price * i.qty, 0);
  const { discount, promo, error: promoErr } = calcPromo(promoCode, goods);
  if (promoErr && promoCode) throw Object.assign(new Error(promoErr), { status: 400 });
  const after = Math.max(0, goods - discount);
  /* Место доставки берём из уже проверенных данных, а не из того, что
     прислал клиент отдельным полем: иначе к владивостокскому пункту
     подставят «Екатеринбург» и уедут по дешёвому тарифу. */
  /* Код города для тарифа СДЭК — тоже только из проверенного: у пункта из
     справочника он свой, у адреса «руками» — из текста адреса, у курьера
     ищем по названию. */
  const cityCode = shipMode === COURIER
    ? shipLive.cityCodeByName(cleanPvz.city, courierAddr.region, courierAddr)
    : cleanPvz.cityCode;
  const quote = await shipQuoteLive({
    mode: shipMode,
    place: { city: cleanPvz.city, region: cleanPvz.region || '', addr: cleanPvz.addr },
    cityCode,
    qty: normalized.reduce((n, i) => n + i.qty, 0),
    goodsAfterDiscount: after,
    promo
  });
  /* Предел неоплаченных — ещё раз: пять одновременных запросов иначе прошли
     бы проверку вместе, пока ждали СДЭК, и забронировали склад впятером. */
  checkPending();
  checkUnitLimits(user, normalized);
  /* И лимит промокода — по той же причине: последнее использование кода
     не должно уйти в два заказа, оформленных одновременно. Отсюда до
     записи заказа ожиданий нет, поэтому проверка и бронь — одно целое. */
  if (promo) {
    const late = calcPromo(promo.code, goods);
    if (!late.promo) throw Object.assign(new Error(late.error || 'Промокод недоступен'), { status: 400 });
  }
  if (quote.noCity) {
    throw Object.assign(new Error(shipMode === COURIER
      ? 'Не нашли такой город у СДЭК — выберите его из подсказок или на карте'
      : 'Не нашли город в адресе пункта — впишите его в начале, например «Казань, ул. Баумана, 1»'), { status: 400 });
  }
  const ship = quote.cost;
  const price = after + ship;
  const dd = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const steps = [
    ['Оплата', ''],
    ['Оформлен', dd.slice(5, 10)],
    ['Обработка', ''],
    ['Едет', ''],
    ['Доставлен', '']
  ];

  const accessToken = newAccessToken();
  const ykOn = configured();
  const initialStatus = ykOn ? 'Ожидает оплаты' : 'В обработке';
  const initialPay = ykOn ? 'pending' : 'manual';
  const initialStep = ykOn ? 0 : 2;
  if (!ykOn) {
    stampStep(steps, 'Оплата', dd.slice(5, 10));
    stampStep(steps, 'Обработка', dd.slice(5, 10));
  }

  const insertOrder = (num) => db.prepare(`
    INSERT INTO orders (
      num, user_id, status, pay_status, price, goods, discount, ship, ship_mode,
      promo_code, customer_name, email, phone, addr, pvz_json, items_json, steps_json, step_now, guest, access_token, pay_name
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    num,
    userId,
    initialStatus,
    initialPay,
    price,
    goods,
    discount,
    ship,
    quote.mode,
    promo ? promo.code : '',
    name,
    email,
    phone,
    /* Курьерский адрес уже собран с городом внутри — второй раз город
       не приклеиваем. У адреса пункта «руками» город найден в нём же. */
    shipMode === COURIER
      ? cleanPvz.addr
      : (cleanPvz.city && (pvzKnown || (!mentions(cleanPvz.addr, cleanPvz.city)
          /* «Кострома, ул. Советская, 1» уже с городом, хоть в справочнике
             он «Кострома, городской округ Кострома» */
          && !mentions(cleanPvz.addr, shipLive.cityShort(cleanPvz.city))))
        ? cleanPvz.city + ', ' + cleanPvz.addr
        : cleanPvz.addr),
    JSON.stringify(cleanPvz),
    JSON.stringify(normalized),
    JSON.stringify(steps),
    initialStep,
    asGuest,
    accessToken,
    ykOn ? 'ЮKassa' : 'Без онлайн-оплаты'
  );
  /* Склад, номер, заказ и списание — одной записью. Пока ждали ответ СДЭК,
     последний размер мог забрать другой покупатель, а во время выкатки — и
     второй сервер на той же базе: сверяем склад здесь же, где списываем. Не
     вышло что-то одно — не осталось ни заказа без вещей, ни вещей без заказа. */
  const { num, orderId } = stockTx(() => {
    const stockLate = checkStock(normalized);
    if (stockLate) throw Object.assign(new Error(stockLate), { status: 409 });
    const next = nextOrderNum();
    const id = insertOrder(next).lastInsertRowid;
    takeStock(id, normalized);
    return { num: next, orderId: id };
  });
  /* Платёж не создался — «висящего» заказа без оплаты не оставляем: вещи на
     склад, строку долой, тоже вместе. Вернулись бы одни вещи, а строка
     осталась — через 10 минут таймер вернул бы их второй раз. Не вышло вовсе
     (база занята) — заказ со всеми вещами снимет тот же таймер. */
  const dropUnpayable = () => {
    try {
      stockTx(() => {
        returnStock(orderId, normalized);
        db.prepare('DELETE FROM orders WHERE id = ?').run(orderId);
      });
    } catch (e) {
      console.warn('checkout: заказ без платежа снимет таймер', num, e.message);
    }
  };

  const returnUrl = checkoutReturnUrl(publicUrl, num, accessToken);

  /* Бесплатный заказ (100% промо) — ЮKassa не принимает 0 ₽ */
  if (ykOn && price < 1) {
    const row = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    const paid = markPaid(row, null);
    return {
      order: toPublicOrder(paid, { admin: false }),
      orderAccessToken: accessToken,
      paymentConfigured: true,
      confirmationUrl: '',
      alreadyPaid: true
    };
  }

  if (!ykOn) {
    const order = rowToOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId));
    await pushNewOrder(order);
    return {
      order: toPublicOrder(order, { admin: false }),
      orderAccessToken: accessToken,
      paymentConfigured: false,
      message: 'Заказ принят в обработку (онлайн-оплата не подключена)'
    };
  }

  let payment;
  try {
    payment = await createPayment(paymentPayload({
      orderId, num, price, returnUrl, email, phone, items: normalized, discount, ship,
      method: payMethodType(payMethod),
      /* первый платёж заказа: номер + кусок его токена (номер после
         удаления заказа может повториться, токен — нет) */
      idemKey: `lc-${num}-${accessToken.slice(0, 12)}-c`
    }));
  } catch (e) {
    dropUnpayable();
    throw e;
  }

  const confUrl = payment.confirmation && payment.confirmation.confirmation_url;
  if (!confUrl) {
    dropUnpayable();
    throw Object.assign(new Error('ЮKassa не вернула ссылку на оплату'), { status: 502 });
  }
  db.prepare(`
    UPDATE orders SET yookassa_id = ?, confirmation_url = ?, updated_at = datetime('now') WHERE id = ?
  `).run(payment.id, confUrl, orderId);

  const orderDraft = rowToOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId));
  /* Уведомление владельцу — после оплаты (markPaid / sync). Здесь только черновик. */

  return {
    order: toPublicOrder(orderDraft, { admin: false }),
    orderAccessToken: accessToken,
    paymentConfigured: true,
    confirmationUrl: confUrl,
    paymentId: payment.id
  };
}

/* ==========================================================
   ПОВТОР «ОФОРМИТЬ»

   Ответ на «Оформить» потерялся (мигнула сеть, телефон свернул вкладку,
   витрина повторила запрос) — человек жмёт ещё раз, и раньше выходил
   второй заказ со вторым списанием склада. Витрина шлёт ключ попытки
   (clientKey): тот же ключ того же аккаунта с той же корзиной в течение
   10 минут получает тот же заказ и ту же ссылку на оплату. Пока первый
   запрос ещё ждёт СДЭК и ЮKassa, второй ждёт его ответа, а не делает
   свой. Первый запрос упал — ключ свободен, повтор оформит заново.
   ========================================================== */
const CHECKOUT_KEY_MS = 10 * 60 * 1000;
const checkoutKeys = new Map();

function checkoutFingerprint(a) {
  const items = (Array.isArray(a.items) ? a.items : []).slice(0, 60)
    .map((i) => (i ? [i.id, i.size, i.qty, i.color, i.mto] : null));
  return crypto.createHash('sha1').update(JSON.stringify([
    items,
    String((a.delivery && a.delivery.mode) || ''),
    String((a.pvz && (a.pvz.code || a.pvz.addr)) || ''),
    String((a.delivery && [a.delivery.city, a.delivery.street, a.delivery.flat].join('|')) || ''),
    String(a.promoCode || '').trim().toUpperCase(),
    String(a.payMethod || '')
  ])).digest('hex');
}

async function createCheckoutOnce(args, clientKey) {
  const key = String(clientKey == null ? '' : clientKey).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  const user = args && args.user;
  if (key.length < 8 || !user || !user.id) return createCheckout(args);
  const now = Date.now();
  for (const [k, v] of checkoutKeys) if (now - v.at > CHECKOUT_KEY_MS) checkoutKeys.delete(k);
  if (checkoutKeys.size > 5000) checkoutKeys.clear();
  const id = user.id + '|' + key;
  const fp = checkoutFingerprint(args);
  const seen = checkoutKeys.get(id);
  if (seen && seen.fp === fp) {
    const r = await seen.wait;
    /* Заказ берём свежим: его могли уже оплатить, ссылку на оплату — тоже
       нынешнюю. Отменён (или его нет) — прежняя попытка мертва, оформляем
       заново. */
    const row = r.num ? db.prepare('SELECT * FROM orders WHERE num = ?').get(r.num) : null;
    if (row && row.status !== 'Отменён') {
      const o = rowToOrder(row);
      const out = {
        order: toPublicOrder(o, { admin: false }),
        orderAccessToken: r.orderAccessToken,
        paymentConfigured: r.paymentConfigured,
        repeat: true
      };
      if (r.alreadyPaid || o.payStatus === 'paid') {
        out.alreadyPaid = true;
        out.confirmationUrl = '';
      } else if (r.paymentConfigured) {
        out.confirmationUrl = row.confirmation_url || '';
        out.paymentId = row.yookassa_id || r.paymentId;
      }
      if (r.message) out.message = r.message;
      return out;
    }
    if (checkoutKeys.get(id) === seen) checkoutKeys.delete(id);
  }
  const p = createCheckout(args);
  /* В памяти держим только номер и ссылки, а не весь ответ: в строках
     заказа лежат фото товаров, и тысячи ключей за 10 минут съели бы память. */
  const entry = {
    at: now,
    fp,
    wait: p.then((r) => ({
      num: r && r.order ? String(r.order.num) : '',
      orderAccessToken: r && r.orderAccessToken,
      paymentConfigured: !!(r && r.paymentConfigured),
      paymentId: (r && r.paymentId) || '',
      alreadyPaid: !!(r && r.alreadyPaid),
      message: (r && r.message) || ''
    }))
  };
  checkoutKeys.set(id, entry);
  entry.wait.catch(() => {
    if (checkoutKeys.get(id) === entry) checkoutKeys.delete(id);
  });
  return p;
}

function checkoutReturnUrl(publicUrl, num, accessToken) {
  const base = String(publicUrl || '').replace(/\/$/, '') || 'http://localhost:3000';
  return `${base}/?paid=${encodeURIComponent(num)}&t=${encodeURIComponent(accessToken)}`;
}

function paymentPayload({ orderId, num, price, returnUrl, email, phone, items, discount, ship, method, idemKey }) {
  return {
    method: method || '',
    amount: price,
    description: `Luxe Canvas · заказ №${num}`,
    orderNum: num,
    returnUrl,
    metadata: { orderId: String(orderId), orderNum: String(num) },
    email,
    phone,
    items,
    discount,
    ship,
    idemKey
  };
}

function amountsMatch(payment, order) {
  const currency = String((payment.amount && payment.amount.currency) || '');
  const paid = Math.round(parseFloat((payment.amount && payment.amount.value) || '0') * 100) / 100;
  const expected = Math.round(Number(order.price) * 100) / 100;
  return currency === 'RUB' && Number.isFinite(paid) && Math.abs(paid - expected) <= 0.009;
}

/* Запись оплаты (вызывать внутри stockTx). Возвращает заказ после неё (row) и
   что вышло: paid — принят в работу, short — вещей уже нет, extra — этот
   платёж лишний; без них — заказ уже оплачен, делать нечего. */
function writePaid(id, paymentId, paidWith) {
  const read = () => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  const order = read();
  if (!order) return { row: null };
  /* Заказ уже оплачен ДРУГИМ платежом. Так бывает, если покупатель сменил
     способ оплаты, а прежний платёж всё-таки прошёл: денег пришло вдвое.
     Заказ второй раз не трогаем, а владельцу — тревога: лишнее вернуть. */
  if (paymentId && order.pay_status === 'paid' && order.yookassa_id && order.yookassa_id !== paymentId) {
    return { row: order, extra: true };
  }
  if (paidWith) {
    db.prepare('UPDATE orders SET pay_name = ? WHERE id = ?').run(paidWith, id);
  }
  /* Кто первый — тот и списывает склад. Второй вызов (webhook + return) не дублирует. */
  if (order.pay_status === 'paid') return { row: read() };

  const items = orderItems(order);
  /* Склад за заказом уже не держится: заказ отменили (истекло время,
     отменил покупатель или админ), и вещи вернулись в продажу. Оплата
     пришла поздно — поднимаем заказ в работу, только если вещи ещё есть.
     Нет — заказ остаётся отменённым (но оплаченным), а владельцу громкая
     тревога: деньги вернуть. Раньше такой заказ оживал без проверки, и
     последнюю вещь продавали дважды. */
  if (!order.stock_reserved) {
    const short = checkStock(items, { hidden: true });
    if (short) {
      db.prepare(`
        UPDATE orders SET pay_status = 'paid', status = 'Отменён', step_now = 0,
          yookassa_id = COALESCE(?, yookassa_id), updated_at = datetime('now')
        WHERE id = ?
      `).run(paymentId || null, id);
      return { row: read(), short };
    }
  }
  takeStock(id, items);

  if (order.promo_code) {
    const cms = getCms();
    const pr = (cms.promos || []).find((x) => String(x.code).toUpperCase() === String(order.promo_code).toUpperCase());
    if (pr) {
      pr.used = (pr.used || 0) + 1;
      saveCms(cms);
    }
  }

  let steps = [];
  try { steps = JSON.parse(order.steps_json || '[]'); } catch (_) {}
  steps = normalizeCheckoutSteps(steps);
  const dd = new Date().toISOString().slice(5, 10);
  stampStep(steps, 'Оплата', dd);

  db.prepare(`
    UPDATE orders SET
      pay_status = 'paid',
      status = 'В обработке',
      yookassa_id = COALESCE(?, yookassa_id),
      steps_json = ?,
      step_now = 2,
      updated_at = datetime('now')
    WHERE id = ?
  `).run(paymentId || null, JSON.stringify(steps), id);
  return { row: read(), paid: true };
}

/* Оплата целиком — одной записью и по строке, прочитанной уже под замком, а не
   по той, что вызывающий прочёл до запроса к ЮKassa: за это время минутный
   обход мог отменить заказ и вернуть товар, а во время выкатки тот же платёж
   видит и второй сервер. Сорвалось на складе — заказ остался неоплаченным, и
   повтор (ЮKassa шлёт уведомление снова, обход спрашивает её сам) сделает всё.
   Когда «оплачен» записывалось первым, повтор видел готовый заказ: он так и
   оставался отменённым или без списания, и никто о нём не узнавал.
   Уведомления — только после записи. */
function markPaid(order, paymentId, payment) {
  if (!order) return order;
  /* Чем заплатили на самом деле («Карта Мир •• 4242», «СБП») — покупателю
     на экранах заказа и владельцу в Telegram. Выбор на сайте тут не в
     счёт: на странице ЮKassa человек мог взять другой способ. */
  const paidWith = paidWithLabel(payment);
  const done = stockTx(() => writePaid(order.id, paymentId, paidWith));
  const paid = rowToOrder(done.row);
  if (done.extra) {
    pushPaymentAnomaly('Заказ уже оплачен другим платежом — этот лишний. Верните деньги покупателю в кабинете ЮKassa.',
      payment || { id: paymentId }, paid);
  }
  if (done.short) {
    pushPaymentAnomaly(
      `Оплата пришла, когда заказ уже был отменён, а вещей на складе больше нет (${done.short}). ` +
      'Заказ остался отменённым — верните деньги покупателю в кабинете ЮKassa.',
      payment || { id: paymentId || '' }, paid);
    pushOrderToBuyer(paid, 'Отменён');
  }
  if (!done.paid) return paid;
  /* После реальной оплаты — владельцу и покупателю */
  try {
    const { notifyOwnerNewOrder, notifyCustomerNewOrder } = require('./telegram-bot');
    notifyOwnerNewOrder(paid).catch(() => {});
    notifyCustomerNewOrder(paid).catch(() => {});
    /* Оплата прошла — это и есть момент, когда заказ становится настоящим.
       Владельцу push о новом заказе, покупателю — что заказ принят в работу. */
    pushOrderToAdmins(paid);
    pushOrderToBuyer(paid, 'В обработке');
  } catch (_) {}
  return paid;
}

/* Уведомления ЮKassa, по которым всё уже сделано: платёж в конечном
   статусе (succeeded / canceled) и заказ обработан. Повтор того же
   уведомления (ЮKassa шлёт его, пока не услышит 200) и поддельные копии
   10 минут не ходят в API ЮKassa с ключами магазина — иначе поток чужих
   запросов на вебхук превращался в поток запросов к ЮKassa. Платёж, которого
   ЮKassa не знает, помним минуту и отвечаем тем же «повторите позже»:
   настоящий повтор ЮKassa пришлёт через несколько минут, а подделку с тем
   же id второй раз в API не пустим. */
const WEBHOOK_SEEN_MS = 10 * 60 * 1000;
const webhookSeen = new Map();
function rememberWebhook(paymentId, out = { ok: true }, ms = WEBHOOK_SEEN_MS) {
  const now = Date.now();
  if (webhookSeen.size > 2000) {
    for (const [k, v] of webhookSeen) if (now - v.at > v.ms) webhookSeen.delete(k);
    if (webhookSeen.size > 2000) webhookSeen.clear();
  }
  webhookSeen.set(paymentId, { at: now, ms, out });
}

async function handleWebhook(event) {
  if (!event || !event.object || !event.object.id) return { ok: true };
  /* События возвратов (refund.succeeded…) несут id возврата, а не платежа:
     API платежей его не знает, и ответ 503 ЮKassa повторяла бы сутки. */
  if (!/^payment\./.test(String(event.event || ''))) return { ok: true, ignored: true };
  const paymentId = String(event.object.id);
  /* id платежа ЮKassa — строка вида 2419a771-000f-5000-9000-1edaf29243f2 */
  if (!/^[0-9a-z][0-9a-z-]{15,63}$/i.test(paymentId)) return { ok: true, ignored: true };
  const seen = webhookSeen.get(paymentId);
  if (seen && Date.now() - seen.at < seen.ms) return Object.assign({}, seen.out, { repeat: true });

  /* Не доверяем телу webhook: статус и сумма только из API ЮKassa. */
  const payment = await getPayment(paymentId);
  if (!payment) {
    console.warn('yookassa webhook: payment not found in API', paymentId);
    rememberWebhook(paymentId, { ok: false, error: 'payment_not_found' }, 60 * 1000);
    return { ok: false, error: 'payment_not_found' };
  }

  let order = db.prepare('SELECT * FROM orders WHERE yookassa_id = ?').get(paymentId);
  const metaNum = payment.metadata && payment.metadata.orderNum
    ? String(payment.metadata.orderNum)
    : '';
  if (!order && metaNum) {
    order = db.prepare('SELECT * FROM orders WHERE num = ?').get(metaNum);
  }
  if (!order) {
    if (payment.status === 'succeeded') {
      pushPaymentAnomaly('Заказа с таким номером в базе нет.', payment, null);
    }
    /* ok:false — чтобы ЮKassa повторила: заказ мог не найтись из-за
       временного сбоя базы, а второй попытки без этого не будет. */
    return { ok: false, error: 'order_not_found' };
  }

  if (metaNum && String(order.num) !== metaNum) {
    console.warn('yookassa webhook: orderNum mismatch', paymentId, order.num, metaNum);
    if (payment.status === 'succeeded') {
      pushPaymentAnomaly(`Платёж указывает на заказ №${metaNum}, а в базе под ним №${order.num}.`, payment, order);
    }
    return { ok: false, error: 'order_mismatch' };
  }

  if (payment.status === 'succeeded' && paymentRefunded(payment)) {
    /* Деньги уже вернули — заказ в работу не поднимаем. */
    rememberWebhook(paymentId);
    return { ok: true };
  }
  if (payment.status === 'succeeded') {
    if (!amountsMatch(payment, order)) {
      console.warn('yookassa webhook: amount mismatch', {
        paymentId,
        paid: payment.amount && payment.amount.value,
        expected: order.price,
        currency: payment.amount && payment.amount.currency,
        order: order.num
      });
      pushPaymentAnomaly('Сумма платежа не совпала с суммой заказа.', payment, order);
      return { ok: false, error: 'amount_mismatch' };
    }
    markPaid(order, paymentId, payment);
  } else if (payment.status === 'canceled' && order.pay_status !== 'paid') {
    /* Не отменяем заказ: покупатель мог закрыть страницу ЮKassa.
       Ссылку сбрасываем — «Оплатить» создаст новый платёж. Только если
       отменён ТЕКУЩИЙ платёж заказа: истёкший прежний (покупатель сменил
       способ) не должен стирать ссылку на новый. */
    db.prepare(`
      UPDATE orders SET
        confirmation_url = '',
        updated_at = datetime('now')
      WHERE id = ? AND pay_status != 'paid' AND yookassa_id = ?
    `).run(order.id, paymentId);
  }
  if (payment.status === 'succeeded' || payment.status === 'canceled') rememberWebhook(paymentId);
  return { ok: true };
}

async function syncPaymentStatus(num) {
  const order = db.prepare('SELECT * FROM orders WHERE num = ?').get(num);
  if (!order) return null;
  if (order.pay_status === 'paid') return rowToOrder(order);
  if (!order.yookassa_id) return rowToOrder(order);
  /* askPayment: ЮKassa не ответила — отдаём заказ как есть, а не роняем запрос */
  const payment = (await askPayment(order.yookassa_id)).payment;
  if (payment && payment.status === 'succeeded') {
    if (paymentSettled(payment, order)) {
      return markPaid(order, payment.id, payment);
    }
    console.warn('yookassa sync: amount mismatch or refunded', order.num, payment.amount, order.price);
  }
  return rowToOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id));
}

/* Неоплаченные заказы покупателя — сверка с ЮKassa для списка «Мои заказы».

   Профиль и «Мои заказы» опрашивают /api/orders/mine каждые несколько
   секунд, а об оплате сервер узнаёт из уведомления ЮKassa. Уведомление
   может опоздать или не прийти вовсе (адрес задан в её кабинете, сервер
   перезапускается на выкатке) — и список показывал «Ожидает оплаты» и
   «Оплатить» у уже оплаченного заказа, пока человек не открывал сам заказ
   (там статус сверяется: GET /api/orders/:num) или не перезаходил
   (Иван, 2026-12-19). Теперь и список спрашивает ЮKassa про свои
   неоплаченные заказы: про каждый не чаще раза в SYNC_EVERY_MS, а ответа
   ждёт не дольше SYNC_WAIT_MS — не успевший ответ попадёт в следующий
   опрос (вопрос в полёте общий, второй раз не задаётся). */
const SYNC_EVERY_MS = 4000;
const SYNC_WAIT_MS = 2500;
const payAsked = new Map();   // num → { at, p }: когда спрашивали и вопрос в полёте

function syncPaymentThrottled(num) {
  const key = String(num);
  const now = Date.now();
  const was = payAsked.get(key);
  if (was && (was.p || now - was.at < SYNC_EVERY_MS)) return was.p || null;
  const entry = { at: now, p: null };
  entry.p = syncPaymentStatus(key)
    .catch((e) => { console.warn('order sync:', e.message); return null; })
    .finally(() => { entry.p = null; });
  payAsked.set(key, entry);
  if (payAsked.size > 1000) {
    for (const [k, v] of payAsked) if (!v.p && now - v.at > 60 * 1000) payAsked.delete(k);
  }
  return entry.p;
}

async function syncPendingForUser(user) {
  if (!user || !configured()) return;
  const rows = db.prepare(`
    SELECT num FROM orders
    WHERE user_id = ? AND status = 'Ожидает оплаты' AND pay_status != 'paid' AND pay_status != 'manual'
      AND yookassa_id IS NOT NULL AND yookassa_id != ''
    ORDER BY id DESC LIMIT 5
  `).all(user.id);
  const jobs = rows.map((r) => syncPaymentThrottled(r.num)).filter(Boolean);
  if (!jobs.length) return;
  let timer = null;
  await Promise.race([
    Promise.allSettled(jobs),
    new Promise((resolve) => { timer = setTimeout(resolve, SYNC_WAIT_MS); })
  ]);
  clearTimeout(timer);
}

/**
 * Актуальная ссылка на оплату: живой pending — та же,
 * истекший/отменённый платёж — новый, succeeded — помечаем оплаченным.
 */
async function ensurePayment(num, user, accessToken, publicUrl, method) {
  /* Способ, который покупатель выбрал на шаге оплаты готового заказа.
     Пусто — не выбирал (старая кнопка «Оплатить»): годится любой. */
  const want = payMethodType(method);
  await settleOverdueOrder(num);
  const row = db.prepare('SELECT * FROM orders WHERE num = ?').get(String(num || ''));
  if (!row) throw Object.assign(new Error('Заказ не найден'), { status: 404 });
  const order = rowToOrder(row);
  if (!canAccessOrder(order, user, accessToken)) {
    throw Object.assign(new Error('Нет доступа'), { status: 403 });
  }
  if (row.pay_status === 'paid') {
    return { order: toPublicOrder(order, { admin: !!(user && user.role === 'admin') }), alreadyPaid: true };
  }
  if (row.pay_status === 'manual' || row.status === 'Отменён' || row.status === 'Возврат') {
    throw Object.assign(new Error('Этот заказ нельзя оплатить'), { status: 400 });
  }
  if (!configured()) {
    throw Object.assign(new Error('Онлайн-оплата не подключена'), { status: 503 });
  }
  if (!(Number(row.price) >= 1)) {
    const paid = markPaid(row, null);
    return { order: toPublicOrder(paid, { admin: false }), alreadyPaid: true };
  }

  if (row.yookassa_id) {
    /* ЮKassa не ответила про прежний платёж — новый не создаём: прежний
       мог быть жив (и даже оплачен), и второй платёж вёл бы к двойной
       оплате. Пусть покупатель повторит через минуту. Платежа нет вовсе
       (not_found) — тогда создаём новый, ниже. */
    const asked = await askPayment(row.yookassa_id);
    if (asked.state === 'unavailable') {
      throw Object.assign(new Error('ЮKassa не ответила. Попробуйте ещё раз через минуту.'),
        { status: 502, code: 'YOOKASSA_UNAVAILABLE', userSafe: true });
    }
    const payment = asked.payment;
    if (payment && payment.status === 'succeeded') {
      if (paymentRefunded(payment)) {
        throw Object.assign(new Error('Оплата по этому заказу возвращена'), { status: 409 });
      }
      if (!amountsMatch(payment, row)) {
        throw Object.assign(new Error('Сумма оплаты не совпадает с заказом'), { status: 409 });
      }
      const paid = markPaid(row, payment.id, payment);
      return { order: toPublicOrder(paid, { admin: false }), alreadyPaid: true };
    }
    const liveUrl = payment && payment.status === 'pending'
      && payment.confirmation && payment.confirmation.confirmation_url;
    /* Вернулся со страницы ЮKassa и выбрал другой способ — прежняя ссылка
       открыла бы старый способ. Тогда создаём новый платёж (ниже), а
       прежний ЮKassa закроет сама, когда истечёт его срок. */
    const sameWay = !want || want === ((payment && payment.payment_method && payment.payment_method.type) || '');
    if (liveUrl && sameWay) {
      if (liveUrl !== row.confirmation_url) {
        db.prepare(`
          UPDATE orders SET confirmation_url = ?, updated_at = datetime('now') WHERE id = ?
        `).run(liveUrl, row.id);
      }
      const fresh = rowToOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(row.id));
      return {
        order: toPublicOrder(fresh, { admin: false }),
        confirmationUrl: liveUrl
      };
    }
  }

  let items = [];
  try { items = JSON.parse(row.items_json || '[]'); } catch (_) {}
  const token = row.access_token || newAccessToken();
  if (!row.access_token) {
    db.prepare('UPDATE orders SET access_token = ? WHERE id = ?').run(token, row.id);
  }
  const returnUrl = checkoutReturnUrl(publicUrl, row.num, token);
  /* Ключ идемпотентности — от заказа и того, ЧТО заменяем (прежний платёж
     и выбранный способ): два нажатия «Оплатить» подряд получат один и тот
     же платёж, а не два. */
  const attempt = crypto.createHash('sha1')
    .update(String(row.yookassa_id || '') + '|' + want).digest('hex').slice(0, 10);
  const payment = await createPayment(paymentPayload({
    orderId: row.id,
    num: row.num,
    price: row.price,
    returnUrl,
    email: row.email,
    phone: row.phone,
    items,
    discount: row.discount,
    ship: row.ship,
    method: want,
    idemKey: `lc-${row.num}-${token.slice(0, 12)}-${attempt}`
  }));
  const confUrl = payment.confirmation && payment.confirmation.confirmation_url;
  if (!confUrl) {
    throw Object.assign(new Error('ЮKassa не вернула ссылку на оплату'), { status: 502 });
  }
  db.prepare(`
    UPDATE orders SET
      yookassa_id = ?,
      confirmation_url = ?,
      pay_status = 'pending',
      status = 'Ожидает оплаты',
      updated_at = datetime('now')
    WHERE id = ? AND pay_status != 'paid'
  `).run(payment.id, confUrl, row.id);

  const fresh = rowToOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(row.id));
  return {
    order: toPublicOrder(fresh, { admin: false }),
    confirmationUrl: confUrl,
    orderAccessToken: token
  };
}

function listOrdersForUser(user) {
  if (!user) return [];
  expireUnpaidOrders();
  claimOrdersForUser(user);
  const rows = db.prepare(`
    SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC
  `).all(user.id);
  return rows.map((r) => toPublicOrder(rowToOrder(r), { admin: user.role === 'admin' }));
}

function listAllOrders() {
  expireUnpaidOrders();
  return db.prepare('SELECT * FROM orders ORDER BY id DESC').all()
    .map((r) => toPublicOrder(rowToOrder(r), { admin: true }));
}

function getOrderByNum(num) {
  expireUnpaidOrders();
  return rowToOrder(db.prepare('SELECT * FROM orders WHERE num = ?').get(num));
}

function getOrderRow(num) {
  return db.prepare('SELECT * FROM orders WHERE num = ?').get(num);
}

const SHOP_STATUS_RANK = {
  'Ожидает оплаты': 0,
  'В обработке': 1,
  'Едет': 2,
  'Доставка': 2,
  'Доставлен': 3
};

function statusRank(st) {
  const n = SHOP_STATUS_RANK[String(st || '')];
  return Number.isFinite(n) ? n : -1;
}

function canSyncCdek(row) {
  if (!row) return false;
  if (!isSettledPay(row)) return false;
  if (!String(row.tracking || '').trim()) return false;
  const st = String(row.status || '');
  if (st === 'Отменён' || st === 'Возврат' || st === 'Ожидает оплаты') return false;
  if (st === 'Доставлен') return false;
  return true;
}

const isOff = (st) => st === 'Отменён' || st === 'Возврат';

/* Запись правки (вызывать внутри stockTx). Возвращает заказ до неё и что
   записано; заказа уже нет или правка больше не к месту (still) — null. */
function writeAdminPatch(id, patch, still) {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  if (!order || (still && !still(order))) return null;
  const prevStatus = order.status;
  const status = patch.status != null ? patch.status : order.status;
  const tracking = patch.tracking != null ? patch.tracking : order.tracking;
  const note = patch.note != null ? patch.note : order.note;
  let step_now = order.step_now;
  let steps = [];
  try { steps = JSON.parse(order.steps_json || '[]'); } catch (_) {}
  steps = normalizeCheckoutSteps(steps);
  const nowLabel = new Date().toISOString().slice(5, 10);
  if (status === 'Ожидает оплаты') step_now = 0;
  if (status === 'В обработке') {
    step_now = 2;
    stampStep(steps, 'Обработка', nowLabel);
  }
  if (status === 'Едет' || status === 'Доставка') {
    step_now = 3;
    stampStep(steps, 'Едет', nowLabel);
  }
  if (status === 'Доставлен') {
    step_now = 4;
    stampStep(steps, 'Доставлен', nowLabel);
  }
  /* Склад — только по отметке stock_reserved (takeStock, returnStock). Раньше
     товар возвращался и по признаку «оплачен и не был отменён»: отменённый
     заказ вернули в работу, отменили ещё раз — и вещи легли на склад второй
     раз, витрина продавала то, чего нет. */
  const items = orderItems(order);
  if (isOff(status)) {
    returnStock(id, items);
  } else if (isOff(prevStatus) && !order.stock_reserved) {
    /* Отменённый заказ снова в работе — его вещи снова уходят со склада.
       Не хватает — заказ остаётся отменённым, админ видит почему. Товар,
       которого в каталоге уже нет, не проверяем: тут решает админ. */
    const short = checkStock(items.filter((it) => getProduct(it.id)), { hidden: true });
    if (short) {
      const stays = prevStatus === 'Возврат' ? 'остался в возврате' : 'остался отменённым';
      throw Object.assign(new Error(`${short} — заказ ${stays}. Если вещь есть, поправьте остаток в карточке товара`), { status: 409 });
    }
    takeStock(id, items);
  }
  db.prepare(`
    UPDATE orders SET status = ?, tracking = ?, note = ?, step_now = ?, steps_json = ?, updated_at = datetime('now') WHERE id = ?
  `).run(
    status,
    tracking || '',
    note || '',
    step_now,
    JSON.stringify(steps),
    id
  );
  /* Дата доставки — один раз, при первом «Доставлен»: от неё считается срок
     возврата. Повторная отметка (вернули статус и поставили снова) дату не
     сдвигает. */
  if (status === 'Доставлен') {
    db.prepare(`
      UPDATE orders SET delivered_at = ? WHERE id = ? AND (delivered_at IS NULL OR delivered_at = '')
    `).run(new Date().toISOString(), id);
  }
  return { order, status, tracking };
}

/* Статус, отметка и склад — одной записью, уведомления — после неё. Строку
   writeAdminPatch читает заново, уже под замком: между чтением и записью
   заказ мог отменить покупатель через второй сервер (во время выкатки их два). */
function applyOrderAdminPatch(row, patch, still) {
  const done = stockTx(() => writeAdminPatch(row.id, patch, still));
  if (!done) return null;
  const { order, status, tracking } = done;
  const prevStatus = order.status;
  const prevTrack = order.tracking || '';
  /* Отменили оплаченный заказ — деньги сами не вернутся: возврат делают
     руками в кабинете ЮKassa. Напоминание всем админам (Telegram + push),
     чтобы возврат не потерялся. */
  if (status === 'Отменён' && !isOff(prevStatus) && order.pay_status === 'paid') {
    ownerAlert('refund:' + order.num, {
      title: `Заказ №${order.num} отменён — верните деньги`,
      lines: [
        `Оплачено ${escTg(rub(order.price))}${order.yookassa_id ? ` · платёж <code>${escTg(order.yookassa_id)}</code>` : ''}`,
        'Сам возврат не делается: оформите его в кабинете ЮKassa.'
      ],
      push: `Оплачено ${rub(order.price)} — оформите возврат в кабинете ЮKassa`,
      tag: 'lc-refund-' + order.num,
      refund: { num: order.num, status }
    });
  }
  const updated = toPublicOrder(getOrderByNum(order.num), { admin: true });
  if (
    updated &&
    isSettledPay(order) &&
    (String(prevStatus) !== String(status) || String(prevTrack) !== String(tracking || ''))
  ) {
    try {
      const { notifyCustomerOrder } = require('./telegram-bot');
      /* прежние статус и трек — по ним бот решает, звенеть ли покупателю */
      notifyCustomerOrder(updated, { prevStatus, prevTrack, by: 'shop' }).catch(() => {});
    } catch (_) {}
    /* Только на смену статуса: трек-номер меняют и молча, дёргать ради
       этого уведомлением незачем. */
    if (String(prevStatus) !== String(status)) pushOrderToBuyer(updated, status);
  }
  return updated;
}

async function syncOrderFromCdek(num) {
  const cdek = require('./cdek');
  if (!cdek.configured()) return null;
  const order = db.prepare('SELECT * FROM orders WHERE num = ?').get(num);
  if (!canSyncCdek(order)) return null;
  const info = await cdek.lookupOrder(order.tracking);
  if (!info || !info.shopStatus) return null;
  /* Пока ждали СДЭК, заказ могли отменить — решаем по свежей строке, иначе
     старая копия вернула бы отменённый заказ «в путь» мимо склада. И ещё раз
     то же самое уже под замком: отменить мог и второй сервер. */
  const ahead = (cur) => canSyncCdek(cur) && statusRank(info.shopStatus) > statusRank(cur.status);
  if (!ahead(db.prepare('SELECT * FROM orders WHERE num = ?').get(num))) return null;
  return applyOrderAdminPatch(order, { status: info.shopStatus }, ahead);
}

async function syncCdekOrderStatuses() {
  const cdek = require('./cdek');
  if (!cdek.configured()) return 0;
  const rows = db.prepare(`
    SELECT num FROM orders
    WHERE TRIM(IFNULL(tracking, '')) != ''
      AND pay_status IN ('paid', 'manual')
      AND status NOT IN ('Доставлен', 'Отменён', 'Возврат', 'Ожидает оплаты')
    ORDER BY id DESC
    LIMIT 40
  `).all();
  let n = 0;
  for (const row of rows) {
    try {
      const updated = await syncOrderFromCdek(row.num);
      if (updated) n += 1;
    } catch (e) {
      console.warn('cdek status sync', row.num, e && e.message);
    }
  }
  return n;
}

async function updateOrderAdmin(num, patch) {
  const order = db.prepare('SELECT * FROM orders WHERE num = ?').get(num);
  if (!order) return null;
  const updated = applyOrderAdminPatch(order, patch || {});
  try {
    const synced = await syncOrderFromCdek(num);
    if (synced) return synced;
  } catch (e) {
    console.warn('cdek track sync:', e && e.message);
  }
  return updated;
}

function isSettledPay(row) {
  const p = String((row && (row.pay_status || row.payStatus)) || '');
  return p === 'paid' || p === 'manual';
}

/** Отмена покупателем (ожидает оплаты / в обработке). */
function cancelOrderBuyer(num, user, accessToken) {
  /* Проверка, склад и статус — одной записью: сорвалось — заказ не тронут, и
     повтор отменит его целиком. Строку читаем уже под замком: заказ, который
     в этот миг оплатили или отправили, отменяем как оплаченный или не
     отменяем вовсе, а не по тому, каким он был до этого. */
  const row = stockTx(() => {
    const cur = db.prepare('SELECT * FROM orders WHERE num = ?').get(String(num || ''));
    if (!cur) {
      throw Object.assign(new Error('Заказ не найден'), { status: 404 });
    }
    if (!canAccessOrder(rowToOrder(cur), user, accessToken)) {
      throw Object.assign(new Error('Нет доступа'), { status: 403 });
    }
    if (isOff(cur.status)) return cur;
    if (!['Ожидает оплаты', 'В обработке'].includes(cur.status)) {
      throw Object.assign(new Error('Этот заказ уже нельзя отменить'), { status: 400 });
    }
    returnStock(cur.id, orderItems(cur));
    const payStatus = cur.pay_status === 'pending' ? 'canceled' : cur.pay_status;
    db.prepare(`
      UPDATE orders SET
        status = 'Отменён',
        pay_status = ?,
        step_now = 0,
        updated_at = datetime('now')
      WHERE id = ?
    `).run(payStatus, cur.id);
    return cur;
  });
  /* row — каким заказ был до отмены. Уже отменён — просто показываем его. */
  if (isOff(row.status)) {
    return toPublicOrder(rowToOrder(row), { admin: !!(user && user.role === 'admin') });
  }
  const settled = isSettledPay(row);
  const updated = toPublicOrder(getOrderByNum(row.num), { admin: !!(user && user.role === 'admin') });
  /* Неоплаченный черновик — не заказ. Админу и покупателю писать не о чем. */
  if (settled) {
    try {
      const { notifyOwnerCancelled, notifyCustomerOrder } = require('./telegram-bot');
      notifyOwnerCancelled(updated).catch(() => {});
      /* отменил сам — карточку в боте правим без звука */
      notifyCustomerOrder(updated, { prevStatus: row.status, prevTrack: row.tracking, by: 'buyer' }).catch(() => {});
    } catch (_) {}
  }
  /* Оплаченный отменили — деньги вернуть руками в кабинете ЮKassa. В
     Telegram владельцу об этом пишет notifyOwnerCancelled; push — тем
     админам, кто не в Telegram, чтобы возврат не потерялся. */
  if (row.pay_status === 'paid') {
    pushSafe((push) => push.sendToAdmins({
      title: `Заказ №${row.num} отменён — верните деньги`,
      body: `Покупатель отменил оплаченный заказ на ${rub(row.price)} — оформите возврат в кабинете ЮKassa`,
      tag: 'lc-refund-' + row.num,
      url: '/#admin'
    }));
  }
  return updated;
}

/** Заявка на возврат после доставки. */
function requestReturnBuyer(num, user, accessToken) {
  const row = db.prepare('SELECT * FROM orders WHERE num = ?').get(String(num || ''));
  if (!row) {
    throw Object.assign(new Error('Заказ не найден'), { status: 404 });
  }
  const order = rowToOrder(row);
  if (!canAccessOrder(order, user, accessToken)) {
    throw Object.assign(new Error('Нет доступа'), { status: 403 });
  }
  if (row.status === 'Возврат') {
    return toPublicOrder(order, { admin: !!(user && user.role === 'admin') });
  }
  if (row.status !== 'Доставлен') {
    throw Object.assign(new Error('Возврат доступен только после доставки'), { status: 400 });
  }
  db.prepare(`
    UPDATE orders SET status = 'Возврат', step_now = 0, updated_at = datetime('now') WHERE id = ?
  `).run(row.id);
  const updated = toPublicOrder(getOrderByNum(row.num), { admin: !!(user && user.role === 'admin') });
  try {
    const { notifyCustomerOrder, notifyOwnerBuyerReturn } = require('./telegram-bot');
    /* Покупателю — тихо (оформил сам), админам — громко: ждут адреса для
       отправки. Не друг за другом: оба сразу встают в очередь на диске. */
    notifyCustomerOrder(updated, { prevStatus: row.status, prevTrack: row.tracking, by: 'buyer' }).catch(() => {});
    notifyOwnerBuyerReturn(updated).catch(() => {});
  } catch (_) {}
  return updated;
}

module.exports = {
  shipQuote,
  quoteForCart,
  createCheckout,
  createCheckoutOnce,
  checkPromo,
  PROMO_WHO_SHARED,
  rateLimitAlert,
  handleWebhook,
  syncPaymentStatus,
  syncPendingForUser,
  ensurePayment,
  listOrdersForUser,
  listAllOrders,
  getOrderByNum,
  updateOrderAdmin,
  cancelOrderBuyer,
  requestReturnBuyer,
  claimOrdersForUser,
  getCms,
  saveCms,
  rowToOrder,
  toPublicOrder,
  canAccessOrder,
  expireUnpaidOrders,
  expireUnpaidOrdersChecked,
  settleOverdueOrder,
  syncCdekOrderStatuses,
  configured
};
