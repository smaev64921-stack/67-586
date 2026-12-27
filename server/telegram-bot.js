/**
 * Telegram-бот Luxe Canvas
 * — покупатель: карточка заказа (одна на заказ). Со звуком — когда заказ
 *   отправили, отменили, оформили возврат и когда он приехал; прочее —
 *   тихой правкой. «Мои заказы», поддержка (переписка с оператором, с фото).
 * — админ: сводка в меню, заказы с кнопками (статус, трек), обращения
 *   в поддержку, новые отзывы, заканчивающиеся размеры, список админов.
 * Привязка Telegram к аккаунту — только по подписанной ссылке с сайта.
 */
const fs = require('fs');

const path = require('path');
const { resolvePublicUrl, isValidPublicHttps } = require('./public-url');
const {
  claimOwner, getOwnerChatIds, isOwnerChat, addOwner, removeOwner, ownerNames, rememberOwnerName
} = require('./tg-owner');
const { findChatForOrder } = require('./tg-users');
const { DATA_DIR } = require('./db');
const { readJson, writeJsonAtomic } = require('./json-file');

const tgApi = require('./tg-api');
const orderQueue = require('./tg-order-queue');

const TOKEN = () => String(
  process.env.TELEGRAM_BOT_TOKEN ||
  process.env.BOT_TOKEN ||
  process.env.API_TOKEN ||
  ''
).trim();
const DISABLED = () =>
  process.env.TELEGRAM_DISABLED === '1' ||
  process.env.TELEGRAM_DISABLED === 'true';

const SHOP_URL = () => resolvePublicUrl(process.env.PORT || 3000);
const MSGS_FILE = path.join(DATA_DIR, 'tg-shop-msgs.json');
const ORDER_MSGS_FILE = path.join(DATA_DIR, 'tg-order-msgs.json');
const OWNER_ORDER_MSGS_FILE = path.join(DATA_DIR, 'tg-owner-order-msgs.json');
const DELIVERED_FILE = path.join(DATA_DIR, 'tg-delivered.json');
const OWNER_NOTIFIED_FILE = path.join(DATA_DIR, 'tg-owner-notified.json');
const AWAIT_FILE = path.join(DATA_DIR, 'tg-await.json');
const SUPPORT_FILE = path.join(DATA_DIR, 'tg-support.json');

/** Чат поддержки из настроек. Обращения получает он и все админы бота. */
const SUPPORT_OPERATOR_CHAT = () =>
  String(process.env.TELEGRAM_SUPPORT_CHAT_ID || '8133757512').trim();

/* Секрет вебхука. Раньше при пустой переменной он падал на JWT_SECRET и
   дальше на литерал 'luxe-canvas-tg' — строку из открытого кода, по
   которой любой мог слать боту поддельные апдейты от имени владельца.
   Теперь либо свой сильный секрет из переменной, либо выведенный из
   секрета сервера. Он же уходит в setWebhook, так что Telegram и
   проверка всегда согласны. */
const { derive: deriveSecret, strong: strongSecret } = require('./secrets');

