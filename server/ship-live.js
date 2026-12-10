/* ==========================================================
   ЦЕНА ДОСТАВКИ ПО ТАРИФУ СДЭК

   Магазин сдаёт посылки в Екатеринбурге, покупатель забирает их в пункте
   выдачи своего города (или ждёт курьера). Фиксированные 190 ₽ одинаковы
   для соседней улицы и для Владивостока — здесь вместо них спрашиваем
   калькулятор СДЭК: от нашего города до города пункта, с весом заказа.

   Работает, только когда у сервера есть ключи API СДЭК (CDEK_CLIENT_ID и
   CDEK_CLIENT_SECRET). Без ключей, при сбое СДЭК или для города, который
   не нашёлся в справочнике, остаётся прежний расчёт — зоны и базовый
   тариф из админки: заказ не должен срываться из-за чужого сервера.
   ========================================================== */

const cdek = require('./cdek');
const dir = require('./cdek-open');
const { cityQuery, norm } = require('./city-query');
const rateLimit = require('./rate-limit');

/* Код города СДЭК, откуда уходят посылки. 250 — Екатеринбург. */
const FROM_CITY = () => +process.env.CDEK_FROM_CITY_CODE || 250;
/* 136 — «Посылка склад-склад»: сдаём в отделении, забирают в пункте.
   137 — «Посылка склад-дверь»: сдаём в отделении, везёт курьер. */
const TARIFF = { pickup: 136, courier: 137 };

const ITEM_WEIGHT = 300;   // г: футболка с пакетом
const PACK_WEIGHT = 50;    // г: сама упаковка заказа
const TTL = 6 * 60 * 60 * 1000;
const FAIL_TTL = 2 * 60 * 1000;
const CACHE_MAX = 5000;
/* Все запросы к калькулятору СДЭК вместе — не больше CALC_ALL за 10 минут
   (от всех посетителей, аккаунтов и заказов сразу). Память ниже выручает,
   только когда спрашивают тот же город и то же число вещей; скрипт,
   перебирающий города и количество, шёл бы мимо неё, и каждый его шаг —
   запросы в API СДЭК от имени магазина. Предел кончился — новый город до
   конца окна считается по базовой цене, как при сбое СДЭК: расчёт и
   оформление никому не отказывают, а посчитанное раньше отдаётся как
   обычно. */
const CALC_ALL = 2400;
const CALC_WINDOW_MS = 10 * 60 * 1000;
let calcFullSaidAt = 0;

const cache = new Map();
const inflight = new Map();

function enabled(shipping) {
  return cdek.configured() && !(shipping && shipping.cdekOff === true);
}

function itemWeight(shipping) {
  const w = Math.round(+(shipping && shipping.itemWeight));
  return Number.isFinite(w) && w >= 50 && w <= 5000 ? w : ITEM_WEIGHT;
}

/* Сложенные вещи в пакете 30×25 см, каждая добавляет ~3 см толщины.
   СДЭК берёт деньги за больший из весов — настоящий или объёмный
   (Д×Ш×В/5000), поэтому размеры нужны не меньше, чем вес. */
function parcel(qty, shipping) {
  const n = Math.max(1, Math.min(99, Math.round(+qty || 1)));
  return [{
    weight: n * itemWeight(shipping) + PACK_WEIGHT,
    length: 30,
    width: 25,
    height: Math.min(60, 3 * n)
  }];
}

/* Справочник СДЭК пишет каждый пятый город с хвостом: после запятой
   («Кострома, городской округ Кострома», «Ялта, Крым»), в скобках
   («Семилуки (город)») или со словом-типом впереди («посёлок Балезино,
   Балезинский район»). Запрос покупателя cityQuery чистил, а название из
   справочника — нет, и такие города не находились никак: курьер в Кострому,
   Киров, Грозный, Смоленск, Магнитогорск упирался в «Не нашли такой город
   у СДЭК». Теперь обе стороны чистятся одинаково (cityKey); заодно «г.Кострома»
   без пробела и «Улан Удэ» через пробел. Указатель строится раз на загрузку
   справочника: перебор шести тысяч городов стоил ~1 мс на каждое слово адреса. */
