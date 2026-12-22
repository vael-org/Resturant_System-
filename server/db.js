// Database layer: schema, settings, helpers and seed data (uses Node's built-in SQLite).
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'restaurant.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

// ---------- schema migrations ----------
// Each entry runs once, in order; PRAGMA user_version records how many have run.
// Never edit an entry that has shipped: add a new one at the end.
const MIGRATIONS = [
  // 1: the original schema. Databases created before versioning already have it; IF NOT EXISTS makes this safe.
  `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS tables (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  table_number INTEGER NOT NULL UNIQUE,
  token TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  waiter_called_at TEXT,
  bill_requested_at TEXT
);

CREATE TABLE IF NOT EXISTS meals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  name_local TEXT,
  price REAL NOT NULL,
  category TEXT NOT NULL,
  photo TEXT,
  description TEXT,
  description_local TEXT,
  daily_limit INTEGER,              -- NULL/0 = unlimited
  sold_out_date TEXT,               -- business date on which it was manually marked out of stock
  deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- A meal is "available today" when a row exists for today's business date.
CREATE TABLE IF NOT EXISTS menu_days (
  business_date TEXT NOT NULL,
  meal_id INTEGER NOT NULL REFERENCES meals(id),
  PRIMARY KEY (business_date, meal_id)
);

CREATE TABLE IF NOT EXISTS visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  table_id INTEGER NOT NULL REFERENCES tables(id),
  started_at TEXT NOT NULL,
  closed_at TEXT,
  status TEXT NOT NULL DEFAULT 'open',          -- open / closed
  subtotal REAL, service_charge REAL, tax REAL, total REAL,
  payment_method TEXT,                           -- cash / qr / card
  paid_business_date TEXT
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  table_id INTEGER NOT NULL REFERENCES tables(id),
  visit_id INTEGER NOT NULL REFERENCES visits(id),
  business_date TEXT NOT NULL,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending',        -- pending / cooking / finished / cancelled
  payment_status TEXT NOT NULL DEFAULT 'unpaid', -- unpaid / paid
  payment_method TEXT,
  cancel_reason TEXT
);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  meal_id INTEGER NOT NULL REFERENCES meals(id),
  meal_name TEXT NOT NULL,                       -- snapshot so history survives renames
  quantity INTEGER NOT NULL,
  unit_price_at_order_time REAL NOT NULL,
  note TEXT,
  cancelled INTEGER NOT NULL DEFAULT 0,
  cancel_reason TEXT
);

CREATE TABLE IF NOT EXISTS daily_totals (
  business_date TEXT PRIMARY KEY,
  revenue REAL NOT NULL DEFAULT 0,
  orders_count INTEGER NOT NULL DEFAULT 0,
  items_sold INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,                            -- waiter / bill / soldout
  table_id INTEGER,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL,
  acknowledged_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  role TEXT NOT NULL,                            -- kitchen / owner
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_date ON orders(business_date);
CREATE INDEX IF NOT EXISTS idx_orders_visit ON orders(visit_id);
CREATE INDEX IF NOT EXISTS idx_items_order ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_visits_paid ON visits(paid_business_date);
`,
  // 2: staff sessions expire after a period without use.
  'ALTER TABLE sessions ADD COLUMN last_seen_at TEXT',
];
export const SCHEMA_VERSION = MIGRATIONS.length;

