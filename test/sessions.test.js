// Staff sessions end after 30 days without use.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { bootServer, staffTokens } from './helpers.js';

const app = await bootServer();
after(() => app.close());
let tok;
before(async () => { tok = await staffTokens(app); });
const daysAgo = (d) => new Date(Date.now() - d * 86400_000).toISOString();
const cols = () => app.db.db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);

test('a session unused for 31 days is refused and removed', async () => {
  const setOld = cols().includes('last_seen_at')
    ? 'UPDATE sessions SET created_at = ?, last_seen_at = ? WHERE token = ?'
    : 'UPDATE sessions SET created_at = ? WHERE token = ?';
  const args = cols().includes('last_seen_at') ? [daysAgo(31), daysAgo(31), tok.kitchen] : [daysAgo(31), tok.kitchen];
  app.db.db.prepare(setOld).run(...args);
  const r = await app.api('/api/staff/orders', { token: tok.kitchen });
  assert.equal(r.status, 401);
  assert.equal(app.db.db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE token = ?').get(tok.kitchen).c, 0);
});

test('an old session that is still used keeps working, and its use is recorded', async () => {
  assert.ok(cols().includes('last_seen_at'), 'sessions.last_seen_at exists');
  app.db.db.prepare('UPDATE sessions SET created_at = ?, last_seen_at = ? WHERE token = ?').run(daysAgo(60), daysAgo(2), tok.owner);
  const r = await app.api('/api/owner/overview', { token: tok.owner });
  assert.equal(r.status, 200);
  const seen = app.db.db.prepare('SELECT last_seen_at FROM sessions WHERE token = ?').get(tok.owner).last_seen_at;
  assert.ok(Date.now() - new Date(seen).getTime() < 60_000, 'last_seen_at was refreshed');
});

test('an expired session reports no role on /api/auth/me', async () => {
  // the socket path is tested with a real socket in socket.test.js
  if (cols().includes('last_seen_at')) {
    app.db.db.prepare('UPDATE sessions SET created_at = ?, last_seen_at = ? WHERE token = ?').run(daysAgo(40), daysAgo(40), tok.owner);
  } else {
    app.db.db.prepare('UPDATE sessions SET created_at = ? WHERE token = ?').run(daysAgo(40), tok.owner);
  }
  const me = await app.api('/api/auth/me', { token: tok.owner });
  assert.equal(me.body.role, null);
});

test('the hourly clean-up removes sessions unused for 30 days and keeps the rest', async () => {
  const old = new Date(Date.now() - 31 * 86400_000).toISOString();
  const now = new Date().toISOString();
  app.db.db.prepare('INSERT INTO sessions(token, role, created_at, last_seen_at) VALUES(?, ?, ?, ?)').run('stale-one', 'kitchen', old, old);
  app.db.db.prepare('INSERT INTO sessions(token, role, created_at, last_seen_at) VALUES(?, ?, ?, ?)').run('fresh-one', 'kitchen', old, now);
  app.server.purgeExpiredSessions();
  const left = app.db.db.prepare("SELECT token FROM sessions WHERE token IN ('stale-one', 'fresh-one')").all().map((r) => r.token);
  assert.deepEqual(left, ['fresh-one']);
});