const TYPE_WORD = /^(?:(?:рабочий|дачный|курортный|городской) поселок|городского типа|г|гор|город|п|пос|поселок|пгт|рп|с|село|д|деревня|ст|станица|х|хутор|мкр) (?=\S{2})/;
const BRACKET = /\s*\([^()]*\)\s*$/;
function cityKey(name) {
  const head = cityQuery(String(name == null ? '' : name)).replace(BRACKET, '');
  return norm(head).replace(/-/g, ' ').replace(/\s+/g, ' ').trim().replace(TYPE_WORD, '');
}
/* Имя, каким город пишут в адресе: «Кострома, городской округ Кострома» →
   «Кострома», «посёлок Балезино, …» → «Балезино», «Семилуки (город)» → «Семилуки». */
const LEAD_TYPE = /^(?:(?:рабочий|дачный|курортный|городской)\s+пос[её]лок|г|гор|город|п|пос|посёлок|поселок|пгт|рп|с|село|д|деревня|ст|станица|х|хутор|мкр)\.?\s+/i;
function cityShort(name) {
  return String(name == null ? '' : name).replace(/\s+/g, ' ').trim()
    .replace(LEAD_TYPE, '').split(',')[0].replace(BRACKET, '').trim();
}

/* byFull — полное имя из справочника, как искал прежний код; byKey — по cityKey. */
let indexFor = null;
let byKey = new Map();
let byFull = new Map();
function addTo(m, k, c) {
  const same = m.get(k);
  if (same) same.push(c); else m.set(k, [c]);
}
function indexCities() {
  const list = dir.cities();
  if (list === indexFor) return;
  const k = new Map();
  const f = new Map();
  for (const c of list) {
    const key = cityKey(c.city);
    if (key.length >= 2) addTo(k, key, c);
    addTo(f, norm(c.city), c);
  }
  byKey = k;
  byFull = f;
  indexFor = list;
}
/* Нашёл бы прежний поиск что-нибудь по этим словам. */
function oldSees(name) {
  const w = norm(cityQuery(name));
  return w.length >= 2 && byFull.has(w);
}

/* Область сравниваем по словам, без «область», «край», «респ.», «АО», «г.»,
   «Россия» и индекса: «Респ. Крым» = «Республика Крым», «Кемеровская
   область — Кузбасс» (тире из OSM) = «… - Кузбасс», «Удмуртская Республика» =
   «Удмуртия», ХМАО; а «Омская» — не «Томская». */
const REGION_WORD = /^(?:обл|область|край|респ|республика|ао|автономный|автономная|округ|район)$/;
const SKIP_WORD = /^(?:\d+|россия|рф|российская|федерация|гор|город|федерального|значения)$/;
const REGION_ALIAS = {
  хмао: 'ханты мансийский', янао: 'ямало ненецкий', нао: 'ненецкий', рсо: 'северная осетия',
  башкирия: 'башкортостан', татария: 'татарстан', кбр: 'кабардино балкария', кчр: 'карачаево черкесия'
};
const regionWordCache = new Map();
function regionWords(s) {
  const text = String(s == null ? '' : s).slice(0, 200);
  let out = regionWordCache.get(text);
  if (out) return out;
  out = [];
  for (const w of norm(text).split(/[\s-]+/)) {
    for (const x of (REGION_ALIAS[w] || w).split(' ')) {
      if (x.length >= 3 && !REGION_WORD.test(x) && !SKIP_WORD.test(x)) out.push(x);
    }
  }
  if (regionWordCache.size < 2000) regionWordCache.set(text, out);
  return out;
}
function sameWord(a, b) {
  if (a === b) return true;
  if (a.length >= 4 && b.startsWith(a)) return true; // «моск.» — «московская»
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i >= 6 && (a.endsWith('ия') || b.endsWith('ия')); // «удмуртская» — «удмуртия»
}
/* Насколько область города подходит к подсказке: Infinity — не подходит,
   иначе — сколько слов в её названии осталось без пары («Ненецкий АО»
   ближе к Ненецкому округу, чем к Ямало-Ненецкому). */
function regionFit(c, words) {
  const own = regionWords(c.region);
  if (!words.length || !words.every((w) => own.some((r) => sameWord(w, r)))) return Infinity;
  return own.filter((r) => !words.some((w) => sameWord(w, r))).length;
}
/* «Бор, ул. Московская, 5» в поле города — улица, а не область. */
const STREET_WORD = /(?:^|[\s.,])(?:ул|улица|пр|пр-т|пр-кт|просп|проспект|пер|переулок|б-р|бул|бульвар|ш|шоссе|наб|набережная|пл|площадь|проезд|пр-д|туп|тупик|аллея|мкр|микрорайон|д|дом|кв|корп|стр)(?=[\s.,]|$)/i;

