// Restaurant QR ordering system — HTTP API + Socket.IO real-time server.
import express from 'express';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';
import QRCode from 'qrcode';
import {
  db, tx, nowIso, randomToken, round2, hashSecret, verifySecret,
  getSetting, setSetting, allSettings, businessDate, localHour, addDays, UPLOAD_DIR,
  setupRequired, refreshSetupState, DEFAULT_OWNER_PASSWORD, runBackup,
} from './db.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 3000;

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Only photo uploads need a large body; everything else is small JSON.
// The upload route reads its large body itself, after the owner check, so strangers can't make the server read 8 MB.
const UPLOAD_PATH = '/api/owner/upload';
const smallJson = express.json({ limit: '64kb' });
app.use((req, res, next) => (req.path === UPLOAD_PATH ? next() : smallJson(req, res, next)));
app.use(express.static(PUBLIC_DIR, { index: false }));
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '7d' }));

// ---------- pages ----------
const page = (file) => (req, res) => res.sendFile(path.join(PUBLIC_DIR, file));
app.get('/', page('index.html'));
app.get('/table/:number', page('customer.html'));
app.get('/kitchen', page('kitchen.html'));
app.get('/owner', page('owner.html'));
app.get('/owner/qr-print', page('qr-print.html'));

// ---------- errors ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const wrap = (fn) => (req, res, next) => {
  try {
    const out = fn(req, res);
    if (out instanceof Promise) out.then((v) => v !== undefined && res.json(v)).catch(next);
    else if (out !== undefined) res.json(out);
  } catch (e) { next(e); }
};

// ---------- auth ----------
// A staff session ends after this long without use; use is recorded at most once per TOUCH_MS.
const SESSION_IDLE_MS = 30 * 86400_000;
const SESSION_TOUCH_MS = 3600_000;

function sessionRole(token) {
  if (!token) return null;
  const row = db.prepare('SELECT role, created_at, last_seen_at FROM sessions WHERE token = ?').get(token);
  if (!row) return null;
  const lastUse = new Date(row.last_seen_at || row.created_at).getTime();
  const now = Date.now();
  if (!(now - lastUse < SESSION_IDLE_MS)) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  if (now - lastUse >= SESSION_TOUCH_MS) db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token = ?').run(nowIso(), token);
  return row.role;
}

export function purgeExpiredSessions() {
  const cutoff = new Date(Date.now() - SESSION_IDLE_MS).toISOString();
  db.prepare('DELETE FROM sessions WHERE COALESCE(last_seen_at, created_at) < ?').run(cutoff);
}
function bearer(req) {
  const h = req.get('authorization') || '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
}
const requireRole = (roles, { duringSetup = false } = {}) => (req, res, next) => {
  const role = sessionRole(bearer(req));
  if (!role || !roles.includes(role)) return res.status(401).json({ error: 'Please log in' });
  if (!duringSetup && setupRequired()) {
    return res.status(403).json({ error: 'The owner must finish the first-time setup first.', code: 'setup_required' });
  }
  req.role = role;
  next();
};
const staff = requireRole(['kitchen', 'owner']);
const owner = requireRole(['owner']);
const ownerDuringSetup = requireRole(['owner'], { duringSetup: true });

const PIN_RULE = /^\d{6,8}$/;
const PIN_RULE_TEXT = 'PIN must be 6–8 digits';
const PASSWORD_MIN = 8;

// ---------- rate limits (in memory; one server process) ----------
// Behind a reverse proxy, TRUST_PROXY (e.g. "loopback") makes req.ip the real client address.
// Express itself refuses these trust-everyone values at start; this check only makes the error message clear.
// (A hop count is accepted, but must equal the number of proxies in front exactly: see deploy/README.md.)
const trustProxy = process.env.TRUST_PROXY;
if (trustProxy && /(^|,)\s*(true|0\.0\.0\.0\/0|::\/0)\s*(,|$)/i.test(trustProxy)) {
  throw new Error(`TRUST_PROXY=${trustProxy} would trust every address. Use "loopback" or the proxy's own address.`);
}
app.set('trust proxy', !trustProxy ? false : /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy);

/** Fixed-window counter: at most `max` hits per key per window. */
function windowLimit({ max, windowMs }) {
  const hits = new Map();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (now - v.start >= windowMs) hits.delete(k);
  }, 60_000);
  sweep.unref();
  const current = (key) => {
    const now = Date.now();
    let rec = hits.get(key);
    if (!rec || now - rec.start >= windowMs) { rec = { count: 0, start: now }; hits.set(key, rec); }
    return rec;
  };
  return {
    full: (key) => current(key).count >= max,
    hit: (key) => { current(key).count += 1; },
  };
}

/** Failure counter: `max` failures within the window lock the key for `lockMs`. */
function failureLock({ max, windowMs, lockMs }) {
  const recs = new Map();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of recs) if (v.until <= now && now - v.first >= windowMs) recs.delete(k);
  }, 60_000);
  sweep.unref();
  return {
    locked: (key) => (recs.get(key)?.until || 0) > Date.now(),
    fail(key) {
      const now = Date.now();
      let rec = recs.get(key);
      if (!rec || now - rec.first >= windowMs) { rec = { count: 0, first: now, until: 0 }; recs.set(key, rec); }
      rec.count += 1;
      if (rec.count >= max) { rec.until = now + lockMs; rec.count = 0; rec.first = now; }
    },
    reset: (key) => recs.delete(key),
  };
}

// Customers in one restaurant usually share one public address, so the table is the main key.
const orderPerTable = windowLimit({ max: 10, windowMs: 10 * 60_000 });
const orderPerAddress = windowLimit({ max: 60, windowMs: 10 * 60_000 });
const CALL_REPEAT_MS = 30_000;

// Wrong PINs / passwords: per role and address, and per role overall (guessing from many addresses).
const loginPerAddress = failureLock({ max: 8, windowMs: 60_000, lockMs: 60_000 });
const loginPerRole = failureLock({ max: 20, windowMs: 10 * 60_000, lockMs: 5 * 60_000 });