const WEBHOOK_SECRET = () => {
  const env = String(process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
  /* Telegram принимает в secret_token только A-Z a-z 0-9 _ - */
  if (strongSecret(env) && /^[A-Za-z0-9_-]{32,256}$/.test(env)) return env;
  return deriveSecret('telegram-webhook').slice(0, 64);
};

const STATUS_CODE = {
  p: 'Ожидает оплаты',
  w: 'В обработке',
  e: 'Едет',
  d: 'Доставлен',
  c: 'Отменён',
  r: 'Возврат'
};

let BOT_USERNAME = '';

function api(method, body) {
  const token = TOKEN();
  if (!token) return Promise.reject(new Error('TELEGRAM_BOT_TOKEN missing'));
  return fetch(tgApi.botUrl(token, method), {
    method: 'POST',
    headers: tgApi.headers({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body || {}),
    signal: tgApi.timeout(method)
  }).then(async (r) => {
    const data = await r.json().catch(() => ({}));
    if (!data.ok) {
      throw Object.assign(new Error(data.description || `Telegram ${method} failed`), { tg: data });
    }
    return data.result;
  }, (e) => { throw tgApi.netError(e); });
}

function shopHttps() {
  const shop = SHOP_URL();
  if (!isValidPublicHttps(shop)) return '';
  return shop.replace(/\/$/, '');
}

function money(n) {
  return `${Math.round(+n || 0).toLocaleString('ru-RU')} ₽`;
}

function escHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/* Цвет кнопки Bot API не поддерживает: InlineKeyboardButton не знает полей
   style/color и молча их выбрасывает. Раньше здесь проставлялся style —
   на кнопки это не влияло никак. Единственный способ выделить кнопку —
   эмодзи в начале подписи, поэтому оно есть у каждой. */
function urlBtn(text, url) {
  return { text, url };
}

function cbBtn(text, data) {
  return { text, callback_data: String(data).slice(0, 64) };
}

/* Файлы состояния бота (data/tg-*.json) — через json-file.js: пишутся
   целиком или никак, а испорченный файл откладывается копией <имя>.bad
   с сообщением в чат ошибок и дальше считается пустым. */
function loadJson(file, fallback) {
  const r = readJson(file, { hint: 'Бот считает его пустым; прежнее содержимое — в копии.' });
  return r.state === 'ok' ? r.data : fallback;
}
function saveJson(file, data) {
  writeJsonAtomic(file, data);
}

function getUiState(chatId) {
  const m = loadJson(MSGS_FILE, {});
  const v = m[String(chatId)];
  if (v == null) return { messageId: null, extras: [] };
  if (typeof v === 'number') return { messageId: v, extras: [] };
  return {
    messageId: v.messageId || null,
    extras: Array.isArray(v.extras) ? v.extras.filter(Boolean) : []
  };
}
function saveUiState(chatId, state) {
  const m = loadJson(MSGS_FILE, {});
  const messageId = state && state.messageId ? Number(state.messageId) : null;
  const extras = [...new Set((state && state.extras) || [])]
    .map((x) => Number(x))
    .filter((id) => id && (!messageId || +id !== +messageId));
  if (!messageId && !extras.length) delete m[String(chatId)];
  else m[String(chatId)] = { messageId, extras };
  saveJson(MSGS_FILE, m);
}
function getMainMsgId(chatId) {
  return getUiState(chatId).messageId || null;
}
function setMainMsgId(chatId, messageId) {
  const st = getUiState(chatId);
  const extras = st.extras.slice();
  if (st.messageId && +st.messageId !== +messageId) extras.push(st.messageId);
  saveUiState(chatId, { messageId, extras });
}
function addExtraMsgId(chatId, messageId) {
  if (!messageId) return;
  const st = getUiState(chatId);
  if (st.messageId && +st.messageId === +messageId) return;
  saveUiState(chatId, {
    messageId: st.messageId,
    extras: st.extras.concat(Number(messageId))
  });
}
function clearMainMsgId(chatId) {
  const m = loadJson(MSGS_FILE, {});
  delete m[String(chatId)];
  saveJson(MSGS_FILE, m);
}
function allTrackedOrderMsgIds(chatId) {
  const ids = new Set();
  const customer = loadJson(ORDER_MSGS_FILE, {})[String(chatId)] || {};
  if (customer && typeof customer === 'object') {
    for (const v of Object.values(customer)) {
      if (v && typeof v !== 'object') ids.add(Number(v));
    }
  }
  const ownerStore = loadJson(OWNER_ORDER_MSGS_FILE, {});
  const ownerByChat = ownerStore[String(chatId)];
  if (ownerByChat && typeof ownerByChat === 'object') {
    for (const v of Object.values(ownerByChat)) {
      if (v && typeof v !== 'object') ids.add(Number(v));
    }
  }
  return ids;
}

async function sweepStaleUi(chatId, keepId) {
  const st = getUiState(chatId);
  const keep = keepId || st.messageId;
  const protectedIds = allTrackedOrderMsgIds(chatId);
  const kill = [...st.extras, st.messageId].filter((id) => {
    if (!id) return false;
    if (keep && +id === +keep) return false;
    if (protectedIds.has(Number(id))) return false;
    return true;
  });
  for (const id of [...new Set(kill)]) {
    await safeDelete(chatId, id);
  }
  saveUiState(chatId, { messageId: keep || null, extras: [] });
}

function getOrderMsgId(chatId, orderNum) {
  const m = loadJson(ORDER_MSGS_FILE, {});
  return (m[String(chatId)] || {})[String(orderNum)] || null;
}
function setOrderMsgId(chatId, orderNum, messageId) {
  const m = loadJson(ORDER_MSGS_FILE, {});
  const key = String(chatId);
  if (!m[key]) m[key] = {};
  m[key][String(orderNum)] = messageId;
  saveJson(ORDER_MSGS_FILE, m);
}

function getOwnerOrderMsgId(chatId, orderNum) {
  const m = loadJson(OWNER_ORDER_MSGS_FILE, {});
  const byChat = m[String(chatId)];
  if (byChat && typeof byChat === 'object') return byChat[String(orderNum)] || null;
  /* старый формат: { orderNum: messageId } */
  if (m[String(orderNum)] && typeof m[String(orderNum)] !== 'object') {
    return m[String(orderNum)] || null;
  }
  return null;
}
function setOwnerOrderMsgId(chatId, orderNum, messageId) {
  const m = loadJson(OWNER_ORDER_MSGS_FILE, {});
  const key = String(chatId);
  if (!m[key] || typeof m[key] !== 'object') m[key] = {};
  m[key][String(orderNum)] = messageId;
  saveJson(OWNER_ORDER_MSGS_FILE, m);
}

function wasDeliveredPushed(orderNum) {
  return !!loadJson(DELIVERED_FILE, {})[String(orderNum)];
}
function markDeliveredPushed(orderNum) {
  const m = loadJson(DELIVERED_FILE, {});
  m[String(orderNum)] = new Date().toISOString();
  saveJson(DELIVERED_FILE, m);
}

/* Кому из админов карточка заказа уже ушла: { номер: { чат: время } }.
   Отметка ставится только после удачной отправки в этот чат. До 27.12.2026
   писали просто { номер: время } — один раз на всех, при любом исходе; такие
   заказы считаем известными всем. Без chatId — знает ли хоть кто-то. */
function wasOwnerNotified(orderNum, chatId) {
  const v = loadJson(OWNER_NOTIFIED_FILE, {})[String(orderNum)];
  if (!v || typeof v !== 'object' || chatId == null) return !!v;
  return !!v[String(chatId)];
}
function markOwnerNotified(orderNum, chatId) {
  const m = loadJson(OWNER_NOTIFIED_FILE, {});
  const key = String(orderNum);
  if (m[key] && typeof m[key] !== 'object') return;
  m[key] = Object.assign({}, m[key], { [String(chatId)]: new Date().toISOString() });
  saveJson(OWNER_NOTIFIED_FILE, m);
}

function getAwait(chatId) {
  return loadJson(AWAIT_FILE, {})[String(chatId)] || null;
}
function setAwait(chatId, data) {
  const m = loadJson(AWAIT_FILE, {});
  if (data) m[String(chatId)] = data;
  else delete m[String(chatId)];
  saveJson(AWAIT_FILE, m);
}

/* ===================== ПОДДЕРЖКА (оператор) ===================== */

function loadSupportMap() {
  return loadJson(SUPPORT_FILE, {});
}
function saveSupportMap(m) {
  saveJson(SUPPORT_FILE, m);
}
function getSupport(userChatId) {
  const s = loadSupportMap()[String(userChatId)] || null;
  /* обращения, открытые до обновления бота, хранили только тексты */
  if (s && !Array.isArray(s.pending)) {
    s.pending = (Array.isArray(s.pendingTexts) ? s.pendingTexts : []).map((t) => ({ t: 'text', text: String(t) }));
  }
  return s;
}

function setSupport(userChatId, data) {
  const m = loadSupportMap();
  if (data) m[String(userChatId)] = data;
  else delete m[String(userChatId)];
  saveSupportMap(m);
}
function findActiveSupportForOperator(opChatId) {
  const m = loadSupportMap();
  const id = String(opChatId);
  for (const s of Object.values(m)) {
    if (s && s.status === 'active' && String(s.operatorChatId) === id) return s;
  }
  return null;
}
/* Кто отвечает покупателям: все админы бота и чат из TELEGRAM_SUPPORT_CHAT_ID.
   Обращение приходит каждому, ведёт тот, кто первым нажал «Открыть диалог»,
   — у остальных карточка исчезает. Раньше запрос видел один чат из настроек. */
function supportOperatorChats() {
  const ids = [SUPPORT_OPERATOR_CHAT(), ...getOwnerChatIds()]
    .map(String)
    .filter((x) => /^-?\d+$/.test(x));
  return [...new Set(ids)];
}
function isSupportOperator(chatId) {
  return supportOperatorChats().includes(String(chatId));
}

/* Вложения. Раньше бот читал только текст: фото без подписи он удалял и
   показывал меню — а заодно молча снимал обращение. Показать брак было нельзя. */
const MEDIA_KINDS = [
  'photo', 'video', 'document', 'audio', 'voice', 'animation', 'sticker', 'video_note',
  'contact', 'venue', 'location'
];
const MEDIA_NAMES = {
  photo: 'фото', video: 'видео', document: 'файл', audio: 'аудио', voice: 'голосовое',
  animation: 'GIF', sticker: 'стикер', video_note: 'видеосообщение',
  contact: 'контакт', venue: 'место', location: 'геопозицию'
};
const CAPTION_KINDS = ['photo', 'video', 'document', 'audio', 'voice', 'animation'];
function msgMedia(msg) {
  return MEDIA_KINDS.find((k) => msg && msg[k]) || '';
}
/** Подпись бывает не у всех вложений: у стикера, «кружка», контакта и точки на карте её нет. */
function mediaTakesCaption(kind) {
  return CAPTION_KINDS.includes(kind);
}

function supportFirstName(session) {
  return String((session && session.fromName) || 'Покупатель').trim().split(/\s+/)[0] || 'Покупатель';
}

/**
 * Передать сообщение другой стороне: текст — с подписью «Кто:», вложение —
 * копией (без «Переслано от»), и подпись к нему тоже начинается с «Кто:».
 */
async function relaySupportMessage(fromChatId, msg, toChatId, who, opts = {}) {
  const kind = msgMedia(msg);
  const edited = opts.edited ? ' <i>(исправлено)</i>' : '';
  if (!kind) {
    const text = String(msg.text || '').trim();
    if (!text) return null;
    return sendWithMarkupFallback(toChatId, {
      text: `<b>${escHtml(who)}:</b>${edited}\n${escHtml(text.slice(0, 3800))}`
    });
  }
  const body = { chat_id: toChatId, from_chat_id: fromChatId, message_id: msg.message_id };
  if (mediaTakesCaption(kind)) {
    const cap = String(msg.caption || '').trim();
    body.caption = `<b>${escHtml(who)}:</b>${edited}` + (cap ? ' ' + escHtml(cap.slice(0, 900)) : '');
    body.parse_mode = 'HTML';
  }
  try {
    return await api('copyMessage', body);
  } catch (e) {
    console.warn('TG support copy:', e.message);
    return sendWithMarkupFallback(toChatId, {
      text: `<b>${escHtml(who)}:</b> прислал(а) ${MEDIA_NAMES[kind] || 'вложение'}, но переслать его не вышло.`
    }).catch(() => null);
  }
}

/** Кто пишет: аккаунт и последний заказ — оператору проще ответить «где мой заказ». */
function supportBuyerInfo(userChatId) {
  try {
    const { getLink } = require('./tg-users');
    const link = getLink(userChatId);
    if (!link || !link.userId) return 'Telegram не подключён к аккаунту на сайте';
    const email = /@(phone|google|device)\.luxecanvas$/i.test(String(link.email || '')) ? '' : String(link.email || '');
    const parts = [email || `аккаунт №${link.userId}`];
    const orders = ordersForChat(userChatId).filter(isConfirmedOrder);
    if (orders.length) {
      const o = orders.find((x) => !/доставлен|отмен|возврат/i.test(String(x.status || ''))) || orders[0];
      parts.push(`заказ №${o.num} — ${String(o.status || '—').toLowerCase()}`);
    } else {
      parts.push('оплаченных заказов нет');
    }
    return parts.join(' · ');
  } catch (_) {
    return '';
  }
}

function supportRequestText(session) {
  const items = Array.isArray(session.pending) ? session.pending : [];
  const texts = items.filter((x) => x && x.t === 'text');
  const media = items.filter((x) => x && x.t === 'copy').length;
  const lines = [
    '🆘 <b>Обращение в поддержку</b>',
    escHtml(session.fromName || 'Покупатель') + (session.fromUsername ? ` · @${escHtml(session.fromUsername)}` : '')
  ];
  const info = supportBuyerInfo(session.userChatId);
  if (info) lines.push(escHtml(info));
  lines.push('');
  if (texts.length) lines.push(`<b>Вопрос:</b> ${escHtml(String(texts[0].text || '').slice(0, 500))}`);
  const extra = [
    texts.length > 1 ? `ещё сообщений: ${texts.length - 1}` : '',
    media ? `вложений: ${media}` : ''
  ].filter(Boolean).join(' · ');
  if (extra) lines.push(`<i>${extra}</i>`);
  if (!items.length) lines.push('<i>Покупатель пишет вопрос…</i>');
  lines.push('', supportOperatorChats().length > 1
    ? 'Нажмите «Открыть диалог», чтобы ответить. У остальных админов карточка исчезнет.'
    : 'Нажмите «Открыть диалог», чтобы ответить.');
  return lines.join('\n');
}
function supportRequestMarkup(userChatId) {
  return { inline_keyboard: [[cbBtn('✅ Открыть диалог', `sup:open:${userChatId}`)]] };
}

async function refreshSupportRequestCards(session) {
  for (const [cid, mid] of Object.entries(session.notifyMsgIds || {})) {
    try {
      await api('editMessageText', {
        chat_id: cid,
        message_id: mid,
        text: supportRequestText(session),
        parse_mode: 'HTML',
        reply_markup: supportRequestMarkup(session.userChatId)
      });
    } catch (_) {}
  }
}

/** Экран поддержки у покупателя — одно сообщение бота. */
function supportScreenText(session) {
  if (session.status === 'active') {
    return '💬 <b>Поддержка</b>\n\nОператор на связи — пишите сюда, можно с фото.';
  }
  return (session.pending || []).length
    ? '💬 <b>Поддержка</b>\n\n✅ Передали оператору. Ответ придёт сюда — можно дописать подробности или прислать фото.'
    : '💬 <b>Поддержка</b>\n\nНапишите вопрос одним или несколькими сообщениями — можно с фото. Оператор ответит здесь.';
}
function supportScreenMarkup(session) {
  if (session.status === 'active') return { inline_keyboard: [] };
  return {
    inline_keyboard: [
      [cbBtn('❌ Отменить обращение', 'sup:cancel')],
      [cbBtn('🏠 Меню', 'home')]
    ]
  };
}

/** bump — экран уезжает вниз, под сообщения покупателя (новое, старое убираем). */
async function showSupportScreen(chatId, session, opts = {}) {
  const payload = { text: supportScreenText(session), reply_markup: supportScreenMarkup(session) };
  let id = null;
  if (opts.bump) {
    const sent = await sendWithMarkupFallback(chatId, { ...payload, silent: true }).catch(() => null);
    id = sent && sent.message_id;
    if (id) {
      if (session.screenMsgId && +session.screenMsgId !== +id) await safeDelete(chatId, session.screenMsgId);
      setMainMsgId(chatId, id);
      await sweepStaleUi(chatId, id);
    }
  } else {
    id = await showScreen(chatId, payload, opts);
  }
  if (id) {
    session.screenMsgId = id;
    const cur = getSupport(chatId);
    if (cur && (cur.status === 'waiting' || cur.status === 'active')) {
      cur.screenMsgId = id;
      setSupport(chatId, cur);
    }
  }
  return id;
}

function supportItemFromMsg(msg) {
  const kind = msgMedia(msg);
  return kind
    ? { t: 'copy', id: msg.message_id, kind, caption: String(msg.caption || '') }
    : { t: 'text', id: msg.message_id, text: String(msg.text || '').trim().slice(0, 3500) };
}

/**
 * Покупатель нажал «Поддержка» (или согласился передать сообщение).
 * opts.pending — то, что он уже написал; opts.msgId/isMain — куда рисовать экран.
 */
async function startSupportRequest(chatId, from = {}, opts = {}) {
  if (isSupportOperator(chatId)) {
    await showScreen(chatId, {
      text: '💬 Вы отвечаете покупателям: их обращения приходят в этот чат карточкой «Обращение в поддержку».',
      reply_markup: welcomeMarkup(chatId)
    }, opts);
    return;
  }

  const add = Array.isArray(opts.pending) ? opts.pending.filter(Boolean) : [];
  const existing = getSupport(chatId);
  if (existing && (existing.status === 'waiting' || existing.status === 'active')) {
    if (add.length && existing.status === 'waiting') {
      existing.pending = existing.pending.concat(add).slice(0, 30);
      setSupport(chatId, existing);
      await refreshSupportRequestCards(existing);
    } else if (add.length && existing.operatorChatId) {
      for (const it of add) {
        const fake = it.t === 'copy'
          ? { message_id: it.id, [it.kind]: true, caption: it.caption }
          : { message_id: it.id, text: it.text };
        await relaySupportMessage(chatId, fake, existing.operatorChatId, supportFirstName(existing)).catch(() => {});
      }
    }
    await showSupportScreen(chatId, existing, add.length ? { bump: true } : opts);
    return;
  }

  const session = {
    status: 'waiting',
    userChatId: String(chatId),
    fromName: [from.first_name, from.last_name].filter(Boolean).join(' ').trim() || 'Покупатель',
    fromUsername: from.username || '',
    operatorChatId: null,
    pending: add.slice(0, 30),
    notifyMsgIds: {},
    screenMsgId: null,
    panelMsgId: null,
    createdAt: Date.now()
  };
  setSupport(chatId, session);
  await showSupportScreen(chatId, session, opts);

  let delivered = 0;
  for (const op of supportOperatorChats()) {
    try {
      const n = await sendWithMarkupFallback(op, {
        text: supportRequestText(session),
        reply_markup: supportRequestMarkup(chatId)
      });
      if (n && n.message_id) {
        session.notifyMsgIds[String(op)] = n.message_id;
        delivered += 1;
      }
    } catch (e) {
      console.warn('TG support notify', op, e.message);
    }
  }
  const cur = getSupport(chatId);
  if (cur) {
    cur.notifyMsgIds = session.notifyMsgIds;
    setSupport(chatId, cur);
  }
  if (!delivered) {
    setSupport(chatId, null);
    await showScreen(chatId, {
      text: '⚠️ Не получилось связаться с оператором. Попробуйте через несколько минут.',
      reply_markup: welcomeMarkup(chatId)
    }, { msgId: session.screenMsgId, isMain: true });
  }
}

/** Покупатель передумал, пока оператор ещё не открыл диалог. */
async function cancelSupportRequest(userChatId, opts = {}) {
  const session = getSupport(userChatId);
  if (!session || session.status !== 'waiting') return false;
  for (const [cid, mid] of Object.entries(session.notifyMsgIds || {})) {
    await safeDelete(cid, mid);
  }
  setSupport(userChatId, null);
  await showWelcome(userChatId, {}, opts);
  return true;
}

function supportPanelText(session) {
  const info = supportBuyerInfo(session.userChatId);
  return [
    '💬 <b>Диалог с покупателем</b>',
    escHtml(session.fromName || 'Покупатель') + (session.fromUsername ? ` · @${escHtml(session.fromUsername)}` : ''),
    info ? escHtml(info) : '',
    '',
    'Всё, что вы пишете в этот чат — текст, фото, файлы, — уходит покупателю. Закончили — «Завершить диалог».'
  ].filter((l, i) => l !== '' || i === 3).join('\n');
}

async function openSupportDialog(opChatId, userChatId) {
  const session = getSupport(userChatId);
  if (!session || (session.status !== 'waiting' && session.status !== 'active')) {
    return { ok: false, error: 'Обращение уже закрыто' };
  }
  if (session.status === 'active') {
    return {
      ok: false,
      error: String(session.operatorChatId) === String(opChatId)
        ? 'Диалог уже открыт — пишите сюда'
        : 'Этот диалог уже ведёт другой админ'
    };
  }
  /* Один открытый диалог на оператора. Раньше можно было открыть второй, и
     ответы уходили первому покупателю — не тому, кому писал оператор. */
  const busy = findActiveSupportForOperator(opChatId);
  if (busy && String(busy.userChatId) !== String(userChatId)) {
    return {
      ok: false,
      error: `Сначала завершите диалог с ${supportFirstName(busy)} — иначе ответы уйдут не тому человеку`
    };
  }

  for (const [cid, mid] of Object.entries(session.notifyMsgIds || {})) {
    await safeDelete(cid, mid);
  }
  session.notifyMsgIds = {};
  session.status = 'active';
  session.operatorChatId = String(opChatId);
  const pending = session.pending || [];
  session.pending = [];
  setSupport(userChatId, session);

  /* покупателю: экран без «Отменить» и заметное сообщение, что оператор на связи */
  if (session.screenMsgId) {
    try {
      await api('editMessageText', {
        chat_id: userChatId,
        message_id: session.screenMsgId,
        text: supportScreenText(session),
        parse_mode: 'HTML',
        reply_markup: supportScreenMarkup(session)
      });
    } catch (_) {}
  }
  await sendWithMarkupFallback(userChatId, { text: '👋 Оператор на связи — ответ будет здесь.' }).catch(() => {});

  /* оператору: кто это и всё, что покупатель уже написал */
  const panel = await sendWithMarkupFallback(opChatId, {
    text: supportPanelText(session),
    reply_markup: { inline_keyboard: [[cbBtn('🔚 Завершить диалог', `sup:close:${userChatId}`)]] }
  }).catch(() => null);
  const who = supportFirstName(session);
  for (const it of pending) {
    const fake = it.t === 'copy'
      ? { message_id: it.id, [it.kind]: true, caption: it.caption }
      : { message_id: it.id, text: it.text };
    await relaySupportMessage(userChatId, fake, opChatId, who).catch(() => {});
  }
  const cur = getSupport(userChatId);
  if (cur) {
    cur.panelMsgId = panel && panel.message_id;
    setSupport(userChatId, cur);
  }
  return { ok: true };
}

/* Переписка после закрытия остаётся у обоих. Раньше через 5 секунд бот
   стирал её целиком — вместе с адресом для возврата и ответами оператора. */
async function closeSupportDialog(userChatId) {
  const session = getSupport(userChatId);
  if (!session) return false;
  setSupport(userChatId, null);
  for (const [cid, mid] of Object.entries(session.notifyMsgIds || {})) {
    await safeDelete(cid, mid);
  }
  if (session.operatorChatId && session.panelMsgId) {
    try {
      await api('editMessageText', {
        chat_id: session.operatorChatId,
        message_id: session.panelMsgId,
        text: `✅ <b>Диалог завершён</b>\n${escHtml(session.fromName || 'Покупатель')}`,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [] }
      });
    } catch (_) {}
  }
  if (session.screenMsgId) await safeDelete(userChatId, session.screenMsgId);
  try {
    const note = await sendWithMarkupFallback(userChatId, {
      text: 'Диалог с поддержкой завершён. Если появятся вопросы — нажмите «Поддержка» в меню.',
      reply_markup: { inline_keyboard: [[cbBtn('🏠 Меню', 'home')]] },
      silent: true
    });
    if (note && note.message_id) setMainMsgId(userChatId, note.message_id);
  } catch (_) {}
  return true;
}

/** Сообщения покупателя, пока открыто обращение. */
async function handleSupportUserMessage(msg, opts = {}) {
  const chatId = msg.chat.id;
  const session = getSupport(chatId);
  if (!session || (session.status !== 'waiting' && session.status !== 'active')) return false;
  const kind = msgMedia(msg);
  const text = String(msg.text || '').trim();
  if (!kind && !text) return false;

  if (session.status === 'waiting') {
    if (opts.edited) return true;
    const first = !(session.pending || []).length;
    if (session.pending.length < 30) session.pending.push(supportItemFromMsg(msg));
    setSupport(chatId, session);
    await refreshSupportRequestCards(session);
    /* первое сообщение — подтверждаем: «передали оператору» */
    if (first) await showSupportScreen(chatId, session, { bump: true });
    return true;
  }

  if (!session.operatorChatId) return true;
  try {
    await relaySupportMessage(chatId, msg, session.operatorChatId, supportFirstName(session), opts);
  } catch (e) {
    console.warn('TG support relay→op:', e.message);
  }
  return true;
}

/** Сообщения оператора в открытом диалоге. */
async function handleSupportOperatorMessage(msg, opts = {}) {
  const chatId = msg.chat.id;
  if (!isSupportOperator(chatId)) return false;
  const session = findActiveSupportForOperator(chatId);
  if (!session) return false;
  const kind = msgMedia(msg);
  const text = String(msg.text || '').trim();
  if (!kind && !text) return false;
  try {
    await relaySupportMessage(chatId, msg, session.userChatId, 'Оператор', opts);
  } catch (e) {
    console.warn('TG support relay→user:', e.message);
  }
  return true;
}

/* Покупатель написал боту не через «Поддержку». Раньше бот удалял такое
   сообщение и показывал меню — вопрос пропадал, и никто его не видел.
   Теперь бот спрашивает, передать ли его оператору. */
const OFFER_TTL_MS = 30 * 60 * 1000;
async function offerSupport(chatId, msg) {
  let st = getAwait(chatId);
  if (!st || st.type !== 'sup_offer' || Date.now() - (st.at || 0) > OFFER_TTL_MS) {
    st = { type: 'sup_offer', items: [], at: Date.now(), msgId: st && st.type === 'sup_offer' ? st.msgId : null };
  }
  if (st.items.length < 20) st.items.push(supportItemFromMsg(msg));
  st.at = Date.now();
  const n = st.items.length;
  const sent = await sendWithMarkupFallback(chatId, {
    text: n > 1
      ? `Передать эти сообщения (${n}) оператору? Ответ придёт сюда.`
      : 'Передать это сообщение оператору? Ответ придёт сюда.',
    reply_markup: {
      inline_keyboard: [
        [cbBtn('✅ Да, передать', 'sup:offer')],
        [cbBtn('🏠 Меню', 'home')]
      ]
    },
    silent: true
  }).catch(() => null);
  const id = sent && sent.message_id;
  if (id) {
    if (st.msgId && +st.msgId !== +id) await safeDelete(chatId, st.msgId);
    st.msgId = id;
    setMainMsgId(chatId, id);
    await sweepStaleUi(chatId, id);
  }
  setAwait(chatId, st);
}

/**
 * Экран бота: нажали кнопку на главном сообщении — правим его; нажали на
 * уведомлении, карточке или старом сообщении — новый экран внизу чата, а
 * уведомление не трогаем (раньше «Написать нам» превращало «Заказ у вас» в меню).
 */
async function showScreen(chatId, payload, opts = {}) {
  if (opts.isMain && opts.msgId) return upsertMain(chatId, payload, opts.msgId);
  if (opts.msgId || opts.forceNew) {
    const sent = await sendWithMarkupFallback(chatId, payload).catch(() => null);
    const id = sent && sent.message_id;
    if (id) {
      setMainMsgId(chatId, id);
      await sweepStaleUi(chatId, id);
    }
    return id;
  }
  return upsertMain(chatId, payload);
}

async function safeDelete(chatId, messageId) {
  if (!messageId) return;
  try {
    await api('deleteMessage', { chat_id: chatId, message_id: messageId });
  } catch (_) {}
}

/** /start нельзя тереть сразу — на телефоне Telegram «закрывает» чат с ботом. */
const START_DELETE_MS = Math.max(5000, +(process.env.TG_START_DELETE_MS || 15000));

function scheduleDelete(chatId, messageId, delayMs) {
  if (!messageId) return;
  const wait = Math.max(0, +(delayMs || 0));
  const t = setTimeout(() => {
    safeDelete(chatId, messageId).catch(() => {});
  }, wait);
  if (typeof t.unref === 'function') t.unref();
}

/** Удалить сообщение пользователя /start позже (после ответа бота). */
function scheduleDeleteStart(chatId, messageId) {
  scheduleDelete(chatId, messageId, START_DELETE_MS);
}

/* Сколько живёт ссылка «Админка»: 15 минут, и вход по ней одноразовый
   (сжигает auth.redeemTgAdminToken). Раньше один код на чат продлевался на
   сутки при каждом показе меню и пускал сколько угодно раз — то есть
   бессрочно любого, кто видел адрес (история браузера, журналы, скриншот).
   Переменная может срок только сократить; не число — 15 минут (раньше
   мусор в ней давал NaN, и ссылка устаревала сразу). */
const ADMIN_LINK_TTL_MS = (() => {
  const min = +process.env.TG_ADMIN_LINK_TTL_MIN;
  return Math.min(15, Math.max(5, Number.isFinite(min) && min > 0 ? min : 15)) * 60 * 1000;
})();
/* Живых кодов на чат: у меню, списка и каждой карточки заказа — свой. */
const ADMIN_LINK_MAX_PER_CHAT = 30;

function adminCodesFile() {
  const path = require('path');
  const { DATA_DIR } = require('./db');
  return path.join(DATA_DIR, 'tg-admin-codes.json');
}

/**
 * Новый код при каждом показе ссылки. Старые живут до своего срока
 * (кнопки в недавних сообщениях работают), самые старые сверх
 * ADMIN_LINK_MAX_PER_CHAT выкидываем.
 */
function adminLinkCode(chatId) {
  const { issueTgAdminToken } = require('./auth');
  const file = adminCodesFile();
  /* Испорченный файл кодов — просто пустой: старые ссылки перестанут
     пускать, а это безопасная сторона. Копию .bad не делаем: в файле
     одноразовые ключи входа, хранить их дольше срока незачем. */
  let map = {};
  try { map = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (_) {}

  const now = Date.now();
  const id = String(chatId);
  const mine = [];
  for (const [k, v] of Object.entries(map)) {
    if (!v || now > (v.exp || 0)) { delete map[k]; continue; }
    if (String(v.chatId || '') === id) mine.push([k, +v.at || 0]);
  }
  mine.sort((a, b) => a[1] - b[1]);
  while (mine.length >= ADMIN_LINK_MAX_PER_CHAT) delete map[mine.shift()[0]];
  const code = require('crypto').randomBytes(16).toString('hex');

  map[code] = {
    token: issueTgAdminToken(id, ADMIN_LINK_TTL_MS),
    chatId: id,
    at: now,
    exp: now + ADMIN_LINK_TTL_MS
  };
  writeJsonAtomic(file, map, { space: 0 });
  return code;
}

/**
 * URL сайта из бота. Авто-вход админа — только по явному opts.go === 'admin'.
 * Раньше админ-токен подмешивался в ЛЮБУЮ ссылку владельца: кнопка «Сайт»
 * выкидывала его из личного аккаунта и открывала админку вместо магазина.
 */
function siteUrl(chatId, opts = {}) {
  const shop = shopHttps();
  if (!shop) {
    console.warn('TG siteUrl: нет валидного HTTPS PUBLIC_URL');
    return '';
  }
  const q = new URLSearchParams();
  let wantAdmin = opts.go === 'admin' && isOwnerChat(chatId);
  if (wantAdmin) {
    try {
      q.set('tg_admin', adminLinkCode(chatId));
    } catch (e) {
      console.error('TG siteUrl admin token:', e.message);
      wantAdmin = false;
      q.set('from', 'tg');
    }
  } else {
    q.set('from', 'tg');
  }

  let hash = '';
  if (wantAdmin) hash = '#admin';
  else if (opts.hash) hash = opts.hash.startsWith('#') ? opts.hash : '#' + opts.hash;

  const qs = q.toString();
  return qs ? `${shop}/?${qs}${hash}` : `${shop}/${hash || ''}`;
}

/** Настоящие заказы покупателя: оплаченные или принятые без онлайн-оплаты. */
function countOrdersForChat(chatId) {
  try {
    return ordersForChat(chatId).filter(isConfirmedOrder).length;
  } catch (_) {
    return 0;
  }
}

/** Статус по-человечески: «собираем», «в пути»… */
function statusHuman(status) {
  const s = String(status || '');
  if (/доставлен/i.test(s)) return 'получен';
  if (/едет|доставка/i.test(s)) return 'в пути';
  if (/обработ/i.test(s)) return 'собираем';
  if (/отмен/i.test(s)) return 'отменён';
  if (/возврат/i.test(s)) return 'возврат';
  if (/оплат/i.test(s)) return 'ждёт оплаты';
  return s.toLowerCase() || '—';
}

/** 1 заказ, 2 заказа, 5 заказов. */
function plural(n, one, few, many) {
  const t = Math.abs(+n || 0) % 100;
  const d = t % 10;
  if (t > 10 && t < 20) return many;
  if (d === 1) return one;
  if (d >= 2 && d <= 4) return few;
  return many;
}

function chatHasLinkedAccount(chatId) {
  try {
    const { getLink } = require('./tg-users');
    const link = getLink(chatId);
    return !!(link && link.userId);
  } catch (_) {
    return false;
  }
}

function etaText() {
  try {
    const { getCms } = require('./orders');
    return String((getCms().shipping && getCms().shipping.pickupDays) || '2–5 дней');
  } catch (_) {
    return '2–5 дней';
  }
}

function statusEmoji(status) {
  const s = String(status || '');
  if (/доставлен/i.test(s)) return '✅';
  if (/едет/i.test(s)) return '🚚';
  if (/отмен/i.test(s)) return '❌';
  if (/возврат/i.test(s)) return '↩️';
  if (/оплат/i.test(s)) return '💳';
  return '📦';
}

/* ---------- оформление уведомлений о заказе ----------
   Один голос во всех сообщениях магазина: заголовок — суть одной строкой,
   под ним человеческое пояснение, путь заказа, состав цитатой и итог.
   Один знак в заголовке, дальше — типографика: жирный, цитата, трек
   моноширинным (по нажатию копируется). Уведомление читают в шторке
   телефона, поэтому строки короткие, а суть — в первых словах. */
const ORDER_PATH = ['Оплачен', 'Собираем', 'В пути', 'Получен'];
/* 🎉 поверх сообщения. Telegram показывает эффекты только в личных чатах;
   не принял — sendWithMarkupFallback отправит то же самое без эффекта. */
const EFFECT_PARTY = '5046509860389126442';

function orderStage(status) {
  const s = String(status || '');
  if (/доставлен/i.test(s)) return 3;
  if (/едет|доставк/i.test(s)) return 2;
  if (/обработ/i.test(s)) return 1;
  return 0;
}

/** Путь заказа столбиком: пройдено — ✓, сейчас — ● жирным, впереди — ○. */
function orderPathText(status) {
  const k = orderStage(status);
  return ORDER_PATH.map((t, i) => {
    if (i < k) return `✓ ${t}`;
    if (i === k) return k === ORDER_PATH.length - 1 ? `✓ <b>${t}</b>` : `● <b>${t}</b>`;
    return `○ ${t}`;
  }).join('\n');
}

/** «7–10» → «7–10 дней», «21» → «21 день», «3» → «3 дня». */
function daysText(d) {
  const s = String(d || '7–10').trim();
  const n = +((s.match(/(\d+)\D*$/) || [0, 0])[1]);
  const t = n % 100;
  const w = t % 10 === 1 && t !== 11 ? 'день'
    : (t % 10 >= 2 && t % 10 <= 4 && (t < 10 || t >= 20) ? 'дня' : 'дней');
  return `${s} ${w}`;
}

/** Самый долгий срок пошива среди позиций «под заказ», или '' — их нет. */
function orderMadeDays(order) {
  const all = Array.isArray(order && order.items) ? order.items : [];
  let best = '';
  let top = -1;
  for (const i of all) {
    if (!i || !i.mto) continue;
    const d = String(i.days || '7–10');
    const n = +((d.match(/(\d+)\D*$/) || [0, 0])[1]);
    if (n > top) { top = n; best = d; }
  }
  return best;
}

/** Под заказ: срок пошива и мерки — по ним владелец отдаёт вещь в пошив. */
function madeLines(i) {
  if (!i || !i.mto) return '';
  const out = [`🧵 Под заказ · пошив ${escHtml(daysText(i.days))}`];
  const m = i.measure;
  if (m && typeof m === 'object') {
    out.push(`📏 Рост ${+m.height || '—'} · грудь ${+m.chest || '—'} · рукав ${+m.sleeve || '—'} см`);
    if (m.note) out.push(`✍️ ${escHtml(m.note)}`);
  }
  return '\n' + out.join('\n');
}

/** Состав цитатой: название жирным, под ним размер, цвет, количество и цена. */
function itemsQuote(order, { prices = true, max = 8 } = {}) {
  const all = Array.isArray(order && order.items) ? order.items : [];
  if (!all.length) return '';
  const rows = all.slice(0, max).map((i) => {
    const q = Math.max(1, +i.qty || 1);
    const meta = [i.size, i.colorName].filter(Boolean).map(escHtml).join(' · ');
    const tail = [q > 1 ? `${q} шт` : '', prices && +i.price ? money((+i.price || 0) * q) : '']
      .filter(Boolean).join(' — ');
    const second = [meta, tail].filter(Boolean).join(' · ');
    return `<b>${escHtml(i.name || 'Товар')}</b>` + (second ? `\n${second}` : '') + madeLines(i);
  });
  if (all.length > max) rows.push(`…и ещё ${all.length - max}`);
  return `<blockquote>${rows.join('\n')}</blockquote>`;
}

/** Страница СДЭК с этим треком — открывается сразу, без ввода номера. */
function cdekTrackUrl(track) {
  const t = String(track || '').trim();
  return t ? 'https://www.cdek.ru/ru/tracking?order_id=' + encodeURIComponent(t) : '';
}

/** Куда едет заказ — для покупателя: способ и адрес. */
function deliveryLines(order) {
  const where = formatOwnerWhere(order);
  const head = where.label === 'Курьером' ? '🚪 Курьер СДЭК до двери' : '📍 Пункт выдачи СДЭК';
  return [head, where.text && where.text !== '—' ? escHtml(where.text) : ''].filter(Boolean).join('\n');
}

/** Заголовок и пояснение для покупателя: [знак, заголовок, строка под ним]. */
function customerHeadline(order) {
  const s = String(order.status || '');
  const n = escHtml(order.num);
  const paid = String(order.payStatus || order.pay_status || '') === 'paid';
  const courier = formatOwnerWhere(order).label === 'Курьером';
  if (/доставлен/i.test(s)) return ['🖤', `Заказ №${n} у вас`, 'Спасибо, что выбрали Luxe Canvas. Носите с удовольствием.'];
  if (/едет|доставк/i.test(s)) {
    return ['🚚', `Заказ №${n} в пути`, courier
      ? 'Посылка едет к вам с курьером СДЭК.'
      : 'Посылка едет в пункт выдачи — отследить её можно по номеру ниже.'];
  }
  if (/отмен/i.test(s)) {
    return ['✖️', `Заказ №${n} отменён`, paid
      ? 'Деньги вернём тем же способом, каким вы платили, — в течение 10 дней; срок зачисления зависит от банка.'
      : 'Если это ошибка — оформите заказ заново, вещи ждут вас на сайте.'];
  }
  /* Как в правилах возврата на сайте: адрес пришлём, деньги — в течение 10 дней со дня заявки (ст. 26.1 ЗоЗПП) */
  if (/возврат/i.test(s)) {
    return ['↩️', `Возврат по заказу №${n}`,
      'Заявка на возврат принята. Пришлём адрес для отправки, а деньги вернём тем же способом, каким вы платили, — в течение 10 дней со дня заявки.'];
  }
  if (/обработ/i.test(s)) return ['📦', `Заказ №${n} принят`, 'Оплата прошла. Собираем посылку и скоро передадим её в СДЭК.'];
  return ['📦', `Заказ №${n}`, s ? `Статус: ${escHtml(s)}` : ''];
}

function ordersForChat(chatId) {
  try {
    const { getLink } = require('./tg-users');
    const { findById } = require('./auth');
    const { listOrdersForUser } = require('./orders');
    const link = getLink(chatId);
    /* Только заказы аккаунта. Старые привязки «по одной почте» заказов не
       показывают: почта заказа — то, что вписали руками (аудит 2026-12-09). */
    if (link && link.userId) {
      const user = findById(link.userId);
      if (user) return listOrdersForUser(user) || [];
    }
  } catch (_) {}
  return [];
}

function formatOrdersListText(orders) {
  if (!orders.length) {
    return '📦 <b>Заказов пока нет</b>\n\nКогда оформите заказ на сайте, он появится здесь, а статусы будут приходить в этот чат.';
  }
  const lines = ['📦 <b>Мои заказы</b>', ''];
  for (const o of orders.slice(0, 8)) {
    lines.push(`${statusEmoji(o.status)} <b>№${escHtml(o.num)}</b> · ${escHtml(statusHuman(o.status))} · ${money(o.price)}`);
  }
  if (orders.length > 8) lines.push('', `Ещё ${orders.length - 8} — на сайте`);
  lines.push('', 'Нажмите на заказ, чтобы открыть его.');
  return lines.join('\n');
}

function ordersListMarkup(orders, chatId) {
  const rows = [];
  for (const o of orders.slice(0, 6)) {
    const label = `${statusEmoji(o.status)} №${o.num} · ${statusHuman(o.status)}`.slice(0, 40);
    rows.push([cbBtn(label, `ost:${o.num}`)]);
  }
  const url = siteUrl(chatId, { hash: 'orders' });
  if (url) rows.push([urlBtn('🌐 Все заказы на сайте', url)]);
  rows.push([cbBtn('🏠 Меню', 'home')]);
  return { inline_keyboard: rows };
}

/* Только настоящие заказы. Раньше в список попадали неоплаченные черновики. */
async function showMyOrders(chatId, opts = {}) {
  const orders = ordersForChat(chatId).filter(isConfirmedOrder);
  return showScreen(chatId, {
    text: formatOrdersListText(orders),
    reply_markup: ordersListMarkup(orders, chatId)
  }, opts);
}

/* Заказы для админа: что ждёт отправки (старые сверху — их пора
   отправлять), что в пути и последние закрытые. Неоплаченные черновики
   сюда не попадают: раньше список из 12 последних был забит ими. */
function ownerOrderGroups() {
  const { listAllOrders } = require('./orders');
  const all = (listAllOrders() || []).filter(isConfirmedOrder);
  const st = (o) => String(o.status || '');
  const wait = all.filter((o) => /обработ|ожидает/i.test(st(o))).reverse();
  const road = all.filter((o) => /едет|доставка/i.test(st(o)));
  const done = all.filter((o) => /доставлен|отмен|возврат/i.test(st(o))).slice(0, 5);
  return { wait, road, done };
}

function ownerOrderLine(o) {
  const guest = (o.guest && typeof o.guest === 'object') ? o.guest : {};
  const who = String(o.customerName || guest.name || 'Гость').trim().split(/\s+/).slice(0, 2).join(' ');
  return `${statusEmoji(o.status)} <b>№${escHtml(o.num)}</b> · ${money(o.price)} · ${escHtml(who)}`;
}

async function showOwnerOrders(chatId, opts = {}) {
  const { wait, road, done } = ownerOrderGroups();
  const lines = ['📋 <b>Заказы</b>'];
  const section = (title, list, max) => {
    if (!list.length) return;
    lines.push('', `<b>${title}</b> · ${list.length}`);
    for (const o of list.slice(0, max)) lines.push(ownerOrderLine(o));
    if (list.length > max) lines.push(`…и ещё ${list.length - max}`);
  };
  if (!wait.length && !road.length && !done.length) {
    lines.push('', 'Оплаченных заказов пока нет.');
  } else if (!wait.length) {
    lines.push('', '✅ Все оплаченные заказы отправлены.');
  }
  section('Ждут отправки', wait, 8);
  section('В пути', road, 8);
  section('Недавние', done, 5);
  const rows = [...wait, ...road, ...done].slice(0, 10).map((o) => [
    cbBtn(`${statusEmoji(o.status)} №${o.num} · ${money(o.price)}`.slice(0, 40), `oopen:${o.num}`)
  ]);
  const url = siteUrl(chatId, { go: 'admin' });
  if (url) rows.push([urlBtn('🛠 Все заказы в админке', url)]);
  rows.push([cbBtn('🏠 Меню', 'home')]);
  return showScreen(chatId, { text: lines.join('\n'), reply_markup: { inline_keyboard: rows } }, opts);
}

/** Незакрытый заказ покупателя одной строкой — для меню. */
function activeOrderLine(chatId) {
  const open = ordersForChat(chatId)
    .filter(isConfirmedOrder)
    .filter((o) => !/доставлен|отмен|возврат/i.test(String(o.status || '')));
  if (!open.length) return '';
  const o = open[0];
  const more = open.length > 1 ? ` · и ещё ${open.length - 1}` : '';
  return `${statusEmoji(o.status)} Заказ №${escHtml(o.num)} — ${escHtml(statusHuman(o.status))}${more}`;
}

/** Сводка для админа: что ждёт действий и сколько продали. */
function ownerStats() {
  const out = { wait: 0, road: 0, todayN: 0, todaySum: 0, weekN: 0, weekSum: 0, reviews: 0, support: 0 };
  try {
    const { db } = require('./db');
    const paid = "pay_status IN ('paid','manual')";
    const live = "status NOT IN ('Отменён','Возврат')";
    /* даты в базе — UTC; день считаем по Москве */
    const msk = "date(created_at, '+3 hours')";
    out.wait = db.prepare(`SELECT COUNT(*) n FROM orders WHERE ${paid} AND status = 'В обработке'`).get().n || 0;
    out.road = db.prepare(`SELECT COUNT(*) n FROM orders WHERE ${paid} AND status IN ('Едет','Доставка')`).get().n || 0;
    const t = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(price),0) s FROM orders WHERE ${paid} AND ${live} AND ${msk} = date('now','+3 hours')`).get();
    out.todayN = t.n || 0;
    out.todaySum = t.s || 0;
    const w = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(price),0) s FROM orders WHERE ${paid} AND ${live} AND ${msk} > date('now','+3 hours','-7 days')`).get();
    out.weekN = w.n || 0;
    out.weekSum = w.s || 0;
    try { out.reviews = db.prepare("SELECT COUNT(*) n FROM reviews WHERE status = 'new'").get().n || 0; } catch (_) {}
  } catch (e) {
    console.warn('TG owner stats:', e.message);
  }
  try {
    out.support = Object.values(loadSupportMap())
      .filter((s) => s && s.status === 'waiting' && (!Array.isArray(s.pending) || s.pending.length > 0))
      .length;
  } catch (_) {}
  return out;
}

