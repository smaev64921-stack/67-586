const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'shop.db');

fs.mkdirSync(DATA_DIR, { recursive: true });

/* Занятую базу ждём, а не падаем сразу. Во время выкатки к файлу базы,
   похоже, обращается не только наш сервер: Bothost снимает свою копию
   (shop.db.restic-snap рядом с базой), новый контейнер стартует, пока
   старый ещё отвечает.
   SQLite по умолчанию ждёт 0 мс, и запись в такую секунду падала с
   «database is locked» (PUT /api/me/prefs, 2026-11-29 18:45 и 2026-11-30
   19:45 UTC — оба раза на выкатке). 5 секунд с запасом покрывают такие
   блокировки, а без них запросы не ждут ничего. */
const BUSY_MS = 5000;
function openDb() {
  const d = new DatabaseSync(DB_PATH);
  try { d.exec(`PRAGMA busy_timeout = ${BUSY_MS}`); } catch (_) {}
  return d;
}

let db = openDb();

function migrate() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      last_name TEXT NOT NULL DEFAULT '',
      middle_name TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      google_id TEXT,
      role TEXT NOT NULL DEFAULT 'user',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      cat TEXT NOT NULL DEFAULT 'Футболки',
      gender TEXT NOT NULL DEFAULT 'm', -- 'w' женское | 'u' унисекс | 'm' мужское
      price INTEGER NOT NULL DEFAULT 0,
      old_price INTEGER NOT NULL DEFAULT 0,
      sku TEXT NOT NULL DEFAULT '',
      sizes_json TEXT NOT NULL DEFAULT '[]',
      stock_json TEXT NOT NULL DEFAULT '{}',
      on_sale INTEGER NOT NULL DEFAULT 1,
      img TEXT NOT NULL DEFAULT '',
      gal_json TEXT NOT NULL DEFAULT '[]',
      desc_text TEXT NOT NULL DEFAULT '',
      badge TEXT NOT NULL DEFAULT '',
      tryon INTEGER NOT NULL DEFAULT 0,
      size_chart TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS cms (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      data_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      num TEXT NOT NULL UNIQUE,
      user_id INTEGER,
      status TEXT NOT NULL DEFAULT 'Ожидает оплаты',
      pay_status TEXT NOT NULL DEFAULT 'pending',
      yookassa_id TEXT,
      confirmation_url TEXT,
      price INTEGER NOT NULL DEFAULT 0,
      goods INTEGER NOT NULL DEFAULT 0,
      discount INTEGER NOT NULL DEFAULT 0,
      ship INTEGER NOT NULL DEFAULT 0,
      ship_mode TEXT NOT NULL DEFAULT 'pickup',
      promo_code TEXT NOT NULL DEFAULT '',
      pay_name TEXT NOT NULL DEFAULT 'ЮKassa',
      customer_name TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      addr TEXT NOT NULL DEFAULT '',
      pvz_json TEXT,
      items_json TEXT NOT NULL DEFAULT '[]',
      steps_json TEXT NOT NULL DEFAULT '[]',
      step_now INTEGER NOT NULL DEFAULT 0,
      tracking TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      guest INTEGER NOT NULL DEFAULT 1,
      access_token TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      user_email TEXT NOT NULL DEFAULT '',
      author TEXT NOT NULL DEFAULT '',
      rating INTEGER NOT NULL DEFAULT 5,
      text TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

migrate();

/* Мягкие миграции для уже существующих БД */
try { db.exec('ALTER TABLE orders ADD COLUMN access_token TEXT'); } catch (_) {}
try { db.exec('ALTER TABLE orders ADD COLUMN stock_reserved INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
/* До 2026-10-03 отмена по таймеру возвращала товар на склад, но оставляла
   stock_reserved = 1, и поздняя оплата потом не списывала товар. Все такие
   заказы склад уже вернули — снимаем отметку. Повторять безопасно, даже
   когда рядом ещё работает прежний сервер (выкатка): отмену, отметку и склад
   expireUnpaidOrder пишет разом, на полпути мы её тут не застанем. */
try {
  db.exec("UPDATE orders SET stock_reserved = 0 WHERE pay_status = 'expired' AND status = 'Отменён' AND stock_reserved = 1");
} catch (_) {}
try { db.exec('ALTER TABLE products ADD COLUMN size_chart TEXT NOT NULL DEFAULT \'\''); } catch (_) {}
try { db.exec("ALTER TABLE products ADD COLUMN colors_json TEXT NOT NULL DEFAULT '[]'"); } catch (_) {}
/* Пошив под заказ (владелец, 2026-11-30): {mto, days, custom} — весь товар
   шьют после оплаты (склад не ведётся), срок пошива, можно заказать «по
   меркам» (рост, грудь, рукав). Пусто — обычный товар со склада. */
try { db.exec("ALTER TABLE products ADD COLUMN made_json TEXT NOT NULL DEFAULT '{}'"); } catch (_) {}
/* Место товара в каталоге (владелец, 2026-11-30: «выбирать
   последовательность товаров»). Задаёт админка → Каталог → «Порядок».
   Пока у всех 0 — порядок не задан, товары идут по номеру, как раньше. */
try { db.exec('ALTER TABLE products ADD COLUMN pos INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
/* все разделы каталога, где виден товар (gender — основной из них) */
try { db.exec("ALTER TABLE products ADD COLUMN gal_hd_json TEXT NOT NULL DEFAULT '[]'"); } catch (_) {}
try { db.exec("ALTER TABLE products ADD COLUMN genders_json TEXT NOT NULL DEFAULT '[]'"); } catch (_) {}
try { db.exec('ALTER TABLE users ADD COLUMN middle_name TEXT NOT NULL DEFAULT \'\''); } catch (_) {}
try { db.exec('ALTER TABLE users ADD COLUMN google_id TEXT'); } catch (_) {}
/* заставка «знак + LUXE CANVAS» при входе и обновлении: 1 — не показывать,
   0 — показывать, NULL — как решит список в auth.js (introOff) */
try { db.exec('ALTER TABLE users ADD COLUMN no_intro INTEGER'); } catch (_) {}
/* Подтверждён ли номер. Вписанный руками в профиле номер — просто контакт;
   входить по номеру и получать на него коды можно только с подтверждённым
   (через Telegram). Иначе любой вписывал себе чужой номер и перехватывал
   вход его владельца. Аккаунты, созданные входом по телефону, подтверждены
   по определению — их помечаем сразу, чтобы никто не потерял аккаунт. */
try { db.exec('ALTER TABLE users ADD COLUMN phone_verified INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
/* Версия сессий. Растёт, когда все выданные токены надо отозвать: сменили
   пароль, вышли на всех устройствах, аккаунт перешёл к настоящему владельцу
   почты. Токен со старой версией перестаёт пускать сразу, а не через 30 дней. */
try { db.exec('ALTER TABLE users ADD COLUMN token_ver INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
try { db.exec("UPDATE users SET phone_verified = 1 WHERE phone_verified = 0 AND email LIKE '%@phone.luxecanvas'"); } catch (_) {}
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_id ON users(google_id) WHERE google_id IS NOT NULL AND google_id != \'\''); } catch (_) {}
try { db.exec("ALTER TABLE reviews ADD COLUMN sku TEXT NOT NULL DEFAULT ''"); } catch (_) {}
try { db.exec('ALTER TABLE reviews ADD COLUMN user_id INTEGER'); } catch (_) {}
try { db.exec("ALTER TABLE reviews ADD COLUMN size TEXT NOT NULL DEFAULT ''"); } catch (_) {}
try { db.exec('ALTER TABLE reviews ADD COLUMN fit INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
try { db.exec("ALTER TABLE reviews ADD COLUMN photos_json TEXT NOT NULL DEFAULT '[]'"); } catch (_) {}
try { db.exec('ALTER TABLE reviews ADD COLUMN useful INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
try { db.exec('ALTER TABLE reviews ADD COLUMN verified INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
try { db.exec("ALTER TABLE reviews ADD COLUMN reply_text TEXT NOT NULL DEFAULT ''"); } catch (_) {}
try { db.exec("ALTER TABLE reviews ADD COLUMN reply_date TEXT NOT NULL DEFAULT ''"); } catch (_) {}
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS review_votes (
      review_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      PRIMARY KEY (review_id, user_id)
    )
  `);
} catch (_) {}

/* Фото товаров в заказах — по одному экземпляру на снимок (см. media.js,
   storeOrderPhoto). Таблица только добавляется: прежние заказы не трогаем. */
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS order_photos (
      hash TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
} catch (_) {}

function closeDb() {
  try { db.close(); } catch (_) {}
}

function reopenDb() {
  try { db.close(); } catch (_) {}
  db = openDb();
  module.exports.db = db;
  return db;
}

module.exports = { db, DB_PATH, DATA_DIR, closeDb, reopenDb };