function login(role, secretKey) {
  return wrap((req) => {
    const key = `${role}:${req.ip}`;
    if (loginPerRole.locked(role)) throw new HttpError(429, 'Too many wrong attempts. Logins are paused for a few minutes.');
    if (loginPerAddress.locked(key)) throw new HttpError(429, 'Too many attempts. Try again in a minute.');
    if (role === 'kitchen' && setupRequired()) {
      throw new HttpError(403, 'The owner must finish the first-time setup (new password and kitchen PIN) before the kitchen can sign in.');
    }
    const secret = req.body?.secret ?? '';
    if (!verifySecret(secret, getSetting(secretKey))) {
      loginPerAddress.fail(key);
      loginPerRole.fail(role);
      throw new HttpError(401, role === 'kitchen' ? 'Wrong PIN' : 'Wrong password');
    }
    loginPerAddress.reset(key);
    const token = randomToken(24);
    db.prepare('INSERT INTO sessions(token, role, created_at, last_seen_at) VALUES(?, ?, ?, ?)').run(token, role, nowIso(), nowIso());
    return role === 'owner' ? { token, role, setup_required: setupRequired() } : { token, role };
  });
}
app.post('/api/auth/kitchen', login('kitchen', 'kitchen_pin'));
app.post('/api/auth/owner', login('owner', 'owner_password'));
app.post('/api/auth/logout', wrap((req) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(bearer(req) || '');
  return { ok: true };
}));
app.get('/api/auth/me', wrap((req) => {
  const role = sessionRole(bearer(req));
  return role === 'owner' ? { role, setup_required: setupRequired() } : { role };
}));

// First-run setup: replaces the default owner password and kitchen PIN in one step.
app.post('/api/owner/setup', ownerDuringSetup, wrap((req) => {
  if (!setupRequired()) throw new HttpError(409, 'Setup is already done. Change the password or PIN in Settings.');
  const password = String(req.body?.password ?? '');
  const pin = String(req.body?.pin ?? '');
  if (password.length < PASSWORD_MIN) throw new HttpError(400, `Password must be at least ${PASSWORD_MIN} characters`);
  if (password === DEFAULT_OWNER_PASSWORD) throw new HttpError(400, 'Choose a password other than the default');
  if (!PIN_RULE.test(pin)) throw new HttpError(400, PIN_RULE_TEXT);
  setSetting('owner_password', hashSecret(password));
  setSetting('kitchen_pin', hashSecret(pin));
  refreshSetupState();
  db.prepare("DELETE FROM sessions WHERE NOT (role = 'owner' AND token = ?)").run(bearer(req));
  io.to('kitchen').emit('session:expired');
  return { ok: true };
}));