function ownerWelcomeText(chatId) {
  const s = ownerStats();
  const lines = [
    '🛠 <b>Luxe Canvas · админ</b>',
    '',
    `📦 Ждут отправки: <b>${s.wait}</b>`,
    `🚚 В пути: <b>${s.road}</b>`,
    `💰 Сегодня: <b>${money(s.todaySum)}</b> · ${s.todayN} ${plural(s.todayN, 'заказ', 'заказа', 'заказов')}`,
    `📈 За 7 дней: <b>${money(s.weekSum)}</b> · ${s.weekN} ${plural(s.weekN, 'заказ', 'заказа', 'заказов')}`
  ];
  if (s.support) lines.push(`💬 Ждут ответа в поддержке: <b>${s.support}</b>`);
  if (s.reviews) lines.push(`⭐ Отзывы на проверке: <b>${s.reviews}</b>`);
  const dlg = findActiveSupportForOperator(chatId);
  if (dlg) {
    lines.push('', `💬 Открыт диалог: ${escHtml(dlg.fromName || 'покупатель')}. Всё, что вы пишете сюда, уходит покупателю.`);
  }
  return lines.join('\n');
}

function welcomeText(chatId) {
  if (chatId != null && isOwnerChat(chatId)) return ownerWelcomeText(chatId);
  const lines = ['👋 <b>Luxe Canvas</b>', ''];
  if (chatId != null && chatHasLinkedAccount(chatId)) {
    lines.push('🔔 Уведомления подключены: сюда приходят статусы заказов и трек-номер посылки.');
    const act = activeOrderLine(chatId);
    if (act) lines.push('', act);
  } else {
    lines.push('Здесь — статусы ваших заказов, трек-номер посылки и связь с поддержкой.');
    if (shopHttps()) {
      lines.push('', 'Чтобы уведомления приходили сюда, нажмите «Подключить уведомления»: на сайте войдите в аккаунт и нажмите «Подключить Telegram».');
    }
  }
  const sup = chatId != null ? getSupport(chatId) : null;
  if (sup && sup.status === 'active') lines.push('', '💬 Открыт диалог с оператором — пишите прямо сюда.');
  else if (sup && sup.status === 'waiting') lines.push('', '💬 Ваше обращение ждёт оператора — ответ придёт сюда.');
  return lines.join('\n');
}

function welcomeMarkup(chatId) {
  const rows = [];
  const url = siteUrl(chatId);
  const linked = chatHasLinkedAccount(chatId);

  if (isOwnerChat(chatId)) {
    rows.push([cbBtn('📋 Заказы', 'owner_orders')]);
    if (linked && countOrdersForChat(chatId) > 0) rows.push([cbBtn('📦 Мои заказы', 'my_orders')]);
    const dlg = findActiveSupportForOperator(chatId);
    if (dlg) rows.push([cbBtn('🔚 Завершить диалог с покупателем', `sup:close:${dlg.userChatId}`)]);
    rows.push([cbBtn('👥 Админы', 'admins')]);
    const site = [];
    const adminUrl = siteUrl(chatId, { go: 'admin' });
    if (url) site.push(urlBtn('🌐 Сайт', url));
    if (adminUrl) site.push(urlBtn('🛠 Админка', adminUrl));
    if (site.length) rows.push(site);
    else rows.push([cbBtn('⚠️ Сайт ещё не настроен', 'public_url_hint')]);
    return { inline_keyboard: rows };
  }

  if (linked) {
    if (countOrdersForChat(chatId) > 0) rows.push([cbBtn('📦 Мои заказы', 'my_orders')]);
  } else {
    /* Подключить уведомления можно только на сайте, войдя в аккаунт:
       оттуда бот получает подписанную ссылку на этот аккаунт. */
    const notif = siteUrl(chatId, { hash: 'notif' });
    if (notif) rows.push([urlBtn('🔔 Подключить уведомления', notif)]);
  }
  const sup = getSupport(chatId);
  if (sup && sup.status === 'waiting') rows.push([cbBtn('❌ Отменить обращение', 'sup:cancel')]);
  else if (!sup) rows.push([cbBtn('💬 Поддержка', 'support')]);
  if (url) rows.push([urlBtn('🌐 Сайт Luxe Canvas', url)]);
  if (linked) rows.push([cbBtn('🔕 Отключить уведомления', 'unlink')]);
  return { inline_keyboard: rows };
}

/** /support, поддержка, помощь — открыть диалог с оператором */
function isSupportCommand(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (/^\/(?:support|help|operator)(?:@\w+)?$/i.test(t)) return true;
  if (/^\/?поддержка(?:@\w+)?$/i.test(t)) return true;
  if (/^\/?помощь(?:@\w+)?$/i.test(t)) return true;
  if (/^\/?оператор(?:@\w+)?$/i.test(t)) return true;
  return false;
}