/* Точка курьера с карты: ближайший тёзка, если он не дальше этого. */
const NEAR_KM = 100;
function nearPoint(p) {
  const lat = +(p && p.lat);
  const lng = +(p && p.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return lat || lng ? { lat, lng } : null;
}
function nearest(list, p) {
  let best = null;
  let bestKm = Infinity;
  for (const c of list) {
    let d = Infinity;
    try { d = dir.distanceKm(p, c); } catch (_) {}
    if (d < bestKm) { bestKm = d; best = c; }
  }
  return best && bestKm <= NEAR_KM ? best : null;
}
/* Самый крупный (больше пунктов), при равенстве — что раньше в справочнике. */
const biggest = (list) => list.reduce((a, b) => (b.points > a.points ? b : a));

/* Город по названию. old — его же нашёл бы и прежний поиск. Где прежний
   находил, ответ меняется, только если есть чем: подсказка из справочника,
   область, точка на карте или тёзка крупнее. */
function pickCity(city, region, near) {
  const raw = String(city == null ? '' : city).slice(0, 200);
  const was = norm(cityQuery(raw));
  /* «Москва (ТЦ Центр)» прежний поиск находил по первому слову адреса */
  const head = norm(cityQuery(raw).replace(BRACKET, ''));
  const key = cityKey(raw);
  try { indexCities(); } catch (_) { return null; }
  const olds = (was.length >= 2 && byFull.get(was)) || (head.length >= 2 && byFull.get(head)) || [];
  let list = key.length >= 2 ? byKey.get(key) || [] : [];
  if (olds.some((c) => !list.includes(c))) list = list.concat(olds.filter((c) => !list.includes(c)));
  const res = (c) => ({ c, old: olds.includes(c) });
  /* Полное имя из подсказки («Пушкино, Пушкинский г/о», «посёлок Балезино,
     Балезинский район», «г. Оленегорск (Хаягастах)») — ровно тот город. */
  if (/[,(]/.test(raw)) {
    const exact = byFull.get(norm(raw)) || byFull.get(norm(raw.replace(/\s+/g, ' ').trim().replace(LEAD_TYPE, '')));
    if (exact && exact.length) {
      if (exact.length === 1) return res(exact[0]);
      list = exact;
    }
  }
  if (!list.length) return null;
  if (list.length === 1) return res(list[0]);
  const p = nearPoint(near);
  /* Область: присланная (подсказка СДЭК, пункт выдачи, карта) или вписанная
     после запятой либо в скобках («Бор, Нижегородская область», «Березовский
     (Кузбасс)»). В ней — ближайший к точке на карте, иначе прежняя находка,
     иначе крупный. */
  const byRegion = (words) => {
    const fits = list.map((c) => regionFit(c, words));
    const fit = Math.min(...fits);
    if (fit === Infinity) return null;
    const here = list.filter((c, i) => fits[i] === fit);
    const close = p && nearest(here, p);
    return res(close || olds.find((c) => here.includes(c)) || biggest(here));
  };
  const want = regionWords(region);
  let found = want.length ? byRegion(want) : null;
  if (!found) {
    /* по частям: «Бор, Новосибирская обл., Ордынский р-н» */
    const tails = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1).split(',') : [];
    const paren = /\(([^()]*)\)/.exec(raw);
    if (paren) tails.push(paren[1]);
    for (const t of tails) {
      const words = STREET_WORD.test(t) ? [] : regionWords(t);
      if (words.length) found = byRegion(words);
      if (found) break;
    }
  }
  if (found) return found;
  /* Точка с карты: ближайший тёзка («Бор» у Нижнего и под Новосибирском). */
  const close = p && nearest(list, p);
  if (close) return res(close);
  /* Без подсказок — самый крупный тёзка, как и задумывалось («Мичуринск» —
     город в Тамбовской области, а не деревня в Башкирии; прежний поиск
     города с хвостом не видел). При равенстве — прежний ответ. */
  const top = biggest(list).points;
  const oldTop = olds.find((c) => c.points === top);
  if (oldTop) return res(oldTop);
  const tops = list.filter((c) => c.points === top);
  const reg0 = norm(tops[0].region);
  if (tops.every((c) => norm(c.region) === reg0)) return res(tops[0]);
  /* Равные тёзки в разных областях — не гадаем: прежний ответ, а не было
     его — «Не нашли такой город у СДЭК», и покупатель выберет город из
     подсказок (там видна область) или поставит точку на карте. */
  return olds.length ? res(biggest(olds)) : null;
}

/** Код города СДЭК по названию — для курьера и адреса, вписанного руками.
    region — область, если известна; near — точка курьера с карты {lat, lng}. */
function cityCodeByName(city, region, near) {
  const r = pickCity(city, region, near);
  return r ? r.c.code : 0;
}

/* Адрес пункта, вписанный руками, приходит без города: «Владивосток,
   ул. Светланская, 1». Ищем город среди частей адреса и их первых слов.
   «Садовая, 12, Москва» — в справочнике есть и посёлок Садовая, поэтому
   из всех найденных берём самый крупный, а части-улицы пропускаем. */
const STREETY = /^(ул|улица|пр|пр-т|пр-кт|просп|проспект|пер|переулок|б-р|бул|бульвар|ш|шоссе|д|дом|наб|набережная|пл|площадь|мкр|микрорайон|тракт|проезд|пр-д|туп|тупик|аллея|квартал|кв-л|стр|корп|кв|офис)(\.|\s|$)/i;
const COUNTRY = /^(?:россия|рф|российская федерация)$/i;
/* «Октябрьская ул.», «Советский пр-кт 50 стр. 2», «Карла Маркса, 94» — улица,
   хоть и есть посёлки Октябрьская, Советский и Карла Маркса. */
const HOUSE_SRC = '(?:(?:д\\.?|дом)\\s*)?\\d{1,4}\\s?[а-яa-z]?(?:\\s*\\/\\s*\\d{1,4}[а-яa-z]?)?' +
  '(?:\\s*(?:к|корп|корпус|стр|строение|лит|литера|кв|квартира|оф|офис)\\.?\\s*(?:\\d{1,4}[а-яa-z]?|[а-яa-z]))*';
const HOUSE = new RegExp('^' + HOUSE_SRC + '$', 'i');
const STREET_TAIL = new RegExp('^(?:ул|улица|пр|пр-т|пр-кт|просп|проспект|пер|переулок|б-р|бул|бульвар|ш|шоссе|' +
  'наб|набережная|пл|площадь|проезд|пр-д|туп|тупик|ал|аллея|линия|тракт|мкр|микрорайон|квартал|кв-л)\\.?' +
  '(?:\\s+' + HOUSE_SRC + ')?$', 'i');
/* «Смоленская область», «Рязань Рязанская обл.», «Ленинский р-н»,
   «Берёзовский г/о»: прилагательное перед таким словом — область или район,
   а не станица Смоленская и не посёлок Ленинский. */
const REGION_TOKEN = /^(?:обл|область|край|респ|республика|ао|автономный|автономная|округ|р-н|район|г\/о)\.?$/i;
const REGION_MARK = /^(?:обл|область|край|респ|республика|ао|автономный|автономная|округ)\.?$/i;
const ADJ = /(?:ая|яя|ий|ый|ой|ое|ее|ие|ые)$/i;
/* Область из адреса — подсказка, какой из тёзок: «Новосибирская область, Бор». */
function regionInText(parts) {
  for (const part of parts) {
    const words = part.split(/\s+/);
    const k = words.findIndex((w) => REGION_MARK.test(w));
    if (k < 0) continue;
    const text = words.slice(k >= 1 && ADJ.test(words[k - 1]) ? k - 1 : k).join(' ');
    if (regionWords(text).length) return text;
  }
  return '';
}
function cityCodeFromText(text) {
  const parts = String(text == null ? '' : text).split(/[,;\n]/).map((p) => p.trim()).filter(Boolean).slice(0, 5);
  try { indexCities(); } catch (_) { return 0; }
  const region = regionInText(parts);
  const hits = [];
  parts.forEach((part, i) => {
    if (STREETY.test(part) || COUNTRY.test(part)) return;
    const orig = part.split(/\s+/);
    /* прежний поиск видел часть, если находил город по её первым словам */
    const seen = [1, 2, 3].some((n) => n <= orig.length && oldSees(orig.slice(0, n).join(' ')));
    /* «г. Старый Белый Яр» — слово-тип не съедает место в названии; четыре
       слова — «Центральной Усадьбы совхоза Сурский» */
    const words = part.replace(LEAD_TYPE, '').split(/\s+/).filter(Boolean);
    for (let n = Math.min(4, words.length); n >= 1; n--) {
      if (n === 1 && REGION_TOKEN.test(words[0])) break;
      if (REGION_TOKEN.test(words[n] || '') && ADJ.test(words[n - 1])) continue;
      const r = pickCity(words.slice(0, n).join(' '), region);
      if (!r) continue;
      const rest = words.slice(n).join(' ');
      const streetTail = !!rest && STREET_TAIL.test(rest);
      hits.push({
        c: r.c,
        i,
        seen,
        streetTail,
        street: streetTail || (rest ? HOUSE.test(rest) : HOUSE.test(parts[i + 1] || ''))
      });
      break;
    }
  });
  /* Части-улицы не в счёт. Если кроме них ничего — как раньше («Тверь, д. 5»),
     но не посёлок, названный как улица («Октябрьская ул.»). */
  const ok = hits.filter((h) => !h.street);
  let pool = ok.length ? ok : hits.filter((h) => h.seen && !h.streetTail);
  /* Город в области, вписанной в адрес, — впереди остальных. */
  const regWords = regionWords(region);
  if (regWords.length) {
    const inRegion = pool.filter((h) => regionFit(h.c, regWords) < Infinity);
    if (inRegion.length) pool = inRegion;
  }
  /* Найденное прежним поиском — по-прежнему: крупный, при равенстве — что
     раньше в адресе. Город, который прежний поиск не видел, — только если
     он впереди них и крупнее: «Кострома, Советская» — Кострома, а не посёлок. */
  let best = null;
  for (const h of pool) if (h.seen && (!best || h.c.points > best.c.points)) best = h;
  const firstSeen = Math.min(...pool.filter((h) => h.seen).map((h) => h.i));
  let fresh = null;
  for (const h of pool) if (!h.seen && h.i < firstSeen && (!fresh || h.c.points > fresh.c.points)) fresh = h;
  if (fresh && (!best || fresh.c.points > best.c.points)) best = fresh;
  return best ? best.c.code : 0;
}

function remember(key, val, ttl) {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { val, exp: Date.now() + ttl });
}