// ---------- domain helpers ----------
const getTableById = (id) => db.prepare('SELECT * FROM tables WHERE id = ?').get(id);
const getOpenVisit = (tableId) =>
  db.prepare("SELECT * FROM visits WHERE table_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(tableId);

/** Constant-time token comparison that never throws (byte lengths can differ from string lengths). */
function sameToken(given, expected) {
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(String(expected ?? ''));
  return a.length === b.length && b.length > 0 && crypto.timingSafeEqual(a, b);
}

function customerTable(req) {
  const t = db.prepare('SELECT * FROM tables WHERE table_number = ? AND active = 1').get(Number(req.params.number));
  const given = String(req.query.t || req.body?.t || '');
  if (!t || !sameToken(given, t.token)) {
    throw new HttpError(403, 'This QR code is not valid. Please scan the code on your table again.');
  }
  return t;
}

function soldCounts(date) {
  const rows = db.prepare(`
    SELECT oi.meal_id, SUM(oi.quantity) AS qty FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    WHERE o.business_date = ? AND o.status != 'cancelled' AND oi.cancelled = 0
    GROUP BY oi.meal_id`).all(date);
  return new Map(rows.map((r) => [r.meal_id, r.qty]));
}

/** All meals (or only today's menu) with live availability info. */
function mealsWithStatus({ onlyToday = false } = {}) {
  const today = businessDate();
  const sold = soldCounts(today);
  const onMenu = new Set(db.prepare('SELECT meal_id FROM menu_days WHERE business_date = ?').all(today).map((r) => r.meal_id));
  return db.prepare('SELECT * FROM meals WHERE deleted = 0 ORDER BY category, name').all()
    .filter((m) => !onlyToday || onMenu.has(m.id))
    .map((m) => {
      const soldToday = sold.get(m.id) || 0;
      const limit = m.daily_limit > 0 ? m.daily_limit : null;
      const remaining = limit ? Math.max(0, limit - soldToday) : null;
      const manualSoldOut = m.sold_out_date === today;
      return {
        ...m,
        is_available_today: onMenu.has(m.id),
        sold_count_today: soldToday,
        daily_limit: limit,
        remaining,
        manual_sold_out: manualSoldOut,
        sold_out: manualSoldOut || (limit !== null && remaining <= 0),
      };
    });
}

function chargesFor(subtotal) {
  const servicePct = Number(getSetting('service_percent')) || 0;
  const taxPct = Number(getSetting('tax_percent')) || 0;
  const service = round2(subtotal * servicePct / 100);
  const tax = round2((subtotal + service) * taxPct / 100);
  return { subtotal: round2(subtotal), service_percent: servicePct, service_charge: service, tax_percent: taxPct, tax, total: round2(subtotal + service + tax) };
}

function ordersWithItems(whereSql, params) {
  const orders = db.prepare(`
    SELECT o.*, t.table_number FROM orders o JOIN tables t ON t.id = o.table_id
    WHERE ${whereSql} ORDER BY o.created_at`).all(...params);
  if (!orders.length) return [];
  const ids = orders.map((o) => o.id);
  const items = db.prepare(`
    SELECT oi.*, m.name_local FROM order_items oi LEFT JOIN meals m ON m.id = oi.meal_id
    WHERE oi.order_id IN (${ids.map(() => '?').join(',')}) ORDER BY oi.id`).all(...ids);
  const byOrder = new Map(orders.map((o) => [o.id, { ...o, items: [], subtotal: 0, item_count: 0 }]));
  for (const it of items) {
    const o = byOrder.get(it.order_id);
    o.items.push(it);
    if (!it.cancelled && o.status !== 'cancelled') {
      o.subtotal = round2(o.subtotal + it.quantity * it.unit_price_at_order_time);
      o.item_count += it.quantity;
    }
  }
  return [...byOrder.values()];
}

function visitDetail(visit) {
  if (!visit) return null;
  const orders = ordersWithItems('o.visit_id = ?', [visit.id]);
  const subtotal = orders.reduce((s, o) => s + o.subtotal, 0);
  const table = getTableById(visit.table_id);
  const charges = visit.status === 'closed'
    ? { subtotal: visit.subtotal, service_charge: visit.service_charge, tax: visit.tax, total: visit.total,
        service_percent: Number(getSetting('service_percent')) || 0, tax_percent: Number(getSetting('tax_percent')) || 0 }
    : chargesFor(subtotal);
  return {
    ...visit,
    table_number: table.table_number,
    bill_requested_at: visit.status === 'open' ? table.bill_requested_at : null,
    waiter_called_at: visit.status === 'open' ? table.waiter_called_at : null,
    orders,
    ...charges,
  };
}

// Customers currently viewing each table's page (for the "Ordering" status).
const presence = new Map();

function tableStatuses() {
  const tables = db.prepare('SELECT * FROM tables WHERE active = 1 ORDER BY table_number').all();
  return tables.map((t) => {
    const visit = getOpenVisit(t.id);
    let status = 'empty';
    let total = 0;
    let activeOrders = 0;
    if (visit) {
      const d = visitDetail(visit);
      total = d.total;
      const live = d.orders.filter((o) => o.status !== 'cancelled');
      activeOrders = live.filter((o) => o.status === 'pending' || o.status === 'cooking').length;
      if (t.bill_requested_at) status = 'bill_requested';
      else if (activeOrders) status = 'waiting';
      else if (live.length) status = 'eating';
      else status = 'ordering';
    } else if ((presence.get(t.id) || 0) > 0) {
      status = 'ordering';
    }
    return {
      id: t.id, table_number: t.table_number, status, visit_id: visit?.id ?? null,
      total, active_orders: activeOrders,
      waiter_called_at: t.waiter_called_at, bill_requested_at: t.bill_requested_at,
    };
  });
}

/** Recalculate and store the daily totals row used by history charts. */
function recomputeDaily(date) {
  const rev = db.prepare("SELECT COALESCE(SUM(total), 0) AS r FROM visits WHERE status = 'closed' AND paid_business_date = ?").get(date).r;
  const oc = db.prepare("SELECT COUNT(*) AS c FROM orders WHERE business_date = ? AND status != 'cancelled'").get(date).c;
  const items = db.prepare(`SELECT COALESCE(SUM(oi.quantity), 0) AS q FROM order_items oi JOIN orders o ON o.id = oi.order_id
                            WHERE o.business_date = ? AND o.status != 'cancelled' AND oi.cancelled = 0`).get(date).q;
  db.prepare(`INSERT INTO daily_totals(business_date, revenue, orders_count, items_sold, updated_at) VALUES(?, ?, ?, ?, ?)
              ON CONFLICT(business_date) DO UPDATE SET revenue = excluded.revenue, orders_count = excluded.orders_count,
              items_sold = excluded.items_sold, updated_at = excluded.updated_at`).run(date, round2(rev), oc, items, nowIso());
}

function notify(type, tableId, message) {
  const r = db.prepare('INSERT INTO notifications(type, table_id, message, created_at) VALUES(?, ?, ?, ?)').run(type, tableId, message, nowIso());
  const n = db.prepare('SELECT n.*, t.table_number FROM notifications n LEFT JOIN tables t ON t.id = n.table_id WHERE n.id = ?').get(r.lastInsertRowid);
  io.to('staff').emit('notification', n);
}

// ---------- real-time broadcast helpers ----------
const emitMenu = () => io.emit('menu:changed');
const emitOrders = () => io.to('staff').emit('orders:changed');
const emitTables = () => io.to('owner').emit('tables:changed');
const emitVisit = (tableId) => io.to(`table:${tableId}`).emit('visit:changed');

// ---------- public ----------
app.get('/api/public/settings', wrap(() => {
  const s = allSettings();
  return {
    restaurant_name: s.restaurant_name, logo: s.logo, currency_code: s.currency_code, currency_symbol: s.currency_symbol,
    opening_hours: s.opening_hours, timezone: s.timezone, tax_percent: Number(s.tax_percent) || 0,
    service_percent: Number(s.service_percent) || 0, local_language_name: s.local_language_name,
    business_date: businessDate(),
  };
}));

// ---------- customer ----------
app.get('/api/customer/:number/menu', wrap((req) => {
  customerTable(req);
  return mealsWithStatus({ onlyToday: true }).map((m) => ({
    id: m.id, name: m.name, name_local: m.name_local, price: m.price, category: m.category, photo: m.photo,
    description: m.description, description_local: m.description_local, sold_out: m.sold_out, remaining: m.remaining,
  }));
}));

app.get('/api/customer/:number/visit', wrap((req) => {
  const t = customerTable(req);
  const d = visitDetail(getOpenVisit(t.id));
  return { table_number: t.table_number, visit: d };
}));

app.post('/api/customer/:number/orders', wrap((req) => {
  const t = customerTable(req);
  const tableKey = `table:${t.id}`;
  const addressKey = `ip:${req.ip}`;
  if (orderPerTable.full(tableKey) || orderPerAddress.full(addressKey)) {
    throw new HttpError(429, 'Too many orders in a short time. Please wait a few minutes or ask the staff.');
  }
  const raw = Array.isArray(req.body?.items) ? req.body.items : [];
  if (raw.length > 50) throw new HttpError(400, 'Too many lines in one order. Please split it up.');
  // Merge duplicates (same meal + same note) and validate input shape.
  const lines = [];
  for (const it of raw) {
    const mealId = Number(it.meal_id);
    const qty = Math.floor(Number(it.quantity));
    const note = String(it.note || '').trim().slice(0, 200);
    if (!mealId || !(qty > 0) || qty > 50) throw new HttpError(400, 'Invalid item in order');
    const same = lines.find((l) => l.mealId === mealId && l.note === note);
    if (same) same.qty += qty; else lines.push({ mealId, qty, note });
  }
  if (!lines.length) throw new HttpError(400, 'Your cart is empty');

  const result = tx(() => {
    const meals = new Map(mealsWithStatus({ onlyToday: true }).map((m) => [m.id, m]));
    const wanted = new Map();
    for (const l of lines) wanted.set(l.mealId, (wanted.get(l.mealId) || 0) + l.qty);
    for (const [mealId, qty] of wanted) {
      const m = meals.get(mealId);
      if (!m || m.sold_out) throw new HttpError(409, `${m ? m.name : 'An item'} is sold out. Please remove it from your cart.`);
      if (m.remaining !== null && qty > m.remaining) throw new HttpError(409, `Only ${m.remaining} × ${m.name} left today.`);
    }
    let visit = getOpenVisit(t.id);
    if (!visit) {
      const r = db.prepare("INSERT INTO visits(table_id, started_at, status) VALUES(?, ?, 'open')").run(t.id, nowIso());
      visit = { id: r.lastInsertRowid };
    }
    const date = businessDate();
    const o = db.prepare("INSERT INTO orders(table_id, visit_id, business_date, created_at, status) VALUES(?, ?, ?, ?, 'pending')")
      .run(t.id, visit.id, date, nowIso());
    const ins = db.prepare('INSERT INTO order_items(order_id, meal_id, meal_name, quantity, unit_price_at_order_time, note) VALUES(?, ?, ?, ?, ?, ?)');
    for (const l of lines) {
      const m = meals.get(l.mealId);
      ins.run(o.lastInsertRowid, m.id, m.name, l.qty, m.price, l.note || null);
    }
    recomputeDaily(date);
    return { order_id: Number(o.lastInsertRowid) };
  });
  orderPerTable.hit(tableKey);
  orderPerAddress.hit(addressKey);

  io.to('staff').emit('order:new', { order_id: result.order_id, table_number: t.table_number });
  emitOrders(); emitTables(); emitVisit(t.id); emitMenu();
  return result;
}));

function customerCall(type) {
  return wrap((req) => {
    const t = customerTable(req);
    const col = type === 'waiter' ? 'waiter_called_at' : 'bill_requested_at';
    if (type === 'bill' && !getOpenVisit(t.id)) throw new HttpError(400, 'There is no bill yet for this table.');
    // Repeated taps within a short time don't raise new alerts.
    if (t[col] && Date.now() - new Date(t[col]).getTime() < CALL_REPEAT_MS) return { ok: true };
    db.prepare(`UPDATE tables SET ${col} = ? WHERE id = ?`).run(nowIso(), t.id);
    notify(type, t.id, type === 'waiter' ? `Table ${t.table_number} is calling a waiter` : `Table ${t.table_number} requested the bill`);
    emitTables(); emitVisit(t.id);
    return { ok: true };
  });
}
app.post('/api/customer/:number/call-waiter', customerCall('waiter'));
app.post('/api/customer/:number/request-bill', customerCall('bill'));

// ---------- staff (kitchen + owner) ----------
app.get('/api/staff/orders', staff, wrap((req) => {
  if (req.query.scope === 'completed') {
    return ordersWithItems("o.status = 'finished' AND o.business_date = ?", [businessDate()]).reverse();
  }
  return ordersWithItems("o.status IN ('pending', 'cooking') AND o.payment_status = 'unpaid'", []);
}));

const PAID_LOCKED = 'This order is paid and closed. It can no longer be changed.';

app.post('/api/staff/orders/:id/status', staff, wrap((req) => {
  const { status } = req.body || {};
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(req.params.id));
  if (!o) throw new HttpError(404, 'Order not found');
  if (o.payment_status === 'paid') throw new HttpError(409, PAID_LOCKED);
  const allowed = { pending: ['cooking'], cooking: ['finished', 'pending'], finished: ['cooking'] };
  if (!allowed[o.status]?.includes(status)) throw new HttpError(409, `Cannot change order from ${o.status} to ${status}`);
  const col = status === 'cooking' ? ', started_at = COALESCE(started_at, ?), finished_at = NULL' : status === 'finished' ? ', finished_at = ?' : ', started_at = NULL, finished_at = ?';
  db.prepare(`UPDATE orders SET status = ?${col} WHERE id = ?`).run(status, status === 'pending' ? null : nowIso(), o.id);
  emitOrders(); emitTables(); emitVisit(o.table_id);
  return { ok: true };
}));