function displayPhone(phone) {
  try {
    const { formatPhoneDisplay, normalizePhone } = require('./sms');
    const n = normalizePhone(phone);
    if (n) return formatPhoneDisplay(n);
  } catch (_) {}
  return String(phone || '').trim() || '—';
}

function connectMarkup(chatId) {
  const rows = [];
  if (countOrdersForChat(chatId) > 0) rows.push([cbBtn('📦 Мои заказы', 'my_orders')]);
  const url = siteUrl(chatId);
  if (url) rows.push([urlBtn('🌐 Сайт Luxe Canvas', url)]);
  rows.push([cbBtn('🏠 Меню', 'home')]);
  return { inline_keyboard: rows };
}

/** Ссылка с сайта не подошла: старая (без подписи), чужая или устарела. */
async function showBadLink(chatId, reason) {
  const notif = siteUrl(chatId, { hash: 'notif' });
  const rows = [];
  if (notif) rows.push([urlBtn('🔔 Подключить уведомления', notif)]);
  rows.push([cbBtn('🏠 Меню', 'home')]);
  const text = reason === 'expired'
    ? '⌛ <b>Ссылка устарела</b>\n\nОна действует час. Откройте сайт и нажмите «Подключить Telegram» ещё раз.'
    : '⚠️ <b>Ссылка не подходит</b>\n\nОткройте сайт, войдите в аккаунт и нажмите «Подключить Telegram» — бот откроется с новой ссылкой.';
  return showScreen(chatId, { text, reply_markup: { inline_keyboard: rows } }, { forceNew: true });
}

/** Карточка заказа у покупателя — одна на заказ, правится при каждой смене статуса. */
function formatCustomerOrder(order) {
  const [icon, title, line] = customerHeadline(order);
  const status = String(order.status || '').trim();
  const closed = /отмен|возврат/i.test(status);
  const track = String(order.tracking || '').trim();
  const blocks = [[`${icon} <b>${title}</b>`, line].filter(Boolean).join('\n')];
  if (!closed) blocks.push(orderPathText(status));
  blocks.push([itemsQuote(order), `Итого <b>${money(order.price)}</b>`].filter(Boolean).join('\n'));
  if (!closed) {
    const info = [deliveryLines(order)];
    if (track) info.push(`Трек-номер: <code>${escHtml(track)}</code>`);
    else if (orderStage(status) < 3) {
      /* Вещь под заказ сначала шьют: срок пошива идёт до отправки */
      const made = orderMadeDays(order);
      info.push(made
        ? `Срок: пошив ${escHtml(daysText(made))}, затем доставка ${escHtml(etaText())}`
        : `Срок: ${escHtml(etaText())}`);
    }
    blocks.push(info.filter(Boolean).join('\n'));
  }
  return blocks.join('\n\n');
}

function customerOrderMarkup(order, chatId) {
  const rows = [];
  const closed = /отмен|возврат/i.test(String(order.status || ''));
  const track = cdekTrackUrl(order.tracking);
  if (track && !closed) rows.push([urlBtn('📦 Отследить посылку', track)]);
  const url = siteUrl(chatId, { hash: 'track/' + encodeURIComponent(String(order.num)) });
  if (url) rows.push([urlBtn('🌐 Заказ на сайте', url)]);
  if (closed) rows.push([cbBtn('💬 Поддержка', 'support')]);
  return { inline_keyboard: rows };
}

function customerOrderDetailMarkup(order, chatId) {
  const rows = customerOrderMarkup(order, chatId).inline_keyboard;
  rows.push([cbBtn('⬅️ К заказам', 'my_orders'), cbBtn('🏠 Меню', 'home')]);
  return { inline_keyboard: rows };
}

function ownerOrderTitle(order, isNew) {
  const status = String(order.status || '');
  const sum = money(order.price);
  if (/доставлен/i.test(status)) return `✅ <b>Заказ получен · ${sum}</b>`;
  if (/возврат/i.test(status)) return `↩️ <b>Возврат · ${sum}</b>`;
  if (/отмен/i.test(status)) return `❌ <b>Заказ отменён · ${sum}</b>`;
  if (/едет|доставк/i.test(status)) return `🚚 <b>Заказ в пути · ${sum}</b>`;
  if (!isNew && wasOwnerNotified(order.num)) return `📦 <b>Заказ в работе · ${sum}</b>`;
  return `🛍 <b>Новый заказ · ${sum}</b>`;
}

/** «Банковская карта · оплачен» — чем и в каком состоянии оплата. */
function ownerPayLine(order) {
  const pay = String(order.payStatus || order.pay_status || '');
  const how = String(order.payName || '').trim();
  const state = pay === 'paid' ? 'оплачен' : (pay === 'manual' ? 'без онлайн-оплаты' : 'ждёт оплаты');
  return [how ? escHtml(how) : '', state].filter(Boolean).join(' · ');
}

/** «Товары 2 090 ₽ · доставка 190 ₽ · скидка −200 ₽ (PROMO)». */
function ownerMoneyLine(order) {
  const parts = [];
  if (+order.goods) parts.push(`товары ${money(order.goods)}`);
  if (order.ship != null && order.ship !== '') parts.push(+order.ship ? `доставка ${money(order.ship)}` : 'доставка бесплатно');
  if (+order.discount) {
    parts.push(`скидка −${money(Math.abs(+order.discount))}${order.promoCode ? ` (${escHtml(order.promoCode)})` : ''}`);
  }
  const s = parts.join(' · ');
  return s ? s[0].toUpperCase() + s.slice(1) : '';
}

/* Куда везти. Способов два, и подпись обязана их различать: владелец,
   увидев «ПВЗ: ул. Ленина 5, кв. 12», отвезёт заказ не туда. */
function formatOwnerWhere(order) {
  const pvz = order.pvz || order.addr || '';
  const courier = String(order.shipMode || '') === 'courier'
    || (pvz && typeof pvz === 'object' && (pvz.mode === 'courier' || pvz.code === 'courier'));
  const label = courier ? 'Курьером' : 'ПВЗ';
  if (!pvz) return { label, text: '—' };
  if (typeof pvz === 'string') return { label, text: pvz };
  /* Адрес пункта — строкой из заказа: город в ней уже один раз
     («Кострома, ул. Советская, 1», а не «Кострома, городской округ
     Кострома, Кострома, ул. Советская, 1», когда адрес вписан руками). */
  const saved = typeof order.addr === 'string' ? order.addr.trim() : '';
  const text = courier
    ? [pvz.addr, pvz.addressComment && ('(' + pvz.addressComment + ')')].filter(Boolean).join(' ')
    : (saved || [pvz.city, pvz.addr].filter(Boolean).join(', ') || pvz.addr || '—');
  return { label, text: text || '—' };
}

/** Карточка заказа у админа: суть и деньги сверху, состав, покупатель, куда везти, статус.
    isNew — в этот чат она идёт впервые, даже если другие админы заказ уже видели. */
function formatOwnerOrder(order, { isNew = false } = {}) {
  const guest = (order.guest && typeof order.guest === 'object') ? order.guest : {};
  const who = order.customerName || guest.name || '—';
  const phone = order.phone || guest.phone || '';
  /* служебные адреса вида …@phone.luxecanvas — не почта, показывать незачем */
  const rawEmail = String(order.email || guest.email || '');
  const email = /@(phone|google|device)\.luxecanvas$/i.test(rawEmail) ? '' : rawEmail;
  const track = String(order.tracking || '').trim();
  const status = order.status || '—';
  const where = formatOwnerWhere(order);
  const head = [
    ownerOrderTitle(order, isNew),
    [`<code>№${escHtml(order.num)}</code>`, ownerPayLine(order), order.date ? escHtml(order.date) : '']
      .filter(Boolean).join(' · ')
  ].join('\n');
  const goods = [itemsQuote(order, { max: 12 }), ownerMoneyLine(order)].filter(Boolean).join('\n');
  const buyer = ['<b>Покупатель</b>', escHtml(who), phone ? escHtml(displayPhone(phone)) : '', email ? escHtml(email) : '']
    .filter(Boolean).join('\n');
  const dest = [`<b>${where.label === 'Курьером' ? 'Курьер до двери' : 'Пункт выдачи СДЭК'}</b>`, escHtml(where.text)].join('\n');
  const state = `${statusEmoji(status)} ${escHtml(status)} · трек ${track ? `<code>${escHtml(track)}</code>` : '—'}`;
  return [head, goods, buyer, dest, state].filter(Boolean).join('\n\n');
}

function ownerOrderMarkup(order, chatId) {
  const num = order.num;
  const status = String(order.status || '');
  const cancelled = /отмен/i.test(status);
  const returned = /возврат/i.test(status);
  const rows = [];
  /* Следующий шаг — одной кнопкой сверху: чаще всего админ жмёт именно его. */
  if (/обработ/i.test(status)) rows.push([cbBtn('🚚 Отправлен — в пути', `oset:${num}:e`)]);
  else if (/едет|доставка/i.test(status)) rows.push([cbBtn('✅ Доставлен', `oset:${num}:d`)]);
  if (!cancelled) {
    const row = [];
    if (!returned) {
      row.push(cbBtn(String(order.tracking || '').trim() ? '📍 Изменить трек' : '📍 Указать трек', `otrk:${num}`));
    }
    row.push(cbBtn('🔄 Статус', `osts:${num}`));
    rows.push(row);
  }
  const trackUrl = cdekTrackUrl(order.tracking);
  if (trackUrl && !cancelled) rows.push([urlBtn('📦 Отследить посылку', trackUrl)]);
  const url = siteUrl(chatId, { go: 'admin' });
  if (url) rows.push([urlBtn('🛠 Открыть в админке', url)]);
  return { inline_keyboard: rows };
}

function ownerStatusPickMarkup(order) {
  const num = order.num;
  const status = String(order.status || '');
  const late = /доставлен|возврат/i.test(status);
  const opts = [
    ['📦 В обработке', 'w'],
    ['🚚 В пути', 'e'],
    ['✅ Доставлен', 'd'],
    ['❌ Отменить заказ', 'c'],
    ['↩️ Возврат', 'r']
  ];
  const rows = [];
  for (const [label, code] of opts) {
    if (STATUS_CODE[code] === status) continue;
    if (code === 'e' && status === 'Доставка') continue;
    /* после доставки — уже не отмена, а возврат */
    if (code === 'c' && late) continue;
    rows.push([cbBtn(label, `oset:${num}:${code}`)]);
  }
  rows.push([cbBtn('⬅️ Назад', `oback:${num}`)]);
  return { inline_keyboard: rows };
}

function trackPromptMarkup(num, ship) {
  const rows = [];
  if (ship) rows.push([cbBtn('🚚 Отправить без трека', `osetok:${num}:e`)]);
  rows.push([cbBtn('❌ Отмена', `oback:${num}`)]);
  return { inline_keyboard: rows };
}

/** Отдельное сообщение «заказ у вас» — с 🎉 и просьбой об отзыве. */
function formatDeliveredPush(order) {
  const items = (order.items || []).slice(0, 6).map((i) =>
    `${escHtml(i.name || 'Товар')}${i.size ? ' · ' + escHtml(i.size) : ''}`
  );
  return [
    `🖤 <b>Заказ №${escHtml(order.num)} у вас</b>`,
    'Спасибо, что выбрали Luxe Canvas. Носите с удовольствием.',
    items.length ? `\n<blockquote>${items.join('\n')}</blockquote>` : '',
    '\nЧто-то не подошло по размеру — напишите нам, поможем с обменом или возвратом.'
  ].filter(Boolean).join('\n');
}

/* «Оставить отзыв» ведёт на страницу заказа: там кнопка отзыва у каждой
   вещи. Раньше вела на первый товар — про остальные было не написать. */
function deliveredMarkup(order, chatId) {
  const rows = [];
  const review = siteUrl(chatId, { hash: 'track/' + encodeURIComponent(String(order.num)) });
  if (review) rows.push([urlBtn('⭐ Оставить отзыв', review)]);
  rows.push([cbBtn('💬 Написать нам', 'support')]);
  return { inline_keyboard: rows };
}

/* ---- edit helpers: сначала новое/edit, старое удаляем только после успеха ---- */
/* strict — сообщение из очереди (deliver). Нет связи или чат закрыт — сразу
   ошибка: очередь повторит его целиком, а вторая попытка вслепую могла бы
   задвоить его или прислать без кнопок. Без эффекта и без кнопок шлём, только
   если Telegram не принял само сообщение, — тогда в чате его точно нет. */
async function sendWithMarkupFallback(chatId, { text, reply_markup, silent, effect, strict }) {
  /* Эффект (🎉 поверх сообщения) Telegram принимает не везде: только в личных
     чатах и не на всех версиях. Не принял — шлём то же самое без эффекта,
     а не теряем сообщение. На другие ошибки не повторяем, чтобы не задвоить. */
  if (effect) {
    try {
      return await api('sendMessage', {
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        disable_notification: !!silent,
        reply_markup,
        message_effect_id: effect
      });
    } catch (e0) {
      const badText = strict && tgApi.failureKind(e0) === 'refused';
      if (!badText && !/effect/i.test(String(e0.message || ''))) throw e0;
      console.warn('TG effect skipped:', e0.message);
    }
  }
  try {
    return await api('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      disable_notification: !!silent,
      reply_markup
    });
  } catch (e1) {
    if (strict && tgApi.failureKind(e1) !== 'refused') throw e1;
    /* URL-кнопка сломала отправку (например, невалидный PUBLIC_URL) — шлём без клавиатуры */
    console.error('TG send markup fail:', e1.message);
    try {
      return await api('sendMessage', {
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        disable_notification: !!silent
      });
    } catch (e2) {
      console.error('TG send plain fail:', e2.message);
      throw e2;
    }
  }
}

async function editOrReplace(chatId, messageId, { text, reply_markup, silent, effect }) {
  if (messageId) {
    try {
      await api('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup
      });
      return messageId;
    } catch (e) {
      if (/not modified/i.test(String(e.message || ''))) return messageId;
      /* edit не вышел — НЕ удаляем сразу: сначала отправим новое */
    }
  }

  try {
    const sent = await sendWithMarkupFallback(chatId, { text, reply_markup, silent, effect });
    const id = sent && sent.message_id;
    /* старое убираем только когда новое уже в чате */
    if (id && messageId && +id !== +messageId) {
      await safeDelete(chatId, messageId);
    }
    return id;
  } catch (e) {
    console.error('TG editOrReplace:', e.message);
    return messageId || null;
  }
}

async function upsertMain(chatId, { text, reply_markup }, preferId) {
  const target = preferId || getMainMsgId(chatId);
  const id = await editOrReplace(chatId, target, { text, reply_markup });
  if (id) {
    setMainMsgId(chatId, id);
    await sweepStaleUi(chatId, id);
  }
  return id;
}

/* Клавиатура «Поделиться номером» осталась у тех, кто входил через бота. */
async function removeReplyKeyboard(chatId) {
  try {
    const rm = await api('sendMessage', {
      chat_id: chatId,
      text: '​',
      disable_notification: true,
      reply_markup: { remove_keyboard: true }
    });
    if (rm && rm.message_id) await safeDelete(chatId, rm.message_id);
  } catch (_) {}
}

/* Какое сообщение сейчас — главное меню: его можно молча обновить, когда
   у покупателя появился заказ. Другой экран (заказы, поддержку) не трогаем. */
const welcomeShown = new Map();

async function showWelcome(chatId, from = {}, opts = {}) {
  claimOwner(chatId, from);
  /* Аккаунт, привязанный к чату админа бота, здесь больше не повышается до
     админа сайта: привязать к такому чату чужой аккаунт можно было одной
     ссылкой (аудит 2026-12-09). Админка — кнопкой «🛠 Админка». */
  if (isOwnerChat(chatId)) rememberOwnerName(chatId, from);
  /* Пустое обращение снимаем. Если покупатель уже что-то написал, оно
     ждёт оператора: раньше любое нажатие «Домой» молча его отменяло. */
  try {
    const sup = getSupport(chatId);
    if (sup && sup.status === 'waiting' && !(sup.pending || []).length) {
      for (const [cid, mid] of Object.entries(sup.notifyMsgIds || {})) {
        await safeDelete(cid, mid);
      }
      setSupport(chatId, null);
    }
  } catch (_) {}
  setAwait(chatId, null);
  if (opts.forceNew) await removeReplyKeyboard(chatId);
  const id = await showScreen(chatId, {
    text: welcomeText(chatId),
    reply_markup: welcomeMarkup(chatId)
  }, opts);
  if (id) welcomeShown.set(String(chatId), id);
  return id;
}

async function refreshCustomerMainMenu(chatId) {
  if (!chatId || isOwnerChat(chatId)) return;
  const mainId = getMainMsgId(chatId);
  if (!mainId || +welcomeShown.get(String(chatId)) !== +mainId) return;
  try {
    await api('editMessageText', {
      chat_id: chatId,
      message_id: mainId,
      text: welcomeText(chatId),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: welcomeMarkup(chatId)
    });
  } catch (_) {}
}

/**
 * Ссылку привязки открыли в чате админа бота. Сразу не привязываем: такую
 * ссылку злоумышленник берёт для СВОЕГО аккаунта и присылает админу (хоть
 * через поддержку) — одно нажатие «Запустить», и чат владельца переключался
 * на чужой аккаунт, а тот становился админом сайта (аудит 2026-12-09).
 * Теперь бот показывает, чей это аккаунт, и привязывает только по кнопке.
 */
async function askOwnerLink(chatId, userId, payload) {
  const { findById, isPlaceholderEmail } = require('./auth');
  const u = findById(userId);
  const email = u && !isPlaceholderEmail(u.email) ? String(u.email || '') : '';
  const name = u ? [u.name, u.last_name].filter(Boolean).join(' ').trim() : '';
  const who = email || name || (u && u.phone) || `аккаунт №${userId}`;
  const text = [
    '🔔 <b>Подключить уведомления этого аккаунта?</b>',
    '',
    `Аккаунт на сайте: <b>${escHtml(who)}</b>`,
    '',
    'Это чат админа магазина. Подключайте, только если аккаунт ваш: такую ссылку могли прислать, чтобы подменить ваш аккаунт чужим.'
  ].join('\n');
  return showScreen(chatId, {
    text,
    reply_markup: { inline_keyboard: [
      [cbBtn('✅ Да, это мой аккаунт', 'lnk:' + payload)],
      [cbBtn('⬅️ Нет', 'home')]
    ] }
  }, { forceNew: true });
}

