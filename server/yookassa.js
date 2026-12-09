const { randomUUID } = require('crypto');

function configured() {
  return !!(process.env.YOOKASSA_SHOP_ID && process.env.YOOKASSA_SECRET);
}

/* Тестовый магазин ЮKassa работает по тому же адресу, что и боевой, —
   отдельного тестового хоста у неё нет. Признак нужен только для
   подсказки: если id боевого магазина, а ключ тестовый (или наоборот),
   пара не сойдётся. Сам секрет отсюда никуда не уходит. */
function secretIsTest() {
  return /^test_/i.test(String(process.env.YOOKASSA_SECRET || '').trim());
}

/* Пробелы и кавычки вокруг значения — вторая частая причина: при
   вставке в панель хостинга легко прихватить лишнее. */
function credsLookDirty() {
  const id = String(process.env.YOOKASSA_SHOP_ID || '');
  const sec = String(process.env.YOOKASSA_SECRET || '');
  return id !== id.trim() || sec !== sec.trim() || /["']/.test(id) || /["']/.test(sec);
}

function moneyStr(n) {
  const v = Math.round(Number(n) * 100) / 100;
  if (!Number.isFinite(v)) return '0.00';
  return v.toFixed(2);
}

function vatCode() {
  const n = parseInt(process.env.YOOKASSA_VAT_CODE || '1', 10);
  return n >= 1 && n <= 12 ? n : 1;
}

function taxSystemCode() {
  const n = parseInt(process.env.YOOKASSA_TAX_SYSTEM || '', 10);
  return n >= 1 && n <= 6 ? n : null;
}

function receiptEnabled() {
  const v = String(process.env.YOOKASSA_RECEIPT || '1').trim().toLowerCase();
  return v !== '0' && v !== 'false' && v !== 'off';
}

/** Телефон для чека ЮKassa: 11 цифр, начинается с 7. */
function receiptPhone(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('8')) d = '7' + d.slice(1);
  if (d.length === 10) d = '7' + d;
  if (d.length === 11 && d.startsWith('7')) return d;
  return '';
}

/**
 * Позиции чека 54-ФЗ. В ЮKassa amount — цена ЗА ЕДИНИЦУ, и сумма
 * amount × quantity по всем позициям обязана совпасть с платежом
 * (товары − скидка + доставка). Раньше в amount лежала сумма всей строки,
 * и при 2+ шт одной вещи ЮKassa насчитывала вдвое больше и отбивала платёж.
 *
 * Скидка размазывается по строкам пропорционально, остаток — на последнюю.
 * Если строка после скидки не делится на число штук до копейки, она
 * делится на две позиции: (кол-во − 1) шт по округлённой цене и 1 шт —
 * с остатком. Последняя копеечная поправка — только у позиции в 1 шт:
 * у позиции в N шт она умножилась бы на N.
 */
const RECEIPT_MAX_ITEMS = 100;   // больше позиций в одном чеке ЮKassa не принимает