/** Applies the migrations this database hasn't had yet. Returns how many ran. */
export function migrate() {
  const current = db.prepare('PRAGMA user_version').get().user_version;
  if (current > SCHEMA_VERSION) {
    throw new Error(`Database schema version ${current} is newer than this app (${SCHEMA_VERSION}). Update the app.`);
  }
  for (let v = current; v < SCHEMA_VERSION; v++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return SCHEMA_VERSION - current;
}
migrate();

// ---------- helpers ----------
export const nowIso = () => new Date().toISOString();
export const randomToken = (bytes = 16) => crypto.randomBytes(bytes).toString('hex');
export const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function hashSecret(secret) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(secret), salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

export function verifySecret(secret, stored) {
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  const test = crypto.scryptSync(String(secret), salt, 32);
  const expected = Buffer.from(hash, 'hex');
  return test.length === expected.length && crypto.timingSafeEqual(test, expected);
}

// ---------- settings ----------
const DEFAULT_SETTINGS = {
  restaurant_name: 'Baan Aroi Kitchen',
  logo: '',
  currency_code: 'THB',
  currency_symbol: '฿',
  opening_hours: '10:00 – 22:00',
  timezone: 'Asia/Bangkok',
  day_cutoff_hour: '4',        // the business day rolls over at 04:00 local time
  tax_percent: '0',
  service_percent: '0',
  base_url: '',                // public URL used in QR codes; empty = auto-detect LAN address
  local_language_name: 'ไทย',
};

const getStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
const setStmt = db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');

export function getSetting(key) {
  const row = getStmt.get(key);
  return row ? row.value : DEFAULT_SETTINGS[key];
}
export function setSetting(key, value) { setStmt.run(key, String(value ?? '')); }
export function allSettings() {
  const out = { ...DEFAULT_SETTINGS };
  for (const row of db.prepare('SELECT key, value FROM settings').all()) out[row.key] = row.value;
  delete out.owner_password;
  delete out.kitchen_pin;
  return out;
}

// ---------- time / business day ----------
const dateFmtCache = new Map();
function fmt(tz, opts) {
  const key = tz + JSON.stringify(opts);
  if (!dateFmtCache.has(key)) dateFmtCache.set(key, new Intl.DateTimeFormat('en-CA', { timeZone: tz, ...opts }));
  return dateFmtCache.get(key);
}

/** The restaurant's "today" (YYYY-MM-DD) in its timezone, shifted by the closing-time cutoff. */
export function businessDate(date = new Date()) {
  const cutoff = Number(getSetting('day_cutoff_hour')) || 0;
  const shifted = new Date(date.getTime() - cutoff * 3600 * 1000);
  return fmt(getSetting('timezone'), { year: 'numeric', month: '2-digit', day: '2-digit' }).format(shifted);
}

export function localHour(iso) {
  return Number(fmt(getSetting('timezone'), { hour: '2-digit', hourCycle: 'h23' }).format(new Date(iso)));
}

export function addDays(ymd, n) {
  const d = new Date(ymd + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ---------- first-run setup ----------
// A fresh install starts with these; the owner must replace both before the app can be used.
export const DEFAULT_OWNER_PASSWORD = 'admin123';
export const DEFAULT_KITCHEN_PIN = '1234';
let setupPending = null;

/** Recomputes whether either secret is still the default (scrypt is slow, so the answer is cached). */
export function refreshSetupState() {
  setupPending = verifySecret(DEFAULT_OWNER_PASSWORD, getSetting('owner_password'))
    || verifySecret(DEFAULT_KITCHEN_PIN, getSetting('kitchen_pin'));
  return setupPending;
}
export function setupRequired() {
  return setupPending ?? refreshSetupState();
}

// ---------- backups ----------
// A full, consistent copy of the database (VACUUM INTO works while the app is running).
// Uploaded photos live in UPLOAD_DIR and are copied by the offsite backup, not here.
export const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUPS_KEPT = 14;

/** Writes data/backups/restaurant-<date>.db (replacing one from the same day) and keeps the newest 14. */
export function runBackup(date = businessDate()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Invalid backup date: ${date}`);
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const file = path.join(BACKUP_DIR, `restaurant-${date}.db`);
  const tmp = `${file}.tmp`;
  fs.rmSync(tmp, { force: true });
  db.prepare('VACUUM INTO ?').run(tmp);
  fs.renameSync(tmp, file);
  const old = fs.readdirSync(BACKUP_DIR).filter((f) => /^restaurant-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().slice(0, -BACKUPS_KEPT);
  for (const f of old) fs.rmSync(path.join(BACKUP_DIR, f), { force: true });
  return file;
}

// ---------- seed ----------
function seed() {
  const hasTables = db.prepare('SELECT COUNT(*) AS c FROM tables').get().c;
  if (!getStmt.get('owner_password')) setSetting('owner_password', hashSecret(DEFAULT_OWNER_PASSWORD));
  if (!getStmt.get('kitchen_pin')) setSetting('kitchen_pin', hashSecret(DEFAULT_KITCHEN_PIN));
  if (hasTables) return;

  const insTable = db.prepare('INSERT INTO tables(table_number, token) VALUES(?, ?)');
  for (let n = 1; n <= 7; n++) insTable.run(n, randomToken(8));

  const meals = [
    ['Pad Thai with Shrimp', 'ผัดไทยกุ้งสด', 90, 'Noodles', 'padthai', 'Stir-fried rice noodles, tamarind sauce, peanuts and fresh shrimp.', 'เส้นจันท์ผัดซอสมะขาม ถั่วลิสง และกุ้งสด', null],
    ['Boat Noodle Soup', 'ก๋วยเตี๋ยวเรือ', 60, 'Noodles', 'boatnoodle', 'Rich dark broth with beef, herbs and thin rice noodles.', 'น้ำซุปเข้มข้น เนื้อวัว สมุนไพร เส้นเล็ก', null],
    ['Khao Soi Chicken', 'ข้าวซอยไก่', 80, 'Noodles', 'khaosoi', 'Northern curry noodle soup with crispy egg noodles.', 'ข้าวซอยแกงกะทิสูตรเหนือ หมี่กรอบ', 15],
    ['Basil Pork with Fried Egg', 'ข้าวกะเพราหมูสับไข่ดาว', 70, 'Rice', 'krapow', 'Minced pork stir-fried with holy basil and chili, on rice.', 'หมูสับผัดกะเพรา พริก ราดข้าว', null],
    ['Green Curry Chicken', 'แกงเขียวหวานไก่', 85, 'Rice', 'greencurry', 'Coconut green curry with Thai eggplant, served with rice.', 'แกงเขียวหวานกะทิ มะเขือเปราะ เสิร์ฟพร้อมข้าว', null],
    ['Pineapple Fried Rice', 'ข้าวผัดสับปะรด', 85, 'Rice', 'friedrice', 'Fried rice with pineapple, cashew nuts and raisins.', 'ข้าวผัดสับปะรด เม็ดมะม่วงหิมพานต์ ลูกเกด', null],
    ['Thai Iced Tea', 'ชาไทยเย็น', 40, 'Drinks', 'thaitea', 'Sweet creamy Thai tea over ice.', 'ชาไทยหวานมัน ใส่น้ำแข็ง', null],
    ['Fresh Coconut', 'มะพร้าวน้ำหอม', 50, 'Drinks', 'coconut', 'Chilled young coconut, served whole.', 'มะพร้าวน้ำหอมเย็นๆ ทั้งลูก', 10],
    ['Lime Soda', 'น้ำมะนาวโซดา', 35, 'Drinks', 'limesoda', 'Freshly squeezed lime with soda water.', 'มะนาวคั้นสดผสมโซดา', null],
    ['Mango Sticky Rice', 'ข้าวเหนียวมะม่วง', 90, 'Desserts', 'mango', 'Sweet mango with coconut sticky rice.', 'มะม่วงสุกกับข้าวเหนียวมูน', 12],
    ['Coconut Ice Cream', 'ไอศกรีมกะทิ', 45, 'Desserts', 'icecream', 'Homemade coconut ice cream with peanuts.', 'ไอศกรีมกะทิโฮมเมด โรยถั่ว', null],
    ['Fresh Spring Rolls', 'ปอเปี๊ยะสด', 60, 'Starters', 'springroll', 'Rice paper rolls with herbs, vermicelli and sweet tamarind dip.', 'ปอเปี๊ยะสดผักสมุนไพร เส้นหมี่ ราดน้ำจิ้มมะขาม', null],
    ['Chicken Satay', 'สะเต๊ะไก่', 80, 'Starters', 'satay', 'Grilled turmeric chicken skewers with peanut sauce and ajad.', 'ไก่สะเต๊ะย่าง เสิร์ฟพร้อมน้ำจิ้มถั่วและอาจาด', null],
    ['Thai Fish Cakes', 'ทอดมันปลา', 75, 'Starters', 'fishcake', 'Red curry fish cakes with long beans and cucumber relish.', 'ทอดมันปลากราย ถั่วฝักยาว น้ำจิ้มอาจาด', null],
    ['Crispy Shrimp Wontons', 'เกี๊ยวกุ้งทอด', 65, 'Starters', 'wonton', 'Golden fried wontons filled with shrimp and pork.', 'เกี๊ยวทอดกรอบไส้กุ้งและหมู', null],
    ['Tom Yum Goong', 'ต้มยำกุ้ง', 120, 'Soups & Salads', 'tomyum', 'Hot and sour prawn soup with lemongrass, galangal and lime.', 'ต้มยำกุ้งน้ำข้น ตะไคร้ ข่า มะนาว', null],
    ['Tom Kha Gai', 'ต้มข่าไก่', 100, 'Soups & Salads', 'tomkha', 'Creamy coconut galangal soup with chicken and mushrooms.', 'ต้มข่าไก่กะทิ เห็ด ข่าอ่อน', null],
    ['Green Papaya Salad', 'ส้มตำไทย', 60, 'Soups & Salads', 'somtam', 'Pounded papaya with lime, chili, peanuts and dried shrimp.', 'ส้มตำมะละกอ มะนาว พริก ถั่วลิสง กุ้งแห้ง', null],
    ['Spicy Minced Pork Salad', 'ลาบหมู', 80, 'Soups & Salads', 'larb', 'Isan-style minced pork with toasted rice, mint and chili.', 'ลาบหมูสไตล์อีสาน ข้าวคั่ว ใบสะระแหน่', null],
    ['Massaman Beef Curry', 'แกงมัสมั่นเนื้อ', 120, 'Rice', 'massaman', 'Slow-cooked beef in mild massaman curry with potato, served with rice.', 'เนื้อตุ๋นแกงมัสมั่น มันฝรั่ง เสิร์ฟพร้อมข้าว', 10],
    ['Garlic Pepper Pork', 'หมูกระเทียมพริกไทย', 75, 'Rice', 'garlicpork', 'Pork stir-fried with crispy garlic and black pepper, on rice.', 'หมูผัดกระเทียมพริกไทย ราดข้าว', null],
    ['Hainanese Chicken Rice', 'ข้าวมันไก่', 65, 'Rice', 'chickenrice', 'Poached chicken on fragrant rice with ginger soy sauce.', 'ไก่ต้มบนข้าวมัน น้ำจิ้มเต้าเจี้ยว', 20],
    ['Pad See Ew', 'ผัดซีอิ๊ว', 75, 'Noodles', 'padseeew', 'Wide rice noodles with egg, Chinese broccoli and dark soy.', 'เส้นใหญ่ผัดซีอิ๊ว ไข่ คะน้า', null],
    ['Drunken Noodles', 'ผัดขี้เมา', 80, 'Noodles', 'drunken', 'Spicy wide noodles with basil, chili and seafood.', 'เส้นใหญ่ผัดขี้เมาทะเล ใบกะเพรา พริก', null],
    ['Rad Na Pork', 'ราดหน้าหมู', 75, 'Noodles', 'radna', 'Charred wide noodles in a silky gravy with pork and greens.', 'เส้นใหญ่ราดหน้าหมูหมัก คะน้า น้ำข้น', null],
    ['Thai Iced Coffee', 'กาแฟเย็น', 45, 'Drinks', 'coffee', 'Strong Thai coffee with condensed milk over ice.', 'กาแฟเย็นนมข้นหวาน', null],
    ['Butterfly Pea Lemonade', 'อัญชันมะนาว', 45, 'Drinks', 'butterflypea', 'Blue butterfly pea tea that turns purple with lime.', 'น้ำอัญชันมะนาว สีม่วงสดใส', null],
    ['Watermelon Smoothie', 'แตงโมปั่น', 50, 'Drinks', 'watermelon', 'Fresh watermelon blended with ice.', 'แตงโมปั่นสดเย็นชื่นใจ', null],
    ['Bananas in Coconut Milk', 'กล้วยบวชชี', 45, 'Desserts', 'banana', 'Warm bananas simmered in sweet coconut milk.', 'กล้วยน้ำว้าต้มในน้ำกะทิหวาน', null],
    ['Thai Tea Crepe Cake', 'เครปเค้กชาไทย', 70, 'Desserts', 'crepecake', 'Layered crepe cake with Thai tea cream.', 'เครปเค้กชั้นๆ ครีมชาไทย', 8],
    ['Pandan Custard Toast', 'ขนมปังสังขยาใบเตย', 55, 'Desserts', 'pandan', 'Thick toast with homemade pandan custard dip.', 'ขนมปังปิ้งหนานุ่ม จิ้มสังขยาใบเตยโฮมเมด', null],
  ];
  const insMeal = db.prepare(`INSERT INTO meals(name, name_local, price, category, photo, description, description_local, daily_limit, created_at)
                              VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insMenu = db.prepare('INSERT OR IGNORE INTO menu_days(business_date, meal_id) VALUES(?, ?)');
  const today = businessDate();
  tx(() => {
    for (const [name, local, price, cat, img, desc, descLocal, limit] of meals) {
      const r = insMeal.run(name, local, price, cat, `/img/meals/${img}.svg`, desc, descLocal, limit, nowIso());
      insMenu.run(today, r.lastInsertRowid);
      insMenu.run(addDays(today, -1), r.lastInsertRowid);
    }
  });
  console.log('Seeded 7 tables and', meals.length, 'sample meals.');
}
seed();