app.get('/api/staff/menu', staff, wrap(() => mealsWithStatus({ onlyToday: true })));

app.post('/api/staff/meals/:id/soldout', staff, wrap((req) => {
  const m = db.prepare('SELECT * FROM meals WHERE id = ? AND deleted = 0').get(Number(req.params.id));
  if (!m) throw new HttpError(404, 'Meal not found');
  const soldOut = !!req.body?.sold_out;
  db.prepare('UPDATE meals SET sold_out_date = ? WHERE id = ?').run(soldOut ? businessDate() : null, m.id);
  if (soldOut) notify('soldout', null, `${req.role === 'kitchen' ? 'Kitchen' : 'Owner'} marked "${m.name}" as out of stock`);
  emitMenu();
  return { ok: true };
}));

app.get('/api/staff/notifications', staff, wrap(() =>
  db.prepare(`SELECT n.*, t.table_number FROM notifications n LEFT JOIN tables t ON t.id = n.table_id
              WHERE n.acknowledged_at IS NULL ORDER BY n.id DESC LIMIT 50`).all()));

app.post('/api/staff/notifications/:id/ack', staff, wrap((req) => {
  const n = db.prepare('SELECT * FROM notifications WHERE id = ?').get(Number(req.params.id));
  if (!n) throw new HttpError(404, 'Not found');
  db.prepare('UPDATE notifications SET acknowledged_at = ? WHERE id = ?').run(nowIso(), n.id);
  if (n.type === 'waiter' && n.table_id) {
    db.prepare('UPDATE tables SET waiter_called_at = NULL WHERE id = ?').run(n.table_id);
    emitVisit(n.table_id);
  }
  io.to('staff').emit('notifications:changed');
  emitTables();
  return { ok: true };
}));

// ---------- owner: overview ----------
app.get('/api/owner/overview', owner, wrap(() => {
  const today = businessDate();
  recomputeDaily(today);
  const totals = db.prepare('SELECT * FROM daily_totals WHERE business_date = ?').get(today);
  const orders = ordersWithItems('o.business_date = ?', [today]);
  const unpaid = orders.filter((o) => o.payment_status === 'unpaid' && o.status !== 'cancelled').reduce((s, o) => s + o.subtotal, 0);
  const tables = tableStatuses();
  const byTable = tables.map((t) => {
    const list = orders.filter((o) => o.table_id === t.id);
    return { table_number: t.table_number, table_id: t.id, orders: list, subtotal: round2(list.reduce((s, o) => s + o.subtotal, 0)) };
  });
  return {
    business_date: today,
    revenue: totals.revenue,
    unpaid: round2(unpaid),
    orders_count: totals.orders_count,
    items_sold: totals.items_sold,
    tables,
    by_table: byTable,
  };
}));