function buildReceiptItems({ items, discount, ship, amount }) {
  const list = Array.isArray(items) ? items.filter((i) => i && (+i.qty || 0) > 0) : [];
  const goods = list.reduce((s, i) => s + (+i.price || 0) * Math.round(+i.qty || 0), 0);
  const disc = Math.max(0, Math.round(+discount || 0));
  const shipAmt = Math.max(0, Math.round(+ship || 0));
  const vat = vatCode();
  let leftDisc = disc;

  /* строки после скидки, в копейках */
  const lines = [];
  list.forEach((it, idx) => {
    const qty = Math.max(1, Math.round(+it.qty || 0));
    const line = Math.round((+it.price || 0) * qty);
    let take = 0;
    if (idx === list.length - 1) take = leftDisc;
    else if (goods > 0) take = Math.round(disc * (line / goods));
    take = Math.min(line, Math.max(0, take));
    leftDisc -= take;
    const after = Math.max(0, line - take);
    if (after <= 0) return;
    const name = String(it.name || 'Товар').replace(/\s+/g, ' ').trim().slice(0, 128);
    lines.push({ name: name || 'Товар', qty, kop: after * 100 });
  });

  const pos = (description, qty, unitKop, subject) => ({
    description,
    quantity: Number(qty).toFixed(2),
    amount: { value: moneyStr(unitKop / 100), currency: 'RUB' },
    vat_code: vat,
    payment_mode: 'full_payment',
    payment_subject: subject
  });
  const unitKopOf = (p) => Math.round(parseFloat(p.amount.value) * 100);
  const qtyOf = (p) => Math.round(parseFloat(p.quantity));

  const out = [];
  /* сколько строк ещё можно разделить на две, не перевалив за предел позиций */
  let room = RECEIPT_MAX_ITEMS - lines.length - (shipAmt > 0 ? 1 : 0);
  for (const l of lines) {
    if (l.kop % l.qty === 0) {
      out.push(pos(l.name, l.qty, l.kop / l.qty, 'commodity'));
      continue;
    }
    const unit = Math.round(l.kop / l.qty);
    const rest = l.kop - unit * (l.qty - 1);
    if (room > 0 && unit > 0 && rest > 0) {
      out.push(pos(l.name, l.qty - 1, unit, 'commodity'));
      out.push(pos(l.name, 1, rest, 'commodity'));
      room -= 1;
    } else {
      /* делить уже некуда — остаток копеек уйдёт в общую поправку ниже */
      out.push(pos(l.name, l.qty, Math.floor(l.kop / l.qty), 'commodity'));
    }
  }

  if (shipAmt > 0) out.push(pos('Доставка СДЭК', 1, shipAmt * 100, 'service'));

  const sum = out.reduce((s, p) => s + unitKopOf(p) * qtyOf(p), 0);
  const need = Math.round(Number(amount) * 100);
  const diff = need - sum;
  if (out.length && diff !== 0) {
    /* поправка — позиции в 1 шт: сначала товару с конца, потом доставке */
    const one = (subject) => {
      for (let i = out.length - 1; i >= 0; i--) {
        const p = out[i];
        if (p.payment_subject === subject && qtyOf(p) === 1 && unitKopOf(p) + diff > 0) return p;
      }
      return null;
    };
    const p1 = one('commodity') || one('service');
    if (p1) {
      p1.amount.value = moneyStr((unitKopOf(p1) + diff) / 100);
    } else {
      /* позиций в 1 шт нет — отделяем одну штуку от последнего товара */
      for (let i = out.length - 1; i >= 0; i--) {
        const p = out[i];
        const q = qtyOf(p);
        if (p.payment_subject !== 'commodity' || q < 2 || unitKopOf(p) + diff <= 0) continue;
        p.quantity = Number(q - 1).toFixed(2);
        out.splice(i + 1, 0, pos(p.description, 1, unitKopOf(p) + diff, 'commodity'));
        break;
      }
    }
  }

  return out.filter((i) => parseFloat(i.amount.value) > 0);
}

function buildReceipt({ email, phone, items, discount, ship, amount }) {
  const customer = {};
  const em = String(email || '').trim().toLowerCase();
  if (em.includes('@')) customer.email = em;
  const ph = receiptPhone(phone);
  if (ph) customer.phone = ph;
  if (!customer.email && !customer.phone) return null;

  const receiptItems = buildReceiptItems({ items, discount, ship, amount });
  if (!receiptItems.length) return null;

  const receipt = { customer, items: receiptItems };
  const tax = taxSystemCode();
  if (tax) receipt.tax_system_code = tax;
  return receipt;
}

function authHeader() {
  const shopId = process.env.YOOKASSA_SHOP_ID;
  const secret = process.env.YOOKASSA_SECRET;
  return 'Basic ' + Buffer.from(`${shopId}:${secret}`).toString('base64');
}

function receiptRejected(data) {
  const blob = JSON.stringify(data || {}).toLowerCase();
  return /receipt/.test(blob) && (
    /not required|не треб|не нужн|cannot be specified|не должен|лишн/.test(blob)
  );
}

