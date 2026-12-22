// Test helpers: each test file runs in its own process (node --test), with its own temporary database.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

/** Boots the real server on a free port with an empty data folder. Call before anything imports server/db.js. */
export async function bootServer(env = {}) {
  const dataDir = env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'restaurant-test-'));
  Object.assign(process.env, env, { DATA_DIR: dataDir });
  const server = await import('../server/server.js');
  const db = await import('../server/db.js');
  const port = await server.start({ port: 0, quiet: true });
  const base = `http://127.0.0.1:${port}`;

  async function api(urlPath, { method = 'GET', body, token, headers = {} } = {}) {
    const h = { ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (token) h.Authorization = `Bearer ${token}`;
    const res = await fetch(base + urlPath, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON (CSV etc.) */ }
    return { status: res.status, body: json, text, headers: res.headers };
  }

  async function close() {
    await server.stop();
    db.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  return { api, close, db, server, dataDir, base };
}

export const TEST_OWNER_PASSWORD = 'owner-test-pass-1';
export const TEST_KITCHEN_PIN = '246810';

/**
 * Logs in the owner (finishing first-run setup if the server asks for it) and the kitchen.
 * Returns { owner, kitchen } bearer tokens and the owner password now in force.
 */
export async function staffTokens(app) {
  // Default first: on a fresh database it's the right one, so no wrong attempt is counted by the login limits.
  let ownerPassword = 'admin123';
  let r = await app.api('/api/auth/owner', { method: 'POST', body: { secret: ownerPassword } });
  if (r.status === 401) {
    ownerPassword = TEST_OWNER_PASSWORD;
    r = await app.api('/api/auth/owner', { method: 'POST', body: { secret: ownerPassword } });
  }
  assert.equal(r.status, 200, 'owner login');
  const owner = r.body.token;
  if (r.body.setup_required) {
    const s = await app.api('/api/owner/setup', { method: 'POST', token: owner, body: { password: TEST_OWNER_PASSWORD, pin: TEST_KITCHEN_PIN } });
    assert.equal(s.status, 200, 'owner setup');
    ownerPassword = TEST_OWNER_PASSWORD;
  }
  let k = await app.api('/api/auth/kitchen', { method: 'POST', body: { secret: r.body.setup_required === undefined ? '1234' : TEST_KITCHEN_PIN } });
  if (k.status === 401) k = await app.api('/api/auth/kitchen', { method: 'POST', body: { secret: TEST_KITCHEN_PIN } });
  assert.equal(k.status, 200, 'kitchen login');
  return { owner, kitchen: k.body.token, ownerPassword };
}

/** Places an order for a table; returns the response. */
export function order(app, t, items, opts = {}) {
  return app.api(`/api/customer/${t.table_number}/orders`, { method: 'POST', body: { t: t.token, items }, ...opts });
}

/**
 * Opens a real Socket.IO connection over HTTP long-polling (no client library needed) and returns the packets
 * the server sent right after the handshake: e.g. ['40{"sid":…}', '42["session:expired"]', '41'].
 * Polls until the server disconnects or `waitMs` passes with nothing new.
 */
export async function socketPackets(app, auth, waitMs = 1500) {
  const url = (sid) => `${app.base}/socket.io/?EIO=4&transport=polling${sid ? `&sid=${sid}` : ''}`;
  const open = await (await fetch(url())).text();
  const sid = JSON.parse(open.slice(1)).sid;
  await fetch(url(sid), { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body: `40${JSON.stringify(auth)}` });
  const packets = [];
  for (let i = 0; i < 5; i++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), waitMs);
    let body = '';
    try { body = await (await fetch(url(sid), { signal: ac.signal })).text(); } catch { break; } finally { clearTimeout(timer); }
    packets.push(...body.split('\x1e').filter(Boolean));
    if (packets.some((p) => p === '41' || p === '1')) break;
  }
  return packets;
}

/** Table 1's number and token from the seeded database. */
export function table(db, number = 1) {
  return db.db.prepare('SELECT * FROM tables WHERE table_number = ?').get(number);
}

/** The first meal on today's menu without a daily limit. */
export function openMeal(db) {
  return db.db.prepare(`SELECT m.* FROM meals m JOIN menu_days d ON d.meal_id = m.id
                        WHERE d.business_date = ? AND m.daily_limit IS NULL AND m.deleted = 0 ORDER BY m.id LIMIT 1`)
    .get(db.businessDate());
}