// ---------- owner: menu management ----------
app.get('/api/owner/meals', owner, wrap(() => mealsWithStatus()));

function mealFields(body) {
  const name = String(body.name || '').trim();
  const price = Number(body.price);
  const category = String(body.category || '').trim();
  if (!name) throw new HttpError(400, 'Name is required');
  if (!(price >= 0)) throw new HttpError(400, 'Price must be a positive number');
  if (!category) throw new HttpError(400, 'Category is required');
  const limit = body.daily_limit === '' || body.daily_limit == null ? null : Math.max(0, Math.floor(Number(body.daily_limit))) || null;
  return [name, String(body.name_local || '').trim() || null, round2(price), category, body.photo || null,
    String(body.description || '').trim() || null, String(body.description_local || '').trim() || null, limit];
}

app.post('/api/owner/meals', owner, wrap((req) => {
  const f = mealFields(req.body || {});
  const r = db.prepare(`INSERT INTO meals(name, name_local, price, category, photo, description, description_local, daily_limit, created_at)
                        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...f, nowIso());
  if (req.body.is_available_today) db.prepare('INSERT OR IGNORE INTO menu_days VALUES(?, ?)').run(businessDate(), r.lastInsertRowid);
  emitMenu();
  return { id: Number(r.lastInsertRowid) };
}));

app.put('/api/owner/meals/:id', owner, wrap((req) => {
  const f = mealFields(req.body || {});
  const r = db.prepare(`UPDATE meals SET name = ?, name_local = ?, price = ?, category = ?, photo = ?, description = ?,
                        description_local = ?, daily_limit = ? WHERE id = ? AND deleted = 0`).run(...f, Number(req.params.id));
  if (!r.changes) throw new HttpError(404, 'Meal not found');
  emitMenu();
  return { ok: true };
}));

app.delete('/api/owner/meals/:id', owner, wrap((req) => {
  const id = Number(req.params.id);
  db.prepare('UPDATE meals SET deleted = 1 WHERE id = ?').run(id); // soft delete keeps order history intact
  db.prepare('DELETE FROM menu_days WHERE meal_id = ? AND business_date >= ?').run(id, businessDate());
  emitMenu();
  return { ok: true };
}));

app.post('/api/owner/meals/:id/available', owner, wrap((req) => {
  const id = Number(req.params.id);
  const today = businessDate();
  if (!db.prepare('SELECT id FROM meals WHERE id = ? AND deleted = 0').get(id)) throw new HttpError(404, 'Meal not found');
  if (req.body?.available) {
    db.prepare('INSERT OR IGNORE INTO menu_days VALUES(?, ?)').run(today, id);
  } else {
    db.prepare('DELETE FROM menu_days WHERE business_date = ? AND meal_id = ?').run(today, id);
  }
  emitMenu();
  return { ok: true };
}));

app.post('/api/owner/menu/copy-yesterday', owner, wrap(() => {
  const today = businessDate();
  // "Yesterday" = the most recent previous day that had a menu (skips closed days).
  const prev = db.prepare('SELECT MAX(business_date) AS d FROM menu_days WHERE business_date < ?').get(today).d;
  if (!prev) throw new HttpError(404, 'No previous menu found');
  const r = db.prepare(`INSERT OR IGNORE INTO menu_days(business_date, meal_id)
                        SELECT ?, md.meal_id FROM menu_days md JOIN meals m ON m.id = md.meal_id
                        WHERE md.business_date = ? AND m.deleted = 0`).run(today, prev);
  emitMenu();
  return { copied_from: prev, added: r.changes };
}));

app.post(UPLOAD_PATH, owner, express.json({ limit: '8mb' }), wrap((req) => {
  // No SVG: it can carry script and is served from this site.
  const m = /^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/.exec(req.body?.data || '');
  if (!m) throw new HttpError(400, 'Please upload a PNG, JPG, WEBP or GIF image');
  const ext = { png: 'png', jpg: 'jpg', jpeg: 'jpg', webp: 'webp', gif: 'gif' }[m[1]];
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 5 * 1024 * 1024) throw new HttpError(400, 'Image too large (max 5 MB)');
  const name = `${Date.now()}-${randomToken(4)}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  return { url: `/uploads/${name}` };
}));

// ---------- owner: billing ----------
app.get('/api/owner/bills', owner, wrap(() =>
  db.prepare("SELECT * FROM visits WHERE status = 'open' ORDER BY started_at").all().map(visitDetail)
    .sort((a, b) => a.table_number - b.table_number)));

app.get('/api/owner/visits/:id', owner, wrap((req) => {
  const v = db.prepare('SELECT * FROM visits WHERE id = ?').get(Number(req.params.id));
  if (!v) throw new HttpError(404, 'Bill not found');
  return visitDetail(v);
}));

app.post('/api/owner/visits/:id/pay', owner, wrap((req) => {
  const method = req.body?.method;
  if (!['cash', 'qr', 'card'].includes(method)) throw new HttpError(400, 'Choose a payment method');
  const result = tx(() => {
    const v = db.prepare("SELECT * FROM visits WHERE id = ? AND status = 'open'").get(Number(req.params.id));
    if (!v) throw new HttpError(404, 'This bill is already closed');
    const d = visitDetail(v);
    const date = businessDate();
    db.prepare(`UPDATE visits SET status = 'closed', closed_at = ?, subtotal = ?, service_charge = ?, tax = ?, total = ?,
                payment_method = ?, paid_business_date = ? WHERE id = ?`)
      .run(nowIso(), d.subtotal, d.service_charge, d.tax, d.total, method, date, v.id);
    db.prepare("UPDATE orders SET payment_status = 'paid', payment_method = ? WHERE visit_id = ? AND status != 'cancelled'").run(method, v.id);
    // Anything still in the kitchen queue is considered served once the table pays.
    db.prepare("UPDATE orders SET status = 'finished', finished_at = COALESCE(finished_at, ?) WHERE visit_id = ? AND status IN ('pending', 'cooking')").run(nowIso(), v.id);
    db.prepare('UPDATE tables SET waiter_called_at = NULL, bill_requested_at = NULL WHERE id = ?').run(v.table_id);
    db.prepare("UPDATE notifications SET acknowledged_at = ? WHERE table_id = ? AND acknowledged_at IS NULL").run(nowIso(), v.table_id);
    recomputeDaily(date);
    return { visit: v, receipt: visitDetail(db.prepare('SELECT * FROM visits WHERE id = ?').get(v.id)) };
  });
  io.to(`table:${result.visit.table_id}`).emit('visit:closed');
  emitOrders(); emitTables(); io.to('staff').emit('notifications:changed');
  return result.receipt;
}));

app.post('/api/owner/orders/:id/cancel', owner, wrap((req) => {
  const reason = String(req.body?.reason || '').trim();
  if (!reason) throw new HttpError(400, 'Please give a reason');
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(req.params.id));
  if (!o) throw new HttpError(404, 'Order not found');
  if (o.payment_status === 'paid') throw new HttpError(409, PAID_LOCKED);
  if (o.status !== 'pending') throw new HttpError(409, 'Only orders that have not started cooking can be cancelled');
  db.prepare("UPDATE orders SET status = 'cancelled', cancel_reason = ? WHERE id = ?").run(reason, o.id);
  recomputeDaily(o.business_date);
  emitOrders(); emitTables(); emitVisit(o.table_id); emitMenu();
  return { ok: true };
}));