/* Способ оплаты, который покупатель выбрал на сайте. С ним ЮKassa сразу
   открывает форму этого способа, а не общий список. T-Pay (tinkoff_bank)
   с сайта убран: старая вкладка, приславшая его, получит общий список
   ЮKassa. Подпись «T-Pay» в paidWithLabel осталась — для прежних оплат. */
const METHOD_TYPES = ['bank_card', 'sbp', 'sberbank', 'yoo_money'];
function payMethodType(method) {
  const m = String(method || '').trim();
  return METHOD_TYPES.includes(m) ? m : '';
}

const CARD_BRANDS = { Mir: 'Мир', MasterCard: 'Mastercard', Visa: 'Visa', UnionPay: 'UnionPay', JCB: 'JCB' };
/** Чем на самом деле заплатили — по ответу ЮKassa: «Карта Мир •• 4242», «СБП». */
function paidWithLabel(payment) {
  const pm = payment && payment.payment_method;
  if (!pm || !pm.type) return '';
  if (pm.type === 'bank_card') {
    const card = pm.card || {};
    const brand = CARD_BRANDS[card.card_type] || '';
    const last4 = /^\d{4}$/.test(String(card.last4 || '')) ? ' •• ' + card.last4 : '';
    return (brand ? 'Карта ' + brand : 'Банковская карта') + last4;
  }
  return ({
    sbp: 'СБП',
    sberbank: 'SberPay',
    tinkoff_bank: 'T-Pay',
    yoo_money: 'ЮMoney',
    sber_loan: 'Кредит от СберБанка',
    installments: 'Заплатить по частям'
  })[pm.type] || '';
}

/* Ответа ЮKassa ждём не дольше 20 с: без предела зависший API держал бы
   покупателя на «Оформляем заказ» минутами. */
const PAY_TIMEOUT_MS = 20000;