function plural(n, forms) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return forms[2];
  if (b > 1 && b < 5) return forms[1];
  if (b === 1) return forms[0];
  return forms[2];
}

function daysText(min, max) {
  const lo = Math.max(0, Math.round(+min || 0));
  const hi = Math.max(lo, Math.round(+max || 0));
  if (!hi) return '';
  const word = plural(hi, ['день', 'дня', 'дней']);
  return lo && lo !== hi ? `${lo}–${hi} ${word}` : `${hi} ${word}`;
}

/**
 * Цена СДЭК для заказа: { cost, days, tariff } или null, если считать
 * не по чему или СДЭК не ответил. Ответы держим 6 часов: тарифы меняются
 * редко, а покупатель тычет в пункты одного города десятки раз.
 */
async function liveQuote({ mode, cityCode, qty, shipping } = {}) {
  const to = +cityCode || 0;
  if (!to || !enabled(shipping)) return null;
  const kind = mode === 'courier' ? 'courier' : 'pickup';
  const packages = parcel(qty, shipping);
  const key = [kind, FROM_CITY(), to, packages[0].weight, packages[0].height].join(':');

  const hit = cache.get(key);
  let res;
  if (hit && hit.exp > Date.now()) {
    res = hit.val;
  } else {
    if (!inflight.has(key)) {
      if (!rateLimit.hit('cdek-calc:all', '*', { limit: CALC_ALL, windowMs: CALC_WINDOW_MS }).ok) {
        if (Date.now() - calcFullSaidAt > CALC_WINDOW_MS) {
          calcFullSaidAt = Date.now();
          /* console.error, а не warn: так строка попадает и в errors.log, и
             владельцу в Telegram (error-report.js) — одна за окно */
          console.error(`СДЭК: ${CALC_ALL} расчётов тарифа за 10 минут — до конца окна новые города по базовой цене`);
        }
        return null;
      }
      inflight.set(key, cdek.calcTariff({
        fromCode: FROM_CITY(), toCode: to, tariffCode: TARIFF[kind], packages
      }).then((r) => {
        remember(key, r, TTL);
        return r;
      }, (e) => {
        console.warn('СДЭК тариф', key, '—', e && e.message);
        remember(key, null, FAIL_TTL);
        return null;
      }).finally(() => inflight.delete(key)));
    }
    res = await inflight.get(key);
  }
  if (!res) return null;

  /* Наценка (упаковка, дорога до отделения) — после кэша: поменяли её
     в админке — новая цена сразу, без ожидания шести часов. */
  const markup = Math.max(0, Math.round(+(shipping && shipping.cdekMarkup) || 0));
  return {
    cost: Math.ceil(res.sum) + markup,
    days: daysText(res.periodMin, res.periodMax),
    tariff: res.tariff
  };
}

module.exports = { enabled, liveQuote, cityCodeByName, cityCodeFromText, cityShort, parcel, daysText };