app.post('/api/owner/order-items/:id/cancel', owner, wrap((req) => {
  const reason = String(req.body?.reason || '').trim();
  if (!reason) throw new HttpError(400, 'Please give a reason');
  const it = db.prepare('SELECT oi.*, o.status AS order_status, o.payment_status, o.table_id, o.business_date FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.id = ?')
    .get(Number(req.params.id));
  if (!it) throw new HttpError(404, 'Item not found');
  if (it.payment_status === 'paid') throw new HttpError(409, PAID_LOCKED);
  if (it.order_status !== 'pending') throw new HttpError(409, 'Only items that have not started cooking can be cancelled');
  tx(() => {
    db.prepare('UPDATE order_items SET cancelled = 1, cancel_reason = ? WHERE id = ?').run(reason, it.id);
    const left = db.prepare('SELECT COUNT(*) AS c FROM order_items WHERE order_id = ? AND cancelled = 0').get(it.order_id).c;
    if (!left) db.prepare("UPDATE orders SET status = 'cancelled', cancel_reason = ? WHERE id = ?").run(reason, it.order_id);
    recomputeDaily(it.business_date);
  });
  emitOrders(); emitTables(); emitVisit(it.table_id); emitMenu();
  return { ok: true };
}));

app.post('/api/owner/tables/:id/clear-requests', owner, wrap((req) => {
  const id = Number(req.params.id);
  db.prepare('UPDATE tables SET waiter_called_at = NULL, bill_requested_at = NULL WHERE id = ?').run(id);
  db.prepare('UPDATE notifications SET acknowledged_at = ? WHERE table_id = ? AND acknowledged_at IS NULL').run(nowIso(), id);
  // An open visit with no live orders (e.g. everything cancelled) is closed so the table resets.
  const v = getOpenVisit(id);
  if (v && !db.prepare("SELECT COUNT(*) AS c FROM orders WHERE visit_id = ? AND status != 'cancelled'").get(v.id).c) {
    db.prepare("UPDATE visits SET status = 'closed', closed_at = ?, subtotal = 0, service_charge = 0, tax = 0, total = 0 WHERE id = ?").run(nowIso(), v.id);
    io.to(`table:${id}`).emit('visit:closed');
  }
  emitTables(); emitVisit(id); io.to('staff').emit('notifications:changed');
  return { ok: true };
}));

// ---------- owner: history & reports ----------
const MAX_RANGE_DAYS = 366;
function rangeParams(q) {
  const today = businessDate();
  const re = /^\d{4}-\d{2}-\d{2}$/;
  const from = re.test(q.from || '') ? q.from : addDays(today, -6);
  const to = re.test(q.to || '') ? q.to : today;
  const r = { from: from <= to ? from : to, to: from <= to ? to : from, table: Number(q.table) || null };
  const days = (new Date(r.to + 'T12:00:00Z') - new Date(r.from + 'T12:00:00Z')) / 86400_000;
  if (!(days <= MAX_RANGE_DAYS - 1)) throw new HttpError(400, `Please choose at most ${MAX_RANGE_DAYS} days`);
  return r;
}

function historyOrders({ from, to, table }) {
  const where = ['o.business_date BETWEEN ? AND ?'];
  const params = [from, to];
  if (table) { where.push('t.table_number = ?'); params.push(table); }
  return ordersWithItems(where.join(' AND '), params);
}

app.get('/api/owner/history', owner, wrap((req) => {
  const r = rangeParams(req.query);
  const orders = historyOrders(r);
  const revenueRows = r.table
    ? db.prepare(`SELECT v.paid_business_date AS d, SUM(v.total) AS revenue FROM visits v JOIN tables t ON t.id = v.table_id
                  WHERE v.status = 'closed' AND v.paid_business_date BETWEEN ? AND ? AND t.table_number = ? GROUP BY d`).all(r.from, r.to, r.table)
    : db.prepare(`SELECT paid_business_date AS d, SUM(total) AS revenue FROM visits
                  WHERE status = 'closed' AND paid_business_date BETWEEN ? AND ? GROUP BY d`).all(r.from, r.to);
  const revenue = new Map(revenueRows.map((x) => [x.d, x.revenue]));
  const days = new Map();
  for (let d = r.to; d >= r.from; d = addDays(d, -1)) days.set(d, { date: d, revenue: round2(revenue.get(d) || 0), orders_count: 0, items_sold: 0, tables: {} });
  for (const o of orders) {
    const day = days.get(o.business_date);
    if (!day) continue;
    (day.tables[o.table_number] ||= []).push(o);
    if (o.status !== 'cancelled') { day.orders_count += 1; day.items_sold += o.item_count; }
  }
  const list = [...days.values()];
  return {
    ...r,
    totals: {
      revenue: round2(list.reduce((s, d) => s + d.revenue, 0)),
      orders_count: list.reduce((s, d) => s + d.orders_count, 0),
      items_sold: list.reduce((s, d) => s + d.items_sold, 0),
    },
    days: list,
  };
}));