function postPaymentOnce(body, idempotenceKey) {
  return fetch('https://api.yookassa.ru/v3/payments', {
    method: 'POST',
    headers: {
      Authorization: authHeader(),
      'Content-Type': 'application/json',
      'Idempotence-Key': idempotenceKey
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(PAY_TIMEOUT_MS)
  });
}

function payUnavailable(cause) {
  const err = new Error('ЮKassa не ответила. Попробуйте ещё раз через минуту.');
  err.status = 502;
  err.code = 'YOOKASSA_UNAVAILABLE';
  err.userSafe = true;
  err.detail = String((cause && (cause.name + ': ' + cause.message)) || cause || '');
  return err;
}

/* Сеть оборвалась — повторяем один раз с ТЕМ ЖЕ ключом: если первый запрос
   до ЮKassa всё-таки дошёл, она вернёт уже созданный платёж, а не заведёт
   второй. Тайм-аут не повторяем — покупатель и так ждал 20 секунд. */
async function postPayment(body, idempotenceKey) {
  try {
    return await postPaymentOnce(body, idempotenceKey);
  } catch (e) {
    const timeout = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    console.warn('ЮKassa: запрос платежа не прошёл —', (e && e.name) || '', (e && e.message) || e);
    if (timeout) throw payUnavailable(e);
  }
  await new Promise((r) => setTimeout(r, 700));
  try {
    return await postPaymentOnce(body, idempotenceKey);
  } catch (e) {
    throw payUnavailable(e);
  }
}

async function createPayment({
  amount,
  description,
  orderNum,
  returnUrl,
  metadata,
  email,
  phone,
  items,
  discount,
  ship,
  method,
  idemKey
}) {
  if (!configured()) {
    const err = new Error('ЮKassa не настроена: укажите YOOKASSA_SHOP_ID и YOOKASSA_SECRET в .env');
    err.status = 503;
    err.code = 'YOOKASSA_NOT_CONFIGURED';
    throw err;
  }

  const value = moneyStr(amount);
  if (!(parseFloat(value) >= 1)) {
    const err = new Error('Сумма оплаты слишком маленькая');
    err.status = 400;
    throw err;
  }

  /* ЮKassa принимает только публичный https-адрес возврата: с localhost или
     http она отвечает «Недопустимое значение параметра» без указания поля. */
  const ret = String(returnUrl || '').trim();
  let retOk = false;
  try {
    const u = new URL(ret);
    retOk = u.protocol === 'https:' && u.hostname.includes('.') &&
      !/^(localhost|127\.|0\.0\.0\.0|192\.168\.|10\.)/i.test(u.hostname);
  } catch (_) { retOk = false; }
  if (!retOk) {
    const err = new Error(
      'Онлайн-оплата работает только на боевом домене по https. ' +
      `Сейчас сайт открыт как ${ret || 'без адреса'} — ЮKassa такой адрес возврата не принимает.`
    );
    err.status = 400;
    err.code = 'RETURN_URL_NOT_PUBLIC';
    throw err;
  }

  const body = {
    amount: { value, currency: 'RUB' },
    capture: true,
    confirmation: {
      type: 'redirect',
      return_url: ret
    },
    description: String(description || `Заказ №${orderNum}`).slice(0, 128),
    metadata: Object.assign({ orderNum: String(orderNum) }, metadata || {})
  };
  const pmType = payMethodType(method);
  if (pmType) body.payment_method_data = { type: pmType };

  const receipt = receiptEnabled()
    ? buildReceipt({ email, phone, items, discount, ship, amount: parseFloat(value) })
    : null;
  if (receipt) body.receipt = receipt;

  /* Ключ идемпотентности — от заказа и попытки (orders.js), а не случайный:
     повтор того же запроса вернёт тот же платёж. Тело запроса с другим
     набором полей (без чека, без способа) — уже другой запрос, и ключ у него
     свой: ЮKassa отвергает старый ключ с новым телом. */
  const idemBase = String(idemKey || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 56) || randomUUID();
  const keyFor = () => idemBase + (body.payment_method_data ? '' : '-m') + (body.receipt ? '' : '-r');
  let res = await postPayment(body, keyFor());
  let data = await res.json().catch(() => ({}));

  /* Тестовый магазин без 54-ФЗ иногда отклоняет чек — повторяем без него. */
  if (!res.ok && body.receipt && receiptRejected(data)) {
    delete body.receipt;
    res = await postPayment(body, keyFor());
    data = await res.json().catch(() => ({}));
  }

  /* Выбранный способ не подключён в магазине (или ЮKassa не принимает его
     для такого платежа) — покупателю не ошибка, а общая страница ЮKassa:
     там он выберет любой доступный способ. Пара «магазин + ключ» не подошла
     — повтор не поможет, её разбираем ниже. */
  if (!res.ok && body.payment_method_data && res.status !== 401 &&
      !(data && data.code === 'invalid_credentials')) {
    console.warn('ЮKassa не приняла способ', body.payment_method_data.type, '— открываем общую страницу:',
      (data && (data.description || data.code)) || res.status);
    delete body.payment_method_data;
    res = await postPayment(body, keyFor());
    data = await res.json().catch(() => ({}));
    if (!res.ok && body.receipt && receiptRejected(data)) {
      delete body.receipt;
      res = await postPayment(body, keyFor());
      data = await res.json().catch(() => ({}));
    }
  }

  if (!res.ok) {
    /* ЮKassa кладёт имя поля в parameter — без него описание ошибки бесполезно */
    const base = (data && data.description) || (data && data.message) || 'Ошибка ЮKassa';
    const param = data && data.parameter ? ` Поле: ${data.parameter}.` : '';

    /* invalid_credentials означает ровно одно: пара «магазин + ключ» не
       подошла. Владельцу нужен не английский текст от ЮKassa, а что
       именно проверить, поэтому называем три причины по порядку
       вероятности. Оплата в этот момент не работает у всех. */
    if (data && data.code === 'invalid_credentials') {
      const why = [
        'Чаще всего переменные поменяли, а сайт не перезапустили: значения читаются один раз при старте, и в памяти остаются старые.',
        'Ключ должен быть от того же магазина, что и YOOKASSA_SHOP_ID: тестовый ключ к боевому магазину (и наоборот) не подходит.'
          + (secretIsTest() ? ' Сейчас ключ тестовый — значит и id магазина должен быть тестовым.' : ''),
        'Ключ мог быть перевыпущен в личном кабинете ЮKassa: старый после этого перестаёт работать.',
        credsLookDirty() ? 'В YOOKASSA_SHOP_ID или YOOKASSA_SECRET попали лишние пробелы или кавычки.' : ''
      ].filter(Boolean).join(' ');
      const err = new Error(
        'ЮKassa не приняла пару «магазин + ключ» — оплата сейчас не проходит ни у кого. ' + why +
        ' Проверьте: ЮKassa → Настройки → Магазин и API-ключ, затем впишите значения в переменные окружения и перезапустите сайт.'
      );
      err.status = 502;
      err.code = 'YOOKASSA_BAD_CREDENTIALS';
      err.details = data;
      console.error('ЮKassa: магазин или ключ не подошли.',
        'тестовый ключ:', secretIsTest(), '· лишние символы:', credsLookDirty());
      throw err;
    }
    /* самая частая причина: магазин с 54-ФЗ, а чек собрать не из чего */
    const hint = (data && data.parameter === 'receipt' && !receipt)
      ? ' Магазин требует чек, а у заказа нет email или телефона покупателя — заполните их на шаге «Получение».'
      : '';
    /* description от ЮKassa английский («Invalid receipt…»): на экран —
       русская фраза, сам ответ ЮKassa — в console.error ниже (он уходит
       владельцу в Telegram через error-report). */
    const err = new Error(hint
      ? 'Для оплаты нужен email или телефон покупателя — заполните их на шаге «Получение».'
      : 'ЮKassa не приняла платёж. Попробуйте ещё раз через минуту.');
    err.detail = base + param;
    /* без email/телефона чинит сам покупатель — это 4xx, его текст дойдёт до экрана */
    err.status = hint ? 400 : 502;
    /* «через минуту» — честнее общего «через несколько часов» (index.js) */
    err.userSafe = true;
    err.details = data;
    console.error('ЮKassa отклонила платёж:', JSON.stringify(data));
    throw err;
  }
  return data;
}

async function getPayment(paymentId) {
  if (!configured() || !paymentId) return null;
  /* Тайм-аут: без него зависший API держал бы минутный обход оплат часами. */
  const res = await fetch(`https://api.yookassa.ru/v3/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: authHeader() },
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) return null;
  return res.json();
}

/* Как getPayment, но отличает «такого платежа нет» (404) от «ЮKassa не
   ответила» (сеть, тайм-аут, 5xx). Обходу оплат это важно: один битый
   платёж не должен выглядеть как недоступная ЮKassa и стопорить проверку
   остальных. state: 'ok' | 'not_found' | 'unavailable'. */
async function lookupPayment(paymentId) {
  if (!configured() || !paymentId) return { state: 'unavailable', payment: null };
  try {
    const res = await fetch(`https://api.yookassa.ru/v3/payments/${encodeURIComponent(paymentId)}`, {
      headers: { Authorization: authHeader() },
      signal: AbortSignal.timeout(10000)
    });
    if (res.ok) return { state: 'ok', payment: await res.json() };
    if (res.status === 404) return { state: 'not_found', payment: null };
    return { state: 'unavailable', payment: null };
  } catch (_) {
    return { state: 'unavailable', payment: null };
  }
}

async function cancelPayment(paymentId) {
  if (!configured() || !paymentId) return null;
  try {
    const res = await fetch(`https://api.yookassa.ru/v3/payments/${encodeURIComponent(paymentId)}/cancel`, {
      method: 'POST',
      headers: {
        Authorization: authHeader(),
        'Idempotence-Key': randomUUID(),
        'Content-Type': 'application/json'
      },
      body: '{}',
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) return null;
    return res.json();
  } catch (_) {
    return null;
  }
}

module.exports = {
  configured,
  createPayment,
  payMethodType,
  paidWithLabel,
  getPayment,
  lookupPayment,
  cancelPayment,
  moneyStr,
  receiptPhone,
  buildReceipt
};