/** Итог привязки по ссылке с сайта (r — ответ tg-users.linkVerified). */
async function showConnectResult(chatId, r) {
  /* Права админа сайта привязка больше не даёт — ни здесь, ни в /start. */
  const link = (r && r.link) || {};
  const email = /@(phone|google|device)\.luxecanvas$/i.test(String(link.email || '')) ? '' : String(link.email || '');
  const acc = email ? `Аккаунт: <b>${escHtml(email)}</b>` : '';
  let lines;
  if (r.status === 'already_same') {
    lines = ['🔔 <b>Уведомления уже подключены</b>', acc, '', 'Статусы заказов и трек-номер приходят в этот чат.'];
  } else {
    lines = [
      r.status === 'switched' ? '✅ <b>Уведомления переключены на этот аккаунт</b>' : '✅ <b>Уведомления подключены</b>',
      acc,
      '',
      'Сюда будут приходить статусы заказов и трек-номер посылки. Со звуком — когда заказ отправят и когда он приедет.'
    ];
    if (r.status === 'moved') lines.push('', 'Раньше уведомления этого аккаунта приходили в другой Telegram — теперь только сюда.');
    if (r.status === 'switched') lines.push('', 'Заказы прежнего аккаунта сюда больше не придут.');
  }
  const text = lines.filter((l) => l !== null && l !== undefined)
    .filter((l, i, a) => !(l === '' && (i === 0 || a[i - 1] === '')))
    .join('\n');
  const id = await showScreen(chatId, { text, reply_markup: connectMarkup(chatId) }, { forceNew: true });

  /* Тот, у кого уведомления были раньше, должен узнать, что их увели. */
  if (r.status === 'moved' && r.prevChatId && String(r.prevChatId) !== String(chatId)) {
    try {
      await sendWithMarkupFallback(r.prevChatId, {
        text: '🔕 <b>Уведомления о заказах перенесены в другой Telegram</b>\n\nЕсли это сделали не вы — смените пароль на сайте и подключите уведомления заново: Профиль → Уведомления.',
        reply_markup: { inline_keyboard: [[cbBtn('🏠 Меню', 'home')]] }
      });
    } catch (_) {}
  }
  return id;
}

/* Карточку одного заказа в одном чате меняем строго по очереди. Иначе смена
   статуса, пришедшая, пока первая карточка ещё летит, не видит её и шлёт
   вторую. */
const cardTurns = new Map();
function inCardTurn(job, work) {
  const key = `${job.who}|${job.num}|${job.chatId || ''}`;
  const run = (cardTurns.get(key) || Promise.resolve()).then(work);
  const tail = run.catch(() => {}).then(() => {
    if (cardTurns.get(key) === tail) cardTurns.delete(key);
  });
  cardTurns.set(key, tail);
  return run;
}

/* Сообщение уже в чате: не записалась отметка о нём — не повод слать его ещё раз. */
function remember(what, write) {
  try {
    write();
  } catch (e) {
    console.error(`TG ${what}: отметка не записана —`, e.message);
  }
}

/**
 * Карточка заказа в чате — одна на заказ: правим прежнее сообщение prev, а нет
 * его — шлём новое. Telegram не звенит на правку, поэтому важное событие (loud)
 * тоже уходит новым сообщением, а старая карточка удаляется.
 *
 * Не вышло — ошибка наружу: карточку повторит очередь (deliver). Правку, о
 * которой неизвестно, дошла ли она, новым сообщением не заменяем — карточек
 * стало бы две. Заменяем, только если Telegram сам отказался править: прежнее
 * сообщение удалили.
 */
async function putCard(chatId, prev, { text, reply_markup, effect, loud, quiet }, saveId) {
  let id = null;
  if (prev && !loud) {
    try {
      await api('editMessageText', {
        chat_id: chatId,
        message_id: prev,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup
      });
      id = prev;
    } catch (e) {
      if (/not modified/i.test(String(e.message || ''))) id = prev;
      else if (tgApi.failureKind(e) !== 'refused') throw e;
    }
  }
  if (!id) {
    const silent = quiet || (!!prev && !loud);
    const sent = await sendWithMarkupFallback(chatId, { text, reply_markup, effect, silent, strict: true });
    id = sent.message_id;
  }
  remember(`карточка заказа в чате ${chatId}`, () => saveId(id));
  /* старое убираем, только когда новое уже в чате и его номер записан */
  if (prev && +prev !== +id) await enqueue([{ who: 'stale', num: prev, chatId }]);
  return id;
}

/** Карточка с кнопками управления у админа. bump — заново внизу чата. */
function putOwnerCard(chatId, order, { isNew = false, bump = false, party = false } = {}) {
  const { num } = order;
  const prev = getOwnerOrderMsgId(chatId, num);
  return putCard(chatId, prev, {
    text: formatOwnerOrder(order, { isNew }),
    reply_markup: ownerOrderMarkup(order, chatId),
    loud: bump,
    /* заказ отменили раньше, чем дошла его первая карточка: звенеть не о чем,
       а если надо вернуть деньги, об этом есть отдельная новость */
    quiet: isNew && /отмен|возврат/i.test(String(order.status || '')),
    /* эффект — только у первого сообщения о заказе, не на каждую правку */
    effect: party && !prev ? EFFECT_PARTY : null
  }, (id) => {
    setOwnerOrderMsgId(chatId, num, id);
    if (!wasOwnerNotified(num, chatId)) markOwnerNotified(num, chatId);
  });
}

/** Карточка заказа у покупателя. */
function putCustomerCard(chatId, order, { loud = false, quiet = false } = {}) {
  return putCard(chatId, getOrderMsgId(chatId, order.num), {
    text: formatCustomerOrder(order),
    reply_markup: customerOrderMarkup(order, chatId),
    loud,
    quiet
  }, (id) => setOrderMsgId(chatId, order.num, id));
}

/** Чат покупателя; '' — бот не подключён или это чат админа: там карточка админа, без дубля. */
function customerChat(order) {
  const chatId = findChatForOrder(order);
  return chatId && !isOwnerChat(chatId) ? chatId : '';
}

function isConfirmedOrder(order) {
  const pay = String((order && (order.payStatus || order.pay_status)) || '');
  return pay === 'paid' || pay === 'manual';
}

function isDelivered(order) {
  return /доставлен/i.test(String(order.status || ''));
}

/**
 * Со звуком — то, ради чего человек подключал уведомления: заказ отправили
 * (или появился трек у отправленного), отменили, оформили возврат. Что
 * покупатель сделал сам на сайте (ctx.by === 'buyer') — без звука.
 */
function isLoudChange(order, ctx = {}) {
  if (!ctx || ctx.by === 'buyer' || ctx.prevStatus == null) return false;
  const now = String(order.status || '');
  const was = String(ctx.prevStatus || '');
  const moving = (s) => s === 'Едет' || s === 'Доставка';
  if (now !== was) {
    if (moving(now) && !moving(was)) return true;
    if (/отмен|возврат/i.test(now)) return true;
    return false;
  }
  const track = String(order.tracking || '').trim();
  const prevTrack = String(ctx.prevTrack || '').trim();
  return moving(now) && !!track && !prevTrack;
}

/* ---- доставка и досылка ----
   Карточки заказов и новости, которые нельзя потерять, сначала встают в
   очередь на диске (tg-order-queue.js), потом отправляются и уходят из неё,
   только когда Telegram их принял. Не ушли — досылаем: сразу, как ожил опрос
   Telegram, при запуске бота и по таймеру через 1, 2, 4… минуты, но не реже
   раза в час. Сколько бы раз заказ ни сменил статус за время обрыва, карточка
   придёт одна, с нынешним.
   Ответ потерялся на полпути (таймаут) — дошло сообщение или нет, у Telegram
   не спросить, шлём ещё раз: лишнее лучше пропавшего. */
const SEND_BUSY_MS = 3 * 60 * 1000;                   // дольше одна отправка не длится
const SEND_REFUSED_MAX = 5;
const SEND_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;     // позже — уже не новость
const RESEND_MIN_MS = 60 * 1000;
const RESEND_MAX_MS = 60 * 60 * 1000;

/* Что бывает в очереди (who): name — как назвать в журнале, send — отправить
   (null — уже незачем), load — о чём запись, если не о заказе, chat — в какой
   чат, если это не проверяет chatNow. */
const QUEUED = {
  owner: {
    name: (row) => `карточка заказа №${row.num} админу ${row.chatId}`,
    send: (row, order) => putOwnerCard(row.chatId, order, {
      isNew: !!row.isNew,
      /* 🎉 — только новому заказу: за время сбоя его могли и отменить */
      party: !!row.isNew && !row.refused && /обработ/i.test(String(order.status || ''))
    })
  },
  buyer: {
    name: (row) => `карточка заказа №${row.num} покупателю`,
    send: (row, order, chatId) => putCustomerCard(chatId, order, {
      loud: isLoudChange(order, { prevStatus: row.was, prevTrack: row.wasTrack, by: row.by }),
      /* оформил и сам же отменил, пока не было связи */
      quiet: !!row.isNew && row.by === 'buyer'
    })
  },
  /* Прежняя карточка, вместо которой пришла новая; num — номер сообщения.
     Останься она из-за обрыва в чате, показывала бы старый статус. */
  stale: {
    name: (row) => `прежняя карточка (сообщение ${row.num}) из чата ${row.chatId}`,
    load: (row) => row,
    chat: (row) => row.chatId,
    send: (row) => api('deleteMessage', { chat_id: row.chatId, message_id: +row.num }).catch((e) => {
      /* её уже нет, бот заблокирован или Telegram не даёт удалить — не повторяем */
      if (/refused|gone/.test(tgApi.failureKind(e))) return null;
      throw e;
    })
  },
  /* отдельное «заказ у вас» 🎉 — один раз на заказ */
  delivered: {
    name: (row) => `новость «заказ №${row.num} у вас» покупателю`,
    async send(row, order, chatId) {
      if (!isDelivered(order) || wasDeliveredPushed(order.num)) return null;
      const sent = await sendWithMarkupFallback(chatId, {
        text: formatDeliveredPush(order),
        reply_markup: deliveredMarkup(order, chatId),
        effect: EFFECT_PARTY,
        strict: true
      });
      remember(`новость «заказ №${order.num} у вас»`, () => markDeliveredPushed(order.num));
      return sent;
    }
  },
  /* новости админам — готовым текстом, см. newsForOwners */
  cancel: { name: (row) => `новость об отмене заказа №${row.num} админу ${row.chatId}`, send: sendNews },
  return: { name: (row) => `новость о возврате заказа №${row.num} админу ${row.chatId}`, send: sendNews },
  refund: { name: (row) => `тревога о деньгах за заказ №${row.num} админу ${row.chatId}`, send: sendNews },
  alert: { name: (row) => `тревога «${row.num}» админу ${row.chatId}`, load: (row) => row, send: sendNews },
  review: {
    name: (row) => `новость об отзыве №${row.num} админу ${row.chatId}`,
    load: (row) => {
      const { getReview, rowToReview } = require('./reviews');
      return rowToReview(getReview(row.num));
    },
    send: (row, review) => sendWithMarkupFallback(row.chatId, {
      text: reviewCardText(review),
      /* звенит, только если без админа отзыв не появится */
      silent: review.status !== 'new',
      reply_markup: reviewMarkup(review, row.chatId),
      strict: true
    })
  }
};

/* Карточка заказа каждому админу. */
const cardsForOwners = (num) => getOwnerChatIds().map((chatId) => ({ who: 'owner', num, chatId }));
/* Новость каждому админу. status — если она о заказе: его статус в эту минуту. */
const newsForOwners = (who, num, text, status) => getOwnerChatIds().map((chatId) => ({ who, num, chatId, text, status }));

function sendNews(row, order) {
  /* Пока не было связи, заказ сменил статус — новость устарела: отменённый
     вернули в работу, и «верните деньги» уже неправда. */
  if (row.status && order.status !== row.status) return null;
  const button = row.who === 'cancel' || row.who === 'return';
  return sendWithMarkupFallback(row.chatId, {
    text: row.text,
    reply_markup: button ? { inline_keyboard: [[cbBtn('📦 Открыть заказ', `oopen:${row.num}`)]] } : undefined,
    strict: true
  });
}

/* База занята, список админов не читается — это не отказ Telegram, повторим. */
const notNow = (e) => Object.assign(e, { offline: true });

/** О чём запись — каким оно стало к этой минуте. known — каким его видел вызвавший. */
function aboutNow(job, known) {
  const { load } = QUEUED[job.who];
  try {
    return load ? load(job) : require('./orders').getOrderByNum(String(job.num));
  } catch (e) {
    if (known) return known;
    throw notNow(e);
  }
}

/** Куда слать сейчас; '' — уже некуда: покупатель отключил бота, админа убрали. */
function chatNow(row, order) {
  if (!row.chatId) return customerChat(order);
  const owners = getOwnerChatIds();
  if (!owners.length) throw notNow(new Error('список админов сейчас не читается'));
  return owners.includes(row.chatId) ? row.chatId : '';
}

/**
 * Одна попытка доставить запись из очереди.
 * @returns {Promise<{ state: string, about?: object, isNew?: boolean, waitMs?: number }>}
 *   sent — в чате; dropped — в очереди её больше нет: слать некому или нечего;
 *   busy — её уже отправляют; offline, limit, refused — не ушла, ждёт повтора
 *   (tg-api.failureKind).
 */
function deliver(job, known) {
  return inCardTurn(job, async () => {
    let row;
    try {
      row = orderQueue.claim(job, SEND_BUSY_MS);
      if (!row) return { state: orderQueue.get(job) ? 'busy' : 'dropped' };
    } catch (e) {
      console.warn('TG очередь: запись не взята —', e.message);
      return { state: 'busy' };
    }
    const type = QUEUED[row.who];
    const what = `TG ${type.name(row)}`;
    /* пока летело, случилось новое — запись остаётся, с поправкой patch */
    const finish = (patch) => { if (!orderQueue.done(row)) orderQueue.release(row, patch); };
    if (Date.now() - row.at > SEND_MAX_AGE_MS) {
      finish();
      console.warn(`${what} ждала связи две недели — уже не шлю`);
      return { state: 'dropped' };
    }
    try {
      const about = aboutNow(row, known);
      const chatId = about && (type.chat || chatNow)(row, about);
      const sent = chatId ? await type.send(row, about, chatId) : null;
      if (!sent) console.log(`${what} уже не нужна`);
      finish(sent ? { isNew: 0, was: about.status || '', wasTrack: about.tracking || '' } : {});
      return { state: sent ? 'sent' : 'dropped', about, isNew: !!row.isNew };
    } catch (e) {
      const kind = tgApi.failureKind(e);
      const refused = row.refused + (kind === 'refused' ? 1 : 0);
      if (kind === 'gone' || refused >= SEND_REFUSED_MAX) {
        finish();
        /* покупатель вправе заблокировать бота, это не ошибка магазина */
        if (kind === 'gone' && !row.chatId) console.warn(`${what} не доставлена: ${e.message}`);
        else console.error(`${what} не доставлена: ${e.message}`);
        return { state: 'dropped' };
      }
      orderQueue.release(row, { refused });
      /* warn, а не error: жаловаться в Telegram на обрыв связи с Telegram незачем */
      console.warn(`${what} не ушла, повторю: ${e.message}`);
      return { state: kind, waitMs: tgApi.retryAfterMs(e) };
    }
  });
}

/** Отправить по порядку. gapMs — пауза между сообщениями. */
async function deliverAll(jobs, { known, gapMs = 0 } = {}) {
  const deaf = new Set();       // до кого в этот раз не достучались
  const first = [];             // первые карточки новых заказов
  let sent = 0;
  let left = 0;
  let waitMs = 0;
  const gap = () => new Promise((r) => setTimeout(r, gapMs));
  for (const job of jobs) {
    const whom = job.chatId || `№${job.num}`;
    if (deaf.has(whom)) {
      left += 1;
      continue;
    }
    if (sent && gapMs) await gap();
    const r = await deliver(job, known);
    if (r.state === 'sent') {
      sent += 1;
      if (r.isNew) first.push([job, r.about]);
    } else if (r.state !== 'dropped') {
      left += 1;
      waitMs = Math.max(waitMs, r.waitMs || 0);
      if (r.state === 'offline' || r.state === 'limit') deaf.add(whom);
    }
  }
  for (const [job, order] of first) {
    if (gapMs) await gap();
    await afterCard(job, order);
  }
  return { sent, left, waitMs };
}

/** Поставить в очередь и сразу отправить; known — о чём речь, если уже под рукой. */
async function enqueue(jobs, known) {
  orderQueue.add(jobs);         // все сразу и до первого обращения к сети
  const { left, waitMs } = await deliverAll(jobs, { known });
  if (left) scheduleResend(waitMs);
}

let resending = false;       // досылка идёт
let resendTimer = null;
let resendPauseMs = 0;

/** Дослать всё, что ждёт в очереди. alive — Telegram только что ответил: паузу считаем заново. */
async function resendQueue(alive = false) {
  if (alive) resendPauseMs = 0;
  if (resending) return;       // чего не успеет этот проход, дошлёт следующий, по таймеру
  resending = true;
  try {
    await resendPass();
  } catch (e) {
    console.warn('TG досылка:', e.message);
    scheduleResend();
  } finally {
    resending = false;
  }
}

function scheduleResend(waitMs = 0) {
  if (resendTimer) return;
  resendPauseMs = Math.min(resendPauseMs ? resendPauseMs * 2 : RESEND_MIN_MS, RESEND_MAX_MS);
  resendTimer = setTimeout(() => {
    resendTimer = null;
    resendQueue();
  }, waitMs ? waitMs + 1000 : resendPauseMs);
  if (resendTimer.unref) resendTimer.unref();
}

async function resendPass() {
  clearTimeout(resendTimer);
  resendTimer = null;
  /* чего эта версия не знает, отправит та, что это поставила */
  const waiting = () => orderQueue.list().filter((job) => QUEUED[job.who]);
  /* не чаще раза в секунду: столько Telegram разрешает на один чат */
  const { sent, waitMs } = await deliverAll(waiting(), { gapMs: 1000 });
  const left = waiting().length;
  if (sent) {
    resendPauseMs = 0;
    console.log(`TG очередь: дослал ${sent}${left ? `, ждут ещё ${left}` : ''}`);
  }
  if (left) scheduleResend(waitMs);
  else resendPauseMs = 0;
}

/** Что идёт следом за первой карточкой нового заказа. Не вышло — карточка всё равно дошла. */
async function afterCard(job, order) {
  try {
    if (job.who === 'owner') await notifyLowStock(order, [job.chatId]);
    else await refreshCustomerMainMenu(customerChat(order));      // появится «Мои заказы»
  } catch (e) {
    console.warn('TG после карточки заказа:', e.message);
  }
}