app.get('/api/owner/reports', owner, wrap((req) => {
  const r = rangeParams(req.query);
  const today = businessDate();
  // Keep the cached daily totals fresh for the chart windows.
  const start = addDays(today, -370);
  const dates = db.prepare(`SELECT DISTINCT business_date AS d FROM orders WHERE business_date >= ?
                            UNION SELECT DISTINCT paid_business_date FROM visits WHERE paid_business_date >= ?`).all(start, start);
  for (const { d } of dates) if (d) recomputeDaily(d);
  const totals = new Map(db.prepare('SELECT * FROM daily_totals WHERE business_date >= ?').all(start).map((x) => [x.business_date, x]));

  // Last 12 weeks (Mon–Sun) and last 12 months.
  const weekly = [];
  const dow = (new Date(today + 'T12:00:00Z').getUTCDay() + 6) % 7;
  let monday = addDays(today, -dow);
  for (let w = 0; w < 12; w++) {
    let rev = 0, cnt = 0;
    for (let i = 0; i < 7; i++) { const t = totals.get(addDays(monday, i)); if (t) { rev += t.revenue; cnt += t.orders_count; } }
    weekly.unshift({ label: `${Number(monday.slice(8))}/${Number(monday.slice(5, 7))}`, start: monday, revenue: round2(rev), orders: cnt });
    monday = addDays(monday, -7);
  }
  const monthly = [];
  const [ty, tm] = today.split('-').map(Number);
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(ty, tm - 1 - i, 1));
    const key = d.toISOString().slice(0, 7);
    let rev = 0, cnt = 0;
    for (const [date, t] of totals) if (date.startsWith(key)) { rev += t.revenue; cnt += t.orders_count; }
    monthly.push({ label: d.toLocaleString('en', { month: 'short', timeZone: 'UTC' }) + (d.getUTCMonth() === 0 ? ` ${d.getUTCFullYear()}` : ''), month: key, revenue: round2(rev), orders: cnt });
  }

  // Best sellers and busiest hours within the selected range.
  const orders = historyOrders(r).filter((o) => o.status !== 'cancelled');
  const meals = new Map();
  const hours = Array.from({ length: 24 }, (_, h) => ({ hour: h, orders: 0, items: 0 }));
  for (const o of orders) {
    const h = localHour(o.created_at);
    hours[h].orders += 1;
    hours[h].items += o.item_count;
    for (const it of o.items) {
      if (it.cancelled) continue;
      const m = meals.get(it.meal_id) || { meal_id: it.meal_id, name: it.meal_name, quantity: 0, revenue: 0 };
      m.quantity += it.quantity;
      m.revenue = round2(m.revenue + it.quantity * it.unit_price_at_order_time);
      meals.set(it.meal_id, m);
    }
  }
  const all = [...meals.values()];
  return {
    ...r,
    weekly, monthly,
    top_by_quantity: [...all].sort((a, b) => b.quantity - a.quantity || b.revenue - a.revenue).slice(0, 10),
    top_by_revenue: [...all].sort((a, b) => b.revenue - a.revenue || b.quantity - a.quantity).slice(0, 10),
    hours,
  };
}));

app.get('/api/owner/export.csv', owner, (req, res, next) => {
  try {
    const r = rangeParams(req.query);
    const orders = historyOrders(r);
    const esc = (v) => {
      let s = String(v ?? '');
      // Text that starts like a formula would run in Excel; a leading apostrophe keeps it as text.
      if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const tz = getSetting('timezone');
    const time = (iso) => new Date(iso).toLocaleString('en-GB', { timeZone: tz });
    const rows = [['Date', 'Order ID', 'Table', 'Order time', 'Order status', 'Payment status', 'Payment method', 'Item', 'Quantity', 'Unit price', 'Line total', 'Note', 'Item cancelled', 'Cancel reason']];
    for (const o of orders) {
      for (const it of o.items) {
        const cancelled = it.cancelled || o.status === 'cancelled';
        rows.push([o.business_date, o.id, o.table_number, time(o.created_at), o.status, o.payment_status, o.payment_method || '',
          it.meal_name, it.quantity, it.unit_price_at_order_time, cancelled ? 0 : round2(it.quantity * it.unit_price_at_order_time),
          it.note || '', cancelled ? 'yes' : 'no', it.cancel_reason || o.cancel_reason || '']);
      }
    }
    const csv = '﻿' + rows.map((row) => row.map(esc).join(',')).join('\r\n'); // BOM so Excel reads Thai text correctly
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="orders_${r.from}_to_${r.to}.csv"`);
    res.send(csv);
  } catch (e) { next(e); }
});

// ---------- owner: settings ----------
const EDITABLE_SETTINGS = ['restaurant_name', 'logo', 'currency_code', 'currency_symbol', 'opening_hours', 'timezone',
  'day_cutoff_hour', 'tax_percent', 'service_percent', 'base_url', 'local_language_name'];

app.get('/api/owner/settings', owner, wrap(() => ({ ...allSettings(), detected_base_url: detectedBaseUrl(), business_date: businessDate() })));

app.put('/api/owner/settings', owner, wrap((req) => {
  const body = req.body || {};
  if (body.timezone) {
    try { new Intl.DateTimeFormat('en', { timeZone: body.timezone }); } catch { throw new HttpError(400, 'Unknown timezone'); }
  }
  for (const k of ['tax_percent', 'service_percent']) {
    if (k in body && !(Number(body[k]) >= 0 && Number(body[k]) <= 100)) throw new HttpError(400, 'Percentages must be between 0 and 100');
  }
  if ('day_cutoff_hour' in body && !(Number(body.day_cutoff_hour) >= 0 && Number(body.day_cutoff_hour) <= 12)) {
    throw new HttpError(400, 'Day reset hour must be between 0 and 12');
  }
  if (body.base_url) body.base_url = String(body.base_url).trim().replace(/\/+$/, '');
  for (const k of EDITABLE_SETTINGS) if (k in body) setSetting(k, body[k]);
  io.emit('settings:changed');
  return { ok: true };
}));

app.post('/api/owner/password', owner, wrap((req) => {
  const { current, next: nextPw } = req.body || {};
  if (!verifySecret(current || '', getSetting('owner_password'))) throw new HttpError(400, 'Current password is wrong');
  if (!nextPw || String(nextPw).length < PASSWORD_MIN) throw new HttpError(400, `New password must be at least ${PASSWORD_MIN} characters`);
  // The default would put the app back into first-time setup, which anyone knowing the default could then run.
  if (String(nextPw) === DEFAULT_OWNER_PASSWORD) throw new HttpError(400, 'Choose a password other than the default');
  setSetting('owner_password', hashSecret(nextPw));
  refreshSetupState();
  db.prepare("DELETE FROM sessions WHERE role = 'owner' AND token != ?").run(bearer(req));
  return { ok: true };
}));

app.post('/api/owner/kitchen-pin', owner, wrap((req) => {
  const pin = String(req.body?.pin || '');
  if (!PIN_RULE.test(pin)) throw new HttpError(400, PIN_RULE_TEXT);
  setSetting('kitchen_pin', hashSecret(pin));
  refreshSetupState();
  db.prepare("DELETE FROM sessions WHERE role = 'kitchen'").run();
  io.to('kitchen').emit('session:expired');
  return { ok: true };
}));

// ---------- owner: tables & QR codes ----------
function detectedBaseUrl() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return `http://${a.address}:${PORT}`;
  }
  return `http://localhost:${PORT}`;
}
const baseUrl = () => getSetting('base_url') || detectedBaseUrl();
const tableUrl = (t) => `${baseUrl()}/table/${t.table_number}?t=${t.token}`;

app.get('/api/owner/tables', owner, wrap(async () => {
  const tables = db.prepare('SELECT * FROM tables WHERE active = 1 ORDER BY table_number').all();
  return Promise.all(tables.map(async (t) => ({
    id: t.id, table_number: t.table_number, qr_url: tableUrl(t),
    qr_data_url: await QRCode.toDataURL(tableUrl(t), { width: 600, margin: 2, errorCorrectionLevel: 'M' }),
  })));
}));

app.post('/api/owner/tables', owner, wrap(() => {
  // Re-activate the lowest removed table number first, otherwise add the next number.
  const inactive = db.prepare('SELECT * FROM tables WHERE active = 0 ORDER BY table_number LIMIT 1').get();
  if (inactive) {
    db.prepare('UPDATE tables SET active = 1, token = ? WHERE id = ?').run(randomToken(8), inactive.id);
  } else {
    const max = db.prepare('SELECT COALESCE(MAX(table_number), 0) AS m FROM tables').get().m;
    db.prepare('INSERT INTO tables(table_number, token) VALUES(?, ?)').run(max + 1, randomToken(8));
  }
  emitTables();
  return { ok: true };
}));

app.delete('/api/owner/tables/:id', owner, wrap((req) => {
  const id = Number(req.params.id);
  if (getOpenVisit(id)) throw new HttpError(409, 'This table has an open bill. Settle it before removing the table.');
  db.prepare('UPDATE tables SET active = 0 WHERE id = ?').run(id);
  emitTables();
  return { ok: true };
}));

app.post('/api/owner/tables/:id/regenerate', owner, wrap((req) => {
  const id = Number(req.params.id);
  db.prepare('UPDATE tables SET token = ? WHERE id = ?').run(randomToken(8), id);
  io.to(`table:${id}`).emit('token:revoked');
  return { ok: true };
}));

// ---------- errors / 404 ----------
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, _next) => {
  if (!(err instanceof HttpError) && !(err.status < 500)) console.error(err);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong' });
});

// ---------- sockets ----------
io.on('connection', (socket) => {
  const { role: wanted, token, table, tableToken } = socket.handshake.auth || {};
  if (wanted === 'customer') {
    const t = db.prepare('SELECT * FROM tables WHERE table_number = ? AND active = 1').get(Number(table));
    if (!t || !sameToken(tableToken, t.token)) { socket.emit('token:revoked'); return socket.disconnect(true); }
    socket.join(`table:${t.id}`);
    presence.set(t.id, (presence.get(t.id) || 0) + 1);
    emitTables();
    socket.on('disconnect', () => { presence.set(t.id, Math.max(0, (presence.get(t.id) || 1) - 1)); emitTables(); });
    return;
  }
  const role = sessionRole(token);
  if (!role || (wanted && wanted !== role && !(wanted === 'kitchen' && role === 'owner'))) {
    socket.emit('session:expired');
    return socket.disconnect(true);
  }
  // Same rule as the HTTP routes: no live staff data until the default secrets are replaced.
  if (setupRequired()) {
    socket.emit('setup:required');
    return socket.disconnect(true);
  }
  socket.join('staff');
  socket.join(role);
});

// Notify clients when the business day rolls over so "today" views refresh.
let lastDate = businessDate();
const timers = [];
function backupQuietly(date) {
  try { runBackup(date); } catch (err) { console.error('Backup failed:', err); }
}
export function dayTick(now = new Date()) {
  const d = businessDate(now);
  if (d !== lastDate) {
    backupQuietly(lastDate); // the day that just ended
    lastDate = d;
    recomputeDaily(d);
    io.emit('day:changed');
    io.emit('menu:changed');
  }
}

/** Starts listening. Returns the port actually used (port 0 picks a free one, for tests). */
export function start({ port = PORT, quiet = false } = {}) {
  timers.push(setInterval(() => dayTick(), 30_000));
  purgeExpiredSessions();
  timers.push(setInterval(purgeExpiredSessions, 3600_000));
  return new Promise((resolve) => {
    // HOST=127.0.0.1 when a reverse proxy on the same machine is the only way in; default: all interfaces (LAN).
    server.listen(port, process.env.HOST || undefined, () => {
      const used = server.address().port;
      if (!quiet) {
        console.log(`\n  Restaurant QR ordering is running`);
        console.log(`  Local:    http://localhost:${used}`);
        if (process.env.HOST) console.log(`  Listening on ${process.env.HOST} only (behind a reverse proxy: use the public address)`);
        else console.log(`  Network:  ${detectedBaseUrl()}   (use this on phones / tablets on the same Wi-Fi)`);
        console.log(`  Kitchen:  ${baseUrl()}/kitchen`);
        console.log(`  Owner:    ${baseUrl()}/owner`);
        if (setupRequired()) console.log('  First sign-in: open the owner page, sign in with the default password from the README and set a new password and kitchen PIN.');
        console.log('');
      }
      resolve(used);
    });
  });
}

export function stop() {
  for (const t of timers.splice(0)) clearInterval(t);
  io.close();
  return new Promise((resolve) => server.close(() => resolve()));
}

// Start when run as `node server/server.js` (not when imported by tests). Real paths, so a symlinked
// install folder or a different drive-letter case still counts as "run directly".
function isEntryFile() {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch { return false; }
}
if (isEntryFile()) start();