/** Статус или трек сменились; ctx — какими были и кто сменил: по ним решаем, звенеть ли. */
async function notifyCustomerOrder(order, ctx = {}) {
  if (!order || !isConfirmedOrder(order)) return;
  const { num } = order;
  const toBuyer = !!TOKEN() && !!customerChat(order);
  const thanks = isDelivered(order) && !wasDeliveredPushed(num);
  /* «заказ у вас» слать некуда — и потом не шлём, когда подключит Telegram */
  if (thanks && !toBuyer) remember(`новость «заказ №${num} у вас»`, () => markDeliveredPushed(num));
  if (!TOKEN()) return;
  const jobs = cardsForOwners(num);
  if (toBuyer) {
    /* by — кто сменил статус. Трек, добавленный админом к возврату, который
       покупатель оформил сам, — не повод звенеть. */
    const by = order.status === ctx.prevStatus ? null : ctx.by;
    jobs.unshift({ who: 'buyer', num, was: ctx.prevStatus, wasTrack: ctx.prevTrack, by });
    if (thanks) jobs.push({ who: 'delivered', num });
  }
  await enqueue(jobs, order);
}

async function notifyCustomerNewOrder(order) {
  if (!order || !TOKEN() || !isConfirmedOrder(order)) return;
  const chatId = customerChat(order);
  if (!chatId) return;
  await enqueue([{ who: 'buyer', num: order.num, isNew: !getOrderMsgId(chatId, order.num) }], order);
}

async function notifyOwnerNewOrder(order) {
  if (!order || !TOKEN() || !isConfirmedOrder(order)) return;
  /* кто карточку уже видел — тому тихая правка */
  const known = (chat) => wasOwnerNotified(order.num, chat) || !!getOwnerOrderMsgId(chat, order.num);
  await enqueue(cardsForOwners(order.num).map((job) => ({ ...job, isNew: !known(job.chatId) })), order);
}

/** Обновить карточки у всех Telegram-админов. */
async function upsertOwnerOrderCard(order) {
  if (!order || !TOKEN()) return;
  await enqueue(cardsForOwners(order.num), order);
}

/** Карточка в чате одного админа; bump — он нажал «Открыть заказ»: заново внизу чата. */
async function upsertOwnerOrderCardForChat(chatId, order, { bump = false } = {}) {
  if (!order || !TOKEN() || !chatId) return;
  const job = { who: 'owner', num: order.num, chatId: String(chatId) };
  if (!bump) {
    await enqueue([job], order);
    return;
  }
  /* в очередь не ставим: ответ нужен сейчас, не вышло — человек нажмёт ещё раз */
  await inCardTurn(job, async () => {
    const row = orderQueue.get(job);
    await putOwnerCard(job.chatId, aboutNow(job, order) || order, { bump: true, isNew: !!row && !!row.isNew });
    if (row) orderQueue.done(row);      // в чате уже нынешняя, досылать нечего
  });
}

/** Тревога всем админам бота готовым текстом: деньги, доступ. num — о чём она: пока
    не дошла, такая же её заменит. status — если она о заказе, см. sendNews. */
async function tellOwners(who, num, text, status) {
  if (!TOKEN()) return;
  await enqueue(newsForOwners(who, num, text, status));
}

/* Заказ забрал последние вещи размера — админ узнаёт сразу, а не когда
   покупатель увидит «нет в наличии». Порог — LOW_STOCK_AT (по умолчанию 2). */
const lowStockSent = new Set();
function lowStockLimit() {
  const v = process.env.LOW_STOCK_AT;
  return v != null && v !== '' && Number.isFinite(+v) ? Math.max(0, +v) : 2;
}
async function notifyLowStock(order, to) {
  if (!order || !TOKEN()) return;
  const key = String(order.num);
  const chats = to.filter((chat) => !lowStockSent.has(`${key}|${chat}`));
  if (!chats.length) return;
  chats.forEach((chat) => lowStockSent.add(`${key}|${chat}`));
  const { getProduct } = require('./products');
  const limit = lowStockLimit();
  const byProduct = new Map();
  const seen = new Set();
  for (const it of (Array.isArray(order.items) ? order.items : [])) {
    if (!it || it.mto || it.id == null) continue;
    const size = String(it.size || '');
    const k = `${it.id}|${size}`;
    if (seen.has(k)) continue;
    seen.add(k);
    let p = null;
    try { p = getProduct(it.id); } catch (_) {}
    if (!p || !p.stock || typeof p.stock !== 'object' || p.stock[size] == null) continue;
    const left = Math.max(0, +p.stock[size] || 0);
    if (left > limit) continue;
    if (!byProduct.has(it.id)) byProduct.set(it.id, { name: p.name || it.name || 'Товар', sizes: [] });
    byProduct.get(it.id).sizes.push({ size, left });
  }
  if (!byProduct.size) return;
  const lines = ['📉 <b>Заканчиваются размеры</b>', ''];
  for (const { name, sizes } of byProduct.values()) {
    lines.push(`<b>${escHtml(name)}</b>`);
    for (const s of sizes) {
      lines.push(`${escHtml(s.size || 'без размера')} — ${s.left ? `осталось ${s.left} шт` : 'закончился'}`);
    }
  }
  lines.push('', `<i>После заказа №${escHtml(key)}. Остатки — в админке.</i>`);
  for (const chat of chats) {
    const url = siteUrl(chat, { go: 'admin' });
    try {
      await sendWithMarkupFallback(chat, {
        text: lines.join('\n'),
        silent: true,
        reply_markup: url ? { inline_keyboard: [[urlBtn('🛠 Остатки в админке', url)]] } : undefined
      });
    } catch (e) {
      console.warn('TG low stock', chat, e.message);
    }
  }
}

/** Отдельное сообщение — иначе карточка тихо правится и админ ничего не видит. */
async function notifyOwnerCancelled(order) {
  if (!order || !TOKEN() || !isConfirmedOrder(order)) return;
  const paid = String(order.payStatus || order.pay_status || '') === 'paid';
  const who = escHtml(order.customerName || 'Покупатель');
  const phone = order.phone ? escHtml(displayPhone(order.phone)) : '';
  const text = [
    '⚠️ <b>Покупатель отменил заказ</b>',
    `<code>№${escHtml(String(order.num))}</code> · ${money(order.price)} · ${paid ? 'оплачен' : 'не оплачен'}`,
    '',
    [who, phone].filter(Boolean).join(' · '),
    itemsQuote(order, { prices: false, max: 6 }),
    paid ? '<b>Верните деньги в течение дня</b> — в кабинете ЮKassa.' : ''
  ].filter((line) => line !== '').join('\n');
  await enqueue([...cardsForOwners(order.num), ...newsForOwners('cancel', order.num, text, order.status)], order);
}

/* Срок возврата денег по заявке на возврат: 10 дней со дня заявки — так
   обещано покупателю на сайте, в оферте и в боте (customerHeadline; ст. 26.1
   ЗоЗПП). День — по Москве (UTC+3, как сводка «сегодня» в меню админа). */
const RETURN_REFUND_DAYS = 10;

/* Своей отметки о дне заявки в заказе нет. Заявка ставит статус «Возврат»
   и updated_at одним UPDATE (orders.requestReturnBuyer), а текст этого
   сообщения собирается следом: на стыке суток «сейчас» могло бы стать
   завтрашним днём, и срок вышел бы на день позже положенного. Поэтому берём
   меньшее из updated_at заказа и «сейчас». */
function returnRequestedAt(order) {
  let t = Date.now();
  try {
    const { db } = require('./db');
    const row = db.prepare('SELECT status, updated_at FROM orders WHERE num = ?').get(String(order.num || ''));
    if (row && row.status === 'Возврат') {
      const u = Date.parse(String(row.updated_at || '').replace(' ', 'T') + 'Z');
      if (Number.isFinite(u) && u < t) t = u;
    }
  } catch (_) {}
  return t;
}

function refundDueDate(requestedAt) {
  let t = typeof requestedAt === 'number' ? requestedAt : NaN;
  if (typeof requestedAt === 'string' && requestedAt.trim()) {
    const s = requestedAt.trim();
    /* datetime('now') из SQLite — это UTC без пояса */
    t = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(s) ? s.replace(' ', 'T') + 'Z' : s);
  }
  if (!Number.isFinite(t)) t = Date.now();
  const d = new Date(t + 3 * 3600 * 1000 + RETURN_REFUND_DAYS * 24 * 3600 * 1000);
  return `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Покупатель оформил возврат на сайте — громко: ему ждать адреса. */
async function notifyOwnerBuyerReturn(order, opts = {}) {
  if (!order || !TOKEN() || !isConfirmedOrder(order)) return;
  const due = refundDueDate(
    opts.requestedAt != null ? opts.requestedAt
      : order.returnRequestedAt != null ? order.returnRequestedAt
        : returnRequestedAt(order)
  );
  const paid = String(order.payStatus || order.pay_status || '') === 'paid';
  const who = escHtml(order.customerName || 'Покупатель');
  const phone = order.phone ? escHtml(displayPhone(order.phone)) : '';
  const rawEmail = String(order.email || '');
  const email = /@(phone|google|device)\.luxecanvas$/i.test(rawEmail) ? '' : escHtml(rawEmail);
  const text = [
    '↩️ <b>Покупатель оформил возврат</b>',
    `<code>№${escHtml(String(order.num))}</code> · ${money(order.price)}`,
    '',
    [who, phone, email].filter(Boolean).join(' · '),
    itemsQuote(order, { prices: false, max: 6 }),
    'Пришлите покупателю адрес для отправки.',
    paid ? `<b>Деньги вернуть не позднее ${due}</b> (10 дней со дня заявки) — в кабинете ЮKassa, тем же способом оплаты.` : ''
  ].filter((line) => line !== '').join('\n');
  await enqueue([...cardsForOwners(order.num), ...newsForOwners('return', order.num, text, order.status)], order);
}

/* ---- новые отзывы ----
   Раньше о них не знал никто, пока не зайдёт в админку. Если отзывы
   проверяются (status 'new'), админ публикует или скрывает прямо из бота. */
function reviewProductName(review) {
  try {
    const p = require('./products').getProduct(review.pid);
    return (p && p.name) || '';
  } catch (_) {
    return '';
  }
}

function reviewCardText(review) {
  const rating = Math.min(5, Math.max(1, +review.rating || 5));
  const pname = reviewProductName(review);
  const photos = Array.isArray(review.photos) ? review.photos.length : 0;
  const state = review.status === 'new'
    ? '🕓 Ждёт проверки — на сайте пока не виден'
    : (review.status === 'hide' ? '🙈 Скрыт — на сайте не виден' : '✅ Опубликован на сайте');
  return [
    `⭐ <b>Новый отзыв · ${'★'.repeat(rating)}${'☆'.repeat(5 - rating)}</b>`,
    [pname ? `<b>${escHtml(pname)}</b>` : '', review.size ? `размер ${escHtml(review.size)}` : ''].filter(Boolean).join(' · '),
    [escHtml(review.name || 'Покупатель'), review.verified ? 'купил(а) на сайте' : ''].filter(Boolean).join(' · '),
    review.text ? `<blockquote>${escHtml(String(review.text).slice(0, 900))}</blockquote>` : '',
    photos ? `📷 Фото: ${photos}` : '',
    state
  ].filter(Boolean).join('\n');
}

function reviewMarkup(review, chatId) {
  const rows = [];
  const act = [];
  if (review.status !== 'ok') act.push(cbBtn('✅ Показать', `rv:${review.id}:ok`));
  if (review.status !== 'hide') act.push(cbBtn('🙈 Скрыть', `rv:${review.id}:hide`));
  if (act.length) rows.push(act);
  const url = review.pid ? siteUrl(chatId, { hash: 'p=' + review.pid }) : '';
  if (url) rows.push([urlBtn('🌐 Товар на сайте', url)]);
  return { inline_keyboard: rows };
}

/**
 * «Админ по ссылке» сделал админом аккаунт, который им не был. Правило
 * владельца остаётся (на устройстве с ключом любой вошедший аккаунт — админ),
 * но каждый такой случай владелец теперь видит: на устройство помощника
 * можно подсунуть вход в чужой аккаунт — ссылкой входа или сброса пароля
 * (аудит 2026-12-09).
 */
async function notifyOwnerAdminDevice({ device, user } = {}) {
  if (!device || !user || !configured()) return;
  const { isPlaceholderEmail } = require('./auth');
  const email = String(user.email || '');
  const contact = isPlaceholderEmail(email) ? String(user.phone || '') : email;
  const name = [user.name, user.last_name].filter(Boolean).join(' ').trim();
  const who = [name, contact].filter(Boolean).join(' · ') || `аккаунт №${user.id}`;
  const dev = (device.label || 'устройство') + (device.note ? ` — приглашение «${device.note}»` : '');
  const text = [
    '🔑 <b>Админ по ссылке: новый админ на сайте</b>',
    '',
    `Устройство: <b>${escHtml(dev)}</b>`,
    `Аккаунт: <b>${escHtml(who)}</b>`,
    '',
    'На этом устройстве вошли в аккаунт, и он получил права админа. Если это не ваш помощник — отключите устройство: Админка → Клиенты → «Админ по ссылке».'
  ].join('\n');
  await tellOwners('alert', `новый админ ${user.id}, устройство ${device.id}`, text);
}

/**
 * По ссылке «🛠 Админка» права админа получил аккаунт, в котором уже
 * вошли на устройстве (раньше ссылка входила только в привязанный или
 * служебный аккаунт). Владелец сам нажимал кнопку — но если ссылку
 * переслали или подсмотрели, по этому сообщению видно, кто стал админом.
 */
async function notifyOwnerTgAdminLift(user) {
  if (!user || !configured()) return;
  const { isPlaceholderEmail } = require('./auth');
  const email = String(user.email || '');
  const contact = isPlaceholderEmail(email) ? String(user.phone || '') : email;
  const name = [user.name, user.last_name].filter(Boolean).join(' ').trim();
  const who = [name, contact].filter(Boolean).join(' · ') || `аккаунт №${user.id}`;
  const text = [
    '🛠 <b>Админка из бота: новый админ на сайте</b>',
    '',
    `Аккаунт: <b>${escHtml(who)}</b>`,
    '',
    'Ссылку «Админка» открыли в этом аккаунте, и он получил права админа. Если это были не вы — снимите права: Админка → Клиенты.'
  ].join('\n');
  await tellOwners('alert', `новый админ ${user.id}`, text);
}

async function notifyOwnerReview(review) {
  if (!review || !TOKEN()) return;
  await enqueue(getOwnerChatIds().map((chatId) => ({ who: 'review', num: review.id, chatId })), review);
}

function parseStartPayload(text) {
  const m = /^\/start(?:@\w+)?(?:\s+(.+))?$/i.exec(String(text || '').trim());
  if (!m) return null;
  const raw = String(m[1] || '').trim();
  if (!raw) return { kind: 'start' };
  /* подписанная ссылка с сайта (tg-users.issueLinkStart) */
  if (/^l[0-9a-z]+_/.test(raw)) return { kind: 'link', payload: raw };
  /* старая ссылка «u15» без подписи — больше не принимаем */
  if (/^u\d+$/i.test(raw)) return { kind: 'legacy_link' };
  if (/^reg$/i.test(raw)) return { kind: 'reg' };
  if (/^log(?:in)?$/i.test(raw)) return { kind: 'login' };
  if (/^(support|op|help|operator)$/i.test(raw)) return { kind: 'support' };
  if (/^orders?$/i.test(raw)) return { kind: 'orders' };
  if (/^c[a-f0-9]{6,16}$/i.test(raw)) return { kind: 'otp' };
  return { kind: 'start', payload: raw };
}

/* Кнопки «Поделиться номером» больше нет: вход через Telegram отключён.
   Контакт мог прийти со старой клавиатуры — убираем её и показываем меню. */
async function handleContact(msg) {
  const chatId = msg.chat.id;
  await safeDelete(chatId, msg.message_id);
  await removeReplyKeyboard(chatId);
  setAwait(chatId, null);
  await showScreen(chatId, {
    text: 'ℹ️ Номер телефона боту не нужен: вход и регистрация — на сайте, по эл. почте и паролю.\n\n' + welcomeText(chatId),
    reply_markup: welcomeMarkup(chatId)
  }, { forceNew: true });
}

const TRACK_WAIT_MS = 15 * 60 * 1000;

function normTrack(v) {
  const s = String(v || '').trim();
  const digits = s.replace(/[\s-]/g, '');
  if (/^\d{6,20}$/.test(digits)) return digits;
  if (/^[A-Za-z0-9-]{6,40}$/.test(s) && /\d/.test(s)) return s.toUpperCase();
  return '';
}

/**
 * Трек из того, что прислал админ: номер, ссылка СДЭК или Почты, текст
 * с номером внутри. Раньше в заказ записывалось сообщение целиком — вместе
 * со ссылкой и словами, и кнопка «Отследить» у покупателя не работала.
 */
function extractTrack(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  const link = /https?:\/\/\S+/i.exec(raw);
  if (link) {
    try {
      const u = new URL(link[0]);
      for (const k of ['order_id', 'orderId', 'order', 'number', 'track', 'tracking', 'barcode', 'q']) {
        const t = normTrack(u.searchParams.get(k));
        if (t) return t;
      }
      const seg = u.pathname.split('/').filter(Boolean).reverse().find((x) => /\d{6,}/.test(x));
      if (seg) {
        const t = normTrack(decodeURIComponent(seg));
        if (t) return t;
      }
    } catch (_) {}
  }
  const post = /\b([A-Z]{2}\d{9}[A-Z]{2})\b/i.exec(raw);
  if (post) return post[1].toUpperCase();
  const digits = /(?:^|\D)(\d[\d \-]{4,30}\d)(?=\D|$)/.exec(raw);
  if (digits) {
    const d = digits[1].replace(/[ -]/g, '');
    if (d.length >= 6 && d.length <= 20) return d;
  }
  return normTrack(raw.replace(/\s+/g, ''));
}

async function handleTrackInput(chatId, msg) {
  const st = getAwait(chatId);
  if (!st || st.type !== 'track' || !st.orderNum) return false;
  if (!isOwnerChat(chatId) || Date.now() - (+st.at || 0) > TRACK_WAIT_MS) {
    setAwait(chatId, null);
    return false;
  }
  const { updateOrderAdmin, getOrderByNum } = require('./orders');
  const order = getOrderByNum(st.orderNum);
  if (!order) {
    setAwait(chatId, null);
    return false;
  }
  const track = extractTrack(msg.text || msg.caption || '');
  if (!track) {
    /* админ в диалоге с покупателем написал не трек — это ответ покупателю */
    if (findActiveSupportForOperator(chatId)) {
      setAwait(chatId, null);
      try { await upsertOwnerOrderCardForChat(chatId, order); } catch (_) {}
      return false;
    }
    await safeDelete(chatId, msg.message_id);
    const id = await editOrReplace(chatId, st.msgId || getOwnerOrderMsgId(chatId, st.orderNum), {
      text: formatOwnerOrder(order) + '\n\n⚠️ <i>Не нашёл трек-номер. Пришлите номер (например, 1234567890) или ссылку СДЭК.</i>',
      reply_markup: trackPromptMarkup(order.num, !!st.ship)
    });
    if (id) {
      setOwnerOrderMsgId(chatId, order.num, id);
      setAwait(chatId, { ...st, msgId: id });
    }
    return true;
  }
  setAwait(chatId, null);
  await safeDelete(chatId, msg.message_id);
  try {
    const patch = { tracking: track };
    /* «Отправлен — в пути» без трека: статус и трек — одним уведомлением */
    if (st.ship && /обработ|ожидает/i.test(String(order.status || ''))) patch.status = 'Едет';
    const updated = await updateOrderAdmin(order.num, patch);
    const o = updated || getOrderByNum(order.num);
    if (o) await upsertOwnerOrderCard(o);
  } catch (e) {
    const own = /[А-Яа-яЁё]/.test(String((e && e.message) || ''));
    if (!own) console.error('TG track set:', e);
    await sendWithMarkupFallback(chatId, {
      text: `⚠️ Трек не сохранился: ${escHtml(own ? e.message : 'сбой, подробности в чате ошибок')}`
    }).catch(() => {});
  }
  return true;
}

/* promoteChatToSiteAdmin убран (аудит 2026-12-09): права админа сайта по
   привязке Telegram больше не выдаются — ни при /start, ни при привязке, ни
   при добавлении админа бота. Снятие прав при удалении админа осталось. */
async function demoteChatFromSiteAdmin(targetChatId) {
  const { getLink } = require('./tg-users');
  const { setUserRole, findById } = require('./auth');
  const link = getLink(targetChatId);
  if (!link || !link.userId) return { demoted: false, reason: 'no_link' };
  const user = findById(link.userId);
  if (!user) return { demoted: false, reason: 'no_user' };
  const adminEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  if (adminEmail && String(user.email || '').toLowerCase() === adminEmail) {
    return { demoted: false, reason: 'primary' };
  }
  if (user.role !== 'admin') return { demoted: false, reason: 'not_admin' };
  setUserRole(user.id, 'user');
  return { demoted: true };
}

/** Имена админов: из запомненного, иначе спрашиваем Telegram. */
async function adminLabels(ids) {
  const stored = ownerNames() || {};
  const out = {};
  for (const id of ids) {
    const n = stored[String(id)];
    if (n && (n.name || n.username)) {
      out[id] = n;
      continue;
    }
    try {
      const c = await api('getChat', { chat_id: id });
      const from = { first_name: c.first_name, last_name: c.last_name, username: c.username };
      rememberOwnerName(id, from);
      const name = [c.first_name, c.last_name].filter(Boolean).join(' ').trim() || String(c.title || '');
      if (name || c.username) out[id] = { name, username: c.username || '' };
    } catch (_) {}
  }
  return out;
}

function adminLabelText(id, n) {
  const label = n ? [n.name, n.username ? '@' + n.username : ''].filter(Boolean).join(' · ') : '';
  return (label ? escHtml(label) + ' · ' : '') + `<code>${escHtml(id)}</code>`;
}

function adminsPanelText(viewerChatId, labels) {
  const ids = getOwnerChatIds();
  const lines = ['👥 <b>Админы бота</b>', ''];
  if (!ids.length) lines.push('Список пуст.');
  ids.forEach((id, i) => {
    const you = String(id) === String(viewerChatId) ? ' — вы' : '';
    lines.push(`${i + 1}. ${adminLabelText(id, labels[id])}${you}`);
  });
  lines.push('', 'Админам приходят заказы, обращения в поддержку и отзывы, а на сайте у них открыта админка.');
  return lines.join('\n');
}

function adminsPanelMarkup(viewerChatId, labels) {
  const rows = [];
  for (const id of getOwnerChatIds().slice(0, 20)) {
    if (String(id) === String(viewerChatId)) continue;
    const n = labels[id];
    const short = n ? (String(n.name || '').split(/\s+/)[0] || (n.username ? '@' + n.username : '')) : '';
    rows.push([cbBtn(`🗑 Убрать ${short || id}`.slice(0, 40), `admin_del:${id}`)]);
  }
  rows.push([cbBtn('➕ Добавить админа', 'add_admin')]);
  rows.push([cbBtn('🏠 Меню', 'home')]);
  return { inline_keyboard: rows };
}

async function showAdminsPanel(chatId, opts = {}, note = '') {
  setAwait(chatId, null);
  const labels = await adminLabels(getOwnerChatIds());
  return showScreen(chatId, {
    text: (note ? note + '\n\n' : '') + adminsPanelText(chatId, labels),
    reply_markup: adminsPanelMarkup(chatId, labels)
  }, opts);
}

function addAdminPromptText(err) {
  return [
    '➕ <b>Добавить админа</b>',
    '',
    err || 'Пришлите Telegram ID человека одним сообщением (например, <code>5815094886</code>) или перешлите сюда любое его сообщение.',
    '',
    'Свой ID можно узнать у @userinfobot.'
  ].join('\n');
}
function addAdminPromptMarkup() {
  return { inline_keyboard: [[cbBtn('⬅️ К списку', 'admins')]] };
}

async function notifyNewBotAdmin(targetChatId, byChatId) {
  const url = siteUrl(targetChatId, { go: 'admin' });
  const text = [
    '<b>Вам выдали доступ администратора</b>',
    '',
    'Откройте сайт — админ-панель появится в профиле.',
    'Если страница уже открыта, обновите её.'
  ].join('\n');
  const rows = [];
  if (url) rows.push([urlBtn('🌐 Сайт Luxe Canvas', url)]);
  try {
    await sendWithMarkupFallback(targetChatId, {
      text,
      reply_markup: rows.length ? { inline_keyboard: rows } : undefined
    });
  } catch (e) {
    console.warn('TG notify new admin:', targetChatId, e.message);
    return false;
  }
  return true;
}

async function handleAddAdminInput(chatId, msg) {
  const st = getAwait(chatId);
  if (!st || st.type !== 'add_admin') return false;
  if (!isOwnerChat(chatId)) {
    setAwait(chatId, null);
    return false;
  }
  const raw = String(msg.text || '').trim();
  /* переслали сообщение человека — берём ID оттуда (если он не скрыл его) */
  const fo = msg.forward_origin;
  const fwd = (fo && fo.type === 'user' && fo.sender_user && fo.sender_user.id)
    || (msg.forward_from && msg.forward_from.id) || '';
  await safeDelete(chatId, msg.message_id);

  if (/^(отмена|cancel|нет)$/i.test(raw)) {
    await showAdminsPanel(chatId);
    return true;
  }
  const m = raw.match(/-?\d{5,15}/);
  const targetId = fwd ? String(fwd) : (m ? m[0] : '');
  if (!targetId) {
    const hidden = fo && fo.type === 'hidden_user';
    await showScreen(chatId, {
      text: addAdminPromptText(hidden
        ? 'Человек скрыл свой аккаунт в пересылке — пришлите его ID цифрами, например: <code>5815094886</code>'
        : 'Не похоже на ID. Пришлите только цифры, например: <code>5815094886</code>'),
      reply_markup: addAdminPromptMarkup()
    });
    return true;
  }
  if (String(targetId) === String(chatId)) {
    await showAdminsPanel(chatId, {}, 'Это ваш собственный ID — вы уже админ.');
    return true;
  }

  const added = addOwner(targetId);
  if (!added.ok) {
    await showAdminsPanel(chatId, {}, `⚠️ Не удалось: ${escHtml(added.error || 'ошибка')}`);
    return true;
  }
  /* Аккаунт на сайте, привязанный к этому Telegram, сам админом не
     становится (аудит 2026-12-09): в админку новый админ входит кнопкой
     «🛠 Админка» в боте. */
  const notified = added.already ? true : await notifyNewBotAdmin(targetId, chatId);
  const lines = [
    added.already
      ? `✅ <code>${escHtml(targetId)}</code> уже в списке.`
      : `✅ Добавили: <code>${escHtml(targetId)}</code>`
  ];
  lines.push('Админка на сайте открывается у него кнопкой «🛠 Админка» в боте.');
  if (!notified) lines.push('⚠️ Не получилось написать в этот Telegram: пусть откроет бота и нажмёт «Старт».');
  await showAdminsPanel(chatId, {}, lines.join('\n'));
  return true;
}

async function handleMessage(msg, opts = {}) {
  if (!msg || !msg.chat) return;
  const chatId = msg.chat.id;
  const from = msg.from || {};
  const owner = isOwnerChat(chatId);
  const isPrivate = !msg.chat.type || msg.chat.type === 'private';
  /* в чужих группах бот молчит */
  if (!isPrivate && !owner) return;

  const plain = String(msg.text || '').trim();
  const text = String(msg.text || msg.caption || '').trim();
  const isCommand = plain.startsWith('/');
  const start = parseStartPayload(plain);

  try {
    /* 1. ответ админа на вопрос бота: трек-номер, ID нового админа */
    if (owner && !opts.edited && !isCommand) {
      if (await handleTrackInput(chatId, msg)) return;
      if (await handleAddAdminInput(chatId, msg)) return;
    }

    /* 2. поддержка: всё, что пишут в открытом обращении, уходит другой
       стороне — и остаётся в чате (раньше бот это стирал) */
    if (!isCommand) {
      if (await handleSupportOperatorMessage(msg, opts)) return;
      if (await handleSupportUserMessage(msg, opts)) return;
    }

    /* 3. правка сообщения вне диалога — не новое сообщение */
    if (opts.edited) return;

    if (msg.contact) {
      await handleContact(msg);
      return;
    }

    if ((start && start.kind === 'support') || (!start && isSupportCommand(plain))) {
      await startSupportRequest(chatId, from, { forceNew: true });
      if (start) scheduleDeleteStart(chatId, msg.message_id);
      else await safeDelete(chatId, msg.message_id);
      return;
    }

    if ((start && start.kind === 'orders') || /^\/orders(?:@\w+)?$/i.test(plain)) {
      if (owner) await showOwnerOrders(chatId, { forceNew: true });
      else await showMyOrders(chatId, { forceNew: true });
      scheduleDeleteStart(chatId, msg.message_id);
      return;
    }

    if (start && start.kind === 'link') {
      claimOwner(chatId, from);
      const { verifyLinkStart, linkVerified, getLink } = require('./tg-users');
      const v = verifyLinkStart(start.payload);
      const cur = v.ok ? getLink(chatId) : null;
      if (!v.ok) {
        console.log('TG link refused:', chatId, v.reason);
        await showBadLink(chatId, v.reason);
      } else if (isOwnerChat(chatId) && !(cur && +cur.userId === +v.userId)) {
        /* чат админа бота — только по кнопке с почтой аккаунта */
        console.log('TG link asks owner:', chatId, '← user', v.userId);
        await askOwnerLink(chatId, v.userId, start.payload);
      } else {
        const r = linkVerified(chatId, from, v.userId);
        console.log('TG link', v.userId, '→', chatId, r.status);
        await showConnectResult(chatId, r);
      }
      scheduleDeleteStart(chatId, msg.message_id);
      return;
    }

    if (start && start.kind === 'legacy_link') {
      console.log('TG link refused:', chatId, 'unsigned');
      await showBadLink(chatId, 'old');
      scheduleDeleteStart(chatId, msg.message_id);
      return;
    }

    if (start && (start.kind === 'reg' || start.kind === 'login' || start.kind === 'otp')) {
      claimOwner(chatId, from);
      await removeReplyKeyboard(chatId);
      await showScreen(chatId, {
        text: [
          '<b>Вход и регистрация — на сайте</b>',
          '',
          'Войдите на сайте Luxe Canvas по эл. почте и паролю.',
          'Здесь можно получать уведомления о заказах и писать в поддержку.'
        ].join('\n'),
        reply_markup: welcomeMarkup(chatId)
      }, { forceNew: true });
      scheduleDeleteStart(chatId, msg.message_id);
      return;
    }

    /* /start и прочие команды — меню внизу чата. /start стираем не сразу:
       на телефоне Telegram иначе «закрывает» чат с ботом. */
    if (start || isCommand) {
      await showWelcome(chatId, from, { forceNew: true });
      if (start) scheduleDeleteStart(chatId, msg.message_id);
      else await safeDelete(chatId, msg.message_id);
      return;
    }

    /* Покупатель написал боту просто так. Раньше сообщение стиралось и
       вопрос пропадал — теперь бот предлагает передать его оператору. */
    if (!owner && isPrivate) {
      await offerSupport(chatId, msg);
      return;
    }

    if (!isPrivate) return;
    await showWelcome(chatId, from, { forceNew: true });
    await safeDelete(chatId, msg.message_id);
  } catch (e) {
    console.error('TG handleMessage:', e.message);
    try {
      await showWelcome(chatId, from, { forceNew: true });
    } catch (e2) {
      console.error('TG recovery welcome:', e2.message);
    }
  }
}

/** Смена статуса из бота: ответ на нажатие и обновлённые карточки. */
async function setOrderStatusFromBot(chatId, num, status, answer) {
  let updated;
  try {
    const { updateOrderAdmin } = require('./orders');
    updated = await updateOrderAdmin(num, { status });
  } catch (e) {
    /* в чат ошибок — только сбои кода, не свои русские отказы */
    const own = /[А-Яа-яЁё]/.test(String((e && e.message) || ''));
    if (!own) console.error('TG oset:', e);
    await answer(own ? e.message : 'Статус не сменился — подробности в чате ошибок', true);
    return;
  }
  if (!updated) {
    await answer('Заказ не найден', true);
    return;
  }
  await answer(`Статус: ${statusHuman(updated.status || status)}`);
  try {
    await upsertOwnerOrderCard(updated);
  } catch (e) {
    console.error('TG oset card:', e);
  }
}

/* Нажатия, которые доступны только админам. */
const OWNER_CALLBACK = /^(owner_orders|admins|add_admin|admin_del|admin_del_ok|oopen|otrk|osts|oback|oset|osetok|rv)(:|$)/;

async function handleCallback(cq) {
  if (!cq || !cq.message || !cq.message.chat) return;
  const chatId = cq.message.chat.id;
  const from = cq.from || {};
  const data = String(cq.data || '');
  const msgId = cq.message.message_id;
  /* Нажали на главном экране — правим его. Нажали на уведомлении или
     старом сообщении — новый экран внизу, а уведомление остаётся как было
     (раньше «Написать нам» превращало «Заказ у вас 🎉» в меню). */
  const here = { msgId, isMain: +getMainMsgId(chatId) === +msgId };

  const answer = async (text, alert) => {
    try {
      await api('answerCallbackQuery', {
        callback_query_id: cq.id,
        text,
        show_alert: !!alert
      });
    } catch (_) {}
  };
  const { getOrderByNum } = require('./orders');
  let m;

  if (data === 'home' || data === 'login_code_back' || data === 'admins_back' || data === 'add_admin_cancel') {
    await answer();
    await showWelcome(chatId, from, here);
    return;
  }

  /* кнопки из прошлых версий бота */
  if (/^relink:/.test(data)) {
    await answer('Кнопка устарела — подключите уведомления заново на сайте: Профиль → Уведомления', true);
    return;
  }
  if (/^(db_|login_code)/.test(data) || data === 'ost_quick') {
    await answer('Эта кнопка больше не работает — откройте меню: /start', true);
    return;
  }
  if (data === 'admins_self') {
    await answer('Это вы — себя убрать нельзя', true);
    return;
  }

  if (data === 'unlink') {
    await answer();
    if (!chatHasLinkedAccount(chatId)) {
      await showWelcome(chatId, from, here);
      return;
    }
    await showScreen(chatId, {
      text: '🔕 <b>Отключить уведомления?</b>\n\nСтатусы заказов и трек-номер перестанут приходить в этот чат. Подключить снова можно на сайте: Профиль → Уведомления.',
      reply_markup: { inline_keyboard: [[cbBtn('🔕 Да, отключить', 'unlink_ok')], [cbBtn('⬅️ Назад', 'home')]] }
    }, here);
    return;
  }
  if (data === 'unlink_ok') {
    const { unlinkChat } = require('./tg-users');
    const was = unlinkChat(chatId);
    if (was) console.log('TG unlink:', chatId, '← user', was.userId);
    await answer(was ? 'Уведомления отключены' : 'Уведомления уже отключены');
    await showWelcome(chatId, from, here);
    return;
  }

  /* «Да, это мой аккаунт» под ссылкой привязки в чате админа (askOwnerLink).
     Подпись и срок ссылки проверяем заново: кнопка могла пролежать. */
  if ((m = /^lnk:(l[0-9a-z]+_[0-9a-z]+_[A-Za-z0-9_-]+)$/.exec(data))) {
    const { verifyLinkStart, linkVerified } = require('./tg-users');
    const v = verifyLinkStart(m[1]);
    if (!v.ok) {
      await answer();
      await showBadLink(chatId, v.reason);
      return;
    }
    await answer();
    const r = linkVerified(chatId, from, v.userId);
    console.log('TG link', v.userId, '→', chatId, r.status, '(подтвердил админ)');
    await showConnectResult(chatId, r);
    return;
  }

  if (data === 'my_orders') {
    await answer();
    await showMyOrders(chatId, here);
    return;
  }

  if ((m = /^ost:(.+)$/.exec(data))) {
    const num = m[1];
    const o = getOrderByNum(num);
    const mine = o && ordersForChat(chatId).some((x) => String(x.num) === String(num));
    if (!o || (!mine && !isOwnerChat(chatId))) {
      await answer(o ? 'Нет доступа' : 'Заказ не найден', true);
      return;
    }
    await answer();
    await showScreen(chatId, {
      text: formatCustomerOrder(o),
      reply_markup: customerOrderDetailMarkup(o, chatId)
    }, here);
    return;
  }

  if (data === 'support') {
    await answer();
    await startSupportRequest(chatId, from, here);
    return;
  }

  if (data === 'sup:cancel') {
    const s = getSupport(chatId);
    if (s && s.status === 'active') {
      await answer('Оператор уже на связи — пишите сюда', true);
      return;
    }
    await answer();
    if (!(await cancelSupportRequest(chatId, here))) await showWelcome(chatId, from, here);
    return;
  }

  if (data === 'sup:offer') {
    const st = getAwait(chatId);
    if (!st || st.type !== 'sup_offer' || !(st.items || []).length || Date.now() - (+st.at || 0) > OFFER_TTL_MS) {
      setAwait(chatId, null);
      await answer('Напишите вопрос ещё раз или нажмите «Поддержка» в меню', true);
      await showWelcome(chatId, from, here);
      return;
    }
    setAwait(chatId, null);
    await answer('Передаём оператору');
    await startSupportRequest(chatId, from, { ...here, pending: st.items });
    return;
  }

  if ((m = /^sup:(open|close):(-?\d+)$/.exec(data))) {
    if (!isSupportOperator(chatId)) {
      await answer('Нет доступа', true);
      return;
    }
    const userChatId = m[2];
    if (m[1] === 'open') {
      const r = await openSupportDialog(chatId, userChatId);
      await answer(r.ok ? 'Диалог открыт — пишите сюда' : (r.error || 'Не удалось'), !r.ok);
      return;
    }
    const session = getSupport(userChatId);
    if (!session || session.status !== 'active') {
      await answer('Диалог уже завершён', true);
      if (here.isMain) await showWelcome(chatId, from, here);
      return;
    }
    if (String(session.operatorChatId) !== String(chatId)) {
      await answer('Этот диалог ведёт другой админ', true);
      return;
    }
    await answer('Диалог завершён');
    await closeSupportDialog(userChatId);
    if (here.isMain) await showWelcome(chatId, from, here);
    return;
  }

  if (data === 'public_url_hint') {
    await answer('Задайте PUBLIC_URL=https://ваш-домен в панели хостинга и Redeploy', true);
    return;
  }

  /* --- дальше только админы --- */
  if (!isOwnerChat(chatId)) {
    await answer(OWNER_CALLBACK.test(data) ? 'Нет доступа' : 'Кнопка устарела — откройте меню: /start', true);
    return;
  }

  if (data === 'owner_orders') {
    await answer();
    await showOwnerOrders(chatId, here);
    return;
  }

  if (data === 'admins') {
    await answer();
    await showAdminsPanel(chatId, here);
    return;
  }

  if (data === 'add_admin') {
    await answer();
    setAwait(chatId, { type: 'add_admin', at: Date.now() });
    await showScreen(chatId, { text: addAdminPromptText(), reply_markup: addAdminPromptMarkup() }, here);
    return;
  }

  if ((m = /^admin_del:(-?\d+)$/.exec(data))) {
    const id = m[1];
    if (String(id) === String(chatId)) {
      await answer('Это вы — себя убрать нельзя', true);
      return;
    }
    await answer();
    const labels = await adminLabels([id]);
    await showScreen(chatId, {
      text: `🗑 <b>Убрать из админов?</b>\n\n${adminLabelText(id, labels[id])}\n\nЗаказы и обращения в этот чат приходить перестанут, а админка на сайте закроется.`,
      reply_markup: { inline_keyboard: [[cbBtn('🗑 Да, убрать', `admin_del_ok:${id}`)], [cbBtn('⬅️ Назад', 'admins')]] }
    }, here);
    return;
  }

  if ((m = /^admin_del_ok:(-?\d+)$/.exec(data))) {
    const targetId = m[1];
    const removed = removeOwner(targetId, chatId);
    if (!removed.ok) {
      await answer(removed.error || 'Не удалось', true);
      return;
    }
    await answer('Убрали из админов');
    try { await demoteChatFromSiteAdmin(targetId); } catch (_) {}
    try {
      await sendWithMarkupFallback(targetId, { text: 'ℹ️ Ваш доступ администратора Luxe Canvas снят.' });
    } catch (_) {}
    await showAdminsPanel(chatId, here);
    return;
  }

  if ((m = /^oopen:(.+)$/.exec(data))) {
    const o = getOrderByNum(m[1]);
    if (!o) {
      await answer('Заказ не найден', true);
      return;
    }
    await answer();
    try {
      await upsertOwnerOrderCardForChat(chatId, o, { bump: true });
    } catch (e) {
      console.error('TG oopen:', e);
    }
    return;
  }

  if ((m = /^otrk:(.+)$/.exec(data))) {
    const o = getOrderByNum(m[1]);
    if (!o) {
      await answer('Заказ не найден', true);
      return;
    }
    await answer('Пришлите трек-номер или ссылку следующим сообщением');
    const id = await editOrReplace(chatId, msgId, {
      text: formatOwnerOrder(o) + '\n\n<b>Трек-номер?</b> Пришлите его одним сообщением — можно ссылку СДЭК.',
      reply_markup: trackPromptMarkup(o.num, false)
    });
    setOwnerOrderMsgId(chatId, o.num, id || msgId);
    setAwait(chatId, { type: 'track', orderNum: o.num, msgId: id || msgId, at: Date.now() });
    return;
  }

  if ((m = /^osts:(.+)$/.exec(data))) {
    const o = getOrderByNum(m[1]);
    if (!o) {
      await answer('Заказ не найден', true);
      return;
    }
    await answer();
    const id = await editOrReplace(chatId, msgId, {
      text: formatOwnerOrder(o) + '\n\n<b>Новый статус:</b>',
      reply_markup: ownerStatusPickMarkup(o)
    });
    setOwnerOrderMsgId(chatId, o.num, id || msgId);
    return;
  }

  if ((m = /^oback:(.+)$/.exec(data))) {
    await answer();
    const st = getAwait(chatId);
    if (st && st.type === 'track') setAwait(chatId, null);
    const o = getOrderByNum(m[1]);
    if (o) {
      setOwnerOrderMsgId(chatId, o.num, msgId);
      await upsertOwnerOrderCardForChat(chatId, o);
    }
    return;
  }

  if ((m = /^oset:([^:]+):([a-z])$/.exec(data))) {
    const num = m[1];
    const code = m[2];
    const status = STATUS_CODE[code];
    const o = status ? getOrderByNum(num) : null;
    if (!status || !o) {
      await answer(status ? 'Заказ не найден' : 'Неизвестный статус', true);
      return;
    }
    if (String(o.status) === status) {
      await answer(`Уже: ${statusHuman(status)}`);
      setOwnerOrderMsgId(chatId, o.num, msgId);
      await upsertOwnerOrderCardForChat(chatId, o);
      return;
    }
    /* Отправили без трека — сначала спросим трек: покупатель получит
       «в пути» сразу с номером, одним уведомлением, а не двумя. */
    if (code === 'e' && !String(o.tracking || '').trim()) {
      await answer('Пришлите трек-номер');
      const id = await editOrReplace(chatId, msgId, {
        text: formatOwnerOrder(o) + '\n\n<b>Трек-номер?</b> Пришлите его одним сообщением — покупатель получит уведомление «в пути» сразу с номером. Можно ссылку СДЭК.',
        reply_markup: trackPromptMarkup(o.num, true)
      });
      setOwnerOrderMsgId(chatId, o.num, id || msgId);
      setAwait(chatId, { type: 'track', orderNum: o.num, msgId: id || msgId, at: Date.now(), ship: true });
      return;
    }
    /* Что покупатель увидит со звуком и что не отменить одним нажатием —
       через подтверждение. */
    if (code === 'c' || code === 'r' || code === 'd') {
      await answer();
      const paid = String(o.payStatus || o.pay_status || '') === 'paid';
      const ask = {
        c: '<b>Отменить заказ?</b> Покупатель получит уведомление, вещи вернутся на склад.',
        r: '<b>Оформить возврат?</b> Покупатель получит уведомление, вещи вернутся на склад.',
        d: '<b>Отметить, что заказ доставлен?</b> Покупатель получит сообщение «Заказ у вас» с просьбой оставить отзыв.'
      }[code];
      const lines = [formatOwnerOrder(o), '', ask];
      /* Сроки — те же, что в остальных сообщениях: отмена оплаченного — в
         течение дня (notifyOwnerCancelled), возврат — 10 дней со дня заявки,
         как обещано покупателю. */
      if (paid && code === 'c') lines.push('Деньги покупателю вернуть в течение дня — в кабинете ЮKassa.');
      if (paid && code === 'r') lines.push('Деньги покупателю вернуть в течение 10 дней со дня его заявки — в кабинете ЮKassa, тем же способом оплаты.');
      const yes = { c: '❌ Да, отменить заказ', r: '↩️ Да, оформить возврат', d: '✅ Да, доставлен' }[code];
      const id = await editOrReplace(chatId, msgId, {
        text: lines.join('\n'),
        reply_markup: { inline_keyboard: [[cbBtn(yes, `osetok:${o.num}:${code}`)], [cbBtn('⬅️ Назад', `oback:${o.num}`)]] }
      });
      setOwnerOrderMsgId(chatId, o.num, id || msgId);
      return;
    }
    setOwnerOrderMsgId(chatId, o.num, msgId);
    await setOrderStatusFromBot(chatId, num, status, answer);
    return;
  }

  if ((m = /^osetok:([^:]+):([a-z])$/.exec(data))) {
    const status = STATUS_CODE[m[2]];
    if (!status) {
      await answer('Неизвестный статус', true);
      return;
    }
    const st = getAwait(chatId);
    if (st && st.type === 'track' && String(st.orderNum) === String(m[1])) setAwait(chatId, null);
    setOwnerOrderMsgId(chatId, m[1], msgId);
    await setOrderStatusFromBot(chatId, m[1], status, answer);
    return;
  }

  if ((m = /^rv:(\d+):(ok|hide)$/.exec(data))) {
    try {
      const { updateReviewAdmin } = require('./reviews');
      const r = updateReviewAdmin(+m[1], { status: m[2] });
      await answer(m[2] === 'ok' ? 'Отзыв опубликован' : 'Отзыв скрыт');
      await api('editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: reviewCardText(r),
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: reviewMarkup(r, chatId)
      }).catch(() => {});
    } catch (e) {
      const own = /[А-Яа-яЁё]/.test(String((e && e.message) || ''));
      if (!own) console.error('TG review:', e);
      await answer(own ? e.message : 'Не получилось — подробности в чате ошибок', true);
    }
    return;
  }

  await answer('Кнопка устарела — откройте меню: /start', true);
}

async function handleUpdate(update) {
  if (update.callback_query) {
    await handleCallback(update.callback_query);
    return;
  }
  const edited = !update.message && !!update.edited_message;
  const msg = update.message || update.edited_message;
  if (!msg || !msg.chat) return;
  if (msg.from && msg.from.is_bot) return;
  /* в журнал — команды целиком, а переписку покупателей только по типу */
  const t = String(msg.text || '').trim();
  console.log('TG update:', msg.chat.id, edited ? 'правка' : '', t.startsWith('/') ? t.slice(0, 80) : (msgMedia(msg) || 'текст'));
  await handleMessage(msg, { edited });
}

async function setupWebhook(publicUrl) {
  const base = String(publicUrl || '').replace(/\/$/, '');
  if (!base || /localhost|127\.0\.0\.1/i.test(base)) {
    return { mode: 'skip', reason: 'local PUBLIC_URL' };
  }
  const url = String(process.env.WEBHOOK_URL || `${base}/webhook`).replace(/\/$/, '');
  await api('setWebhook', {
    url,
    secret_token: WEBHOOK_SECRET(),
    drop_pending_updates: false,
    allowed_updates: ['message', 'callback_query']
  });
  return { mode: 'webhook', url };
}

let polling = false;
let pollDown = false;
async function startPolling() {
  if (polling) return { mode: 'polling' };
  polling = true;
  try { await api('deleteWebhook', { drop_pending_updates: false }); } catch (_) {}
  let offset = 0;
  const tick = async () => {
    if (!polling || !TOKEN()) return;
    try {
      const updates = await api('getUpdates', {
        offset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query']
      });
      if (pollDown) {
        pollDown = false;
        console.log('TG poll: связь с Telegram снова есть');
        resendQueue(true);
      }
      for (const u of updates || []) {
        offset = u.update_id + 1;
        try { await handleUpdate(u); } catch (e) { console.error('TG handle:', e.message); }
      }
    } catch (e) {
      /* warn, а не error: это сбой самого канала связи с Telegram, и
         жаловаться на него через Telegram бессмысленно — сообщение
         уйдёт тем же путём, который сейчас не работает. */
      console.warn('TG poll:', e.message);
      pollDown = true;
      await new Promise((r) => setTimeout(r, 2500));
    }
    if (polling) setImmediate(tick);
  };
  tick();
  return { mode: 'polling' };
}

function stopPolling() { polling = false; }

function verifyWebhookSecret(req) {
  const expected = WEBHOOK_SECRET();
  const got = String(req.get('X-Telegram-Bot-Api-Secret-Token') || '');
  /* Fail-closed: без заголовка или при несовпадении — отказ. */
  if (!expected || !got) return false;
  if (got.length !== expected.length) return false;
  try {
    return require('crypto').timingSafeEqual(Buffer.from(got), Buffer.from(expected));
  } catch (_) {
    return false;
  }
}

async function warnAdminsPublicUrl() {
  const { isValidPublicHttps } = require('./public-url');
  const shop = shopHttps() || SHOP_URL();
  if (isValidPublicHttps(shop)) return;
  const { authLog } = require('./auth-log');
  authLog('public_url_error', { where: 'boot', shop: shop || null });
  const owners = getOwnerChatIds();
  if (!owners.length) return;
  const text = [
    '<b>⚠ Нет HTTPS PUBLIC_URL</b>',
    '',
    'Кнопки «на сайт» и вход по ссылке из бота не работают.',
    'В панели хостинга укажите, например:',
    '<code>PUBLIC_URL=https://ваш-домен.bothost.tech</code>',
    'и сделайте Redeploy.'
  ].join('\n');
  for (const chatId of owners) {
    try {
      await editOrReplace(chatId, getMainMsgId(chatId), {
        text,
        reply_markup: welcomeMarkup(chatId)
      });
    } catch (e) {
      console.warn('TG PUBLIC_URL warn:', e.message);
    }
  }
}

/* onReady — один раз, когда бот действительно поднялся (сразу или после
   повторов retryBoot): по нему index.js сообщает админам о выкате. */
let readyFired = false;
async function boot(publicUrl, onReady) {
  if (DISABLED()) {
    console.log('Telegram bot: OFF (TELEGRAM_DISABLED=1)');
    return { mode: 'off' };
  }
  if (!TOKEN()) {
    console.log('Telegram bot: OFF (нет TELEGRAM_BOT_TOKEN)');
    return { mode: 'off' };
  }
  try {
    const me = await api('getMe');
    BOT_USERNAME = me.username || '';
    if (BOT_USERNAME) process.env.TELEGRAM_BOT_USERNAME = BOT_USERNAME;
    const shop = shopHttps() || SHOP_URL();
    const owners = getOwnerChatIds();
    console.log(`Telegram bot: @${BOT_USERNAME} · shop → ${shop || '(нет валидного HTTPS)'} · admins → ${owners.join(', ') || '(первый /start)'}`);

    try {
      await api('setMyCommands', {
        commands: [
          { command: 'start', description: 'Меню' },
          { command: 'orders', description: 'Мои заказы' },
          { command: 'support', description: 'Написать в поддержку' }
        ]
      });
    } catch (e) {
      console.warn('TG setMyCommands:', e.message);
    }

    const forcePoll =
      process.env.TELEGRAM_POLLING === '1' ||
      process.env.TELEGRAM_POLLING === 'true' ||
      !!process.env.BOT_ID ||
      !!process.env.DOMAIN ||
      /bothost\.(tech|ru)/i.test(shop);

    let mode;
    if (forcePoll || process.env.TELEGRAM_WEBHOOK !== '1') {
      await startPolling();
      console.log('Telegram bot: polling ON');
      mode = { mode: 'polling', username: BOT_USERNAME, shop };
    } else {
      const wh = await setupWebhook(publicUrl);
      if (wh.mode === 'webhook') {
        console.log(`Telegram webhook: ${wh.url}`);
        mode = { mode: 'webhook', username: BOT_USERNAME, url: wh.url, shop };
      } else {
        await startPolling();
        console.log('Telegram bot: polling ON');
        mode = { mode: 'polling', username: BOT_USERNAME, shop };
      }
    }

    setTimeout(() => {
      warnAdminsPublicUrl().catch((e) => console.warn(e.message));
    }, 2500);

    bootRetryMs = 0;
    /* что не ушло до перезапуска */
    resendQueue(true);
    if (onReady && !readyFired) {
      readyFired = true;
      setImmediate(onReady);
    }
    return mode;
  } catch (e) {
    console.error('Telegram bot start failed:', e.message);
    retryBoot(publicUrl, onReady);
    return { mode: 'error', error: e.message };
  }
}

/* Связь с Telegram (или ретранслятором) пропала на запуске — пробуем снова:
   1, 2, 4… минуты, не реже раза в 10 минут. Иначе бот молчал бы до
   следующего перезапуска сервера. */
let bootRetryMs = 0;
let bootRetryTimer = null;
function retryBoot(publicUrl, onReady) {
  if (bootRetryTimer) return;
  bootRetryMs = Math.min(bootRetryMs ? bootRetryMs * 2 : 60 * 1000, 10 * 60 * 1000);
  console.warn(`Telegram: повтор запуска бота через ${Math.round(bootRetryMs / 60000)} мин`);
  bootRetryTimer = setTimeout(() => {
    bootRetryTimer = null;
    boot(publicUrl, onReady).catch(() => {});
  }, bootRetryMs);
  if (bootRetryTimer.unref) bootRetryTimer.unref();
}

function configured() {
  return !DISABLED() && !!TOKEN();
}

function botUsername() {
  return BOT_USERNAME;
}

/** Простое HTML-сообщение (сброс пароля и т.п.). */
async function sendText(chatId, text, reply_markup) {
  if (!TOKEN() || !chatId) throw new Error('no bot');
  return sendWithMarkupFallback(chatId, { text, reply_markup });
}

module.exports = {
  boot,
  handleUpdate,
  verifyWebhookSecret,
  configured,
  stopPolling,
  notifyCustomerOrder,
  notifyCustomerNewOrder,
  notifyOwnerNewOrder,
  notifyOwnerCancelled,
  notifyOwnerBuyerReturn,
  notifyOwnerReview,
  notifyOwnerAdminDevice,
  notifyOwnerTgAdminLift,
  upsertOwnerOrderCard,
  tellOwners,
  /* Вход через Telegram отключён; index.js ещё зовёт это из закрытого (410) маршрута. */
  notifyDeviceLoginSuccess: async () => {},
  botUsername,
  shopHttps,
  sendText,
  siteUrl,
  adminLinkCode,
  /* оформление уведомлений — для предпросмотра и проверок */
  formatCustomerOrder,
  formatOwnerOrder,
  formatDeliveredPush,
  customerOrderMarkup,
  ownerOrderMarkup,
  deliveredMarkup,
  extractTrack
};
