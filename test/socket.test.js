// The live-update socket applies the same rules as the HTTP routes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootServer, table, staffTokens, socketPackets } from './helpers.js';

const app = await bootServer();
after(() => app.close());
const has = (packets, event) => packets.some((p) => p.startsWith('42') && JSON.parse(p.slice(2))[0] === event);
const disconnected = (packets) => packets.includes('41') || packets.includes('1');

test('during first-time setup an owner token gets no live staff socket', async () => {
  const r = await app.api('/api/auth/owner', { method: 'POST', body: { secret: 'admin123' } });
  const packets = await socketPackets(app, { role: 'owner', token: r.body.token });
  assert.ok(has(packets, 'setup:required'), `packets: ${packets.join(' | ')}`);
  assert.ok(disconnected(packets));
});

test('after setup the owner socket stays connected', async () => {
  const tok = await staffTokens(app);
  const packets = await socketPackets(app, { role: 'owner', token: tok.owner }, 800);
  assert.ok(packets[0]?.startsWith('40{'), `packets: ${packets.join(' | ')}`);
  assert.ok(!disconnected(packets));
});

test('an expired staff session is refused on the socket', async () => {
  const tok = await staffTokens(app);
  const old = new Date(Date.now() - 31 * 86400_000).toISOString();
  app.db.db.prepare('UPDATE sessions SET created_at = ?, last_seen_at = ? WHERE token = ?').run(old, old, tok.kitchen);
  const packets = await socketPackets(app, { role: 'kitchen', token: tok.kitchen });
  assert.ok(has(packets, 'session:expired'), `packets: ${packets.join(' | ')}`);
  assert.ok(disconnected(packets));
});

test('a customer socket with a wrong table token is refused, the right one is accepted', async () => {
  const t = table(app.db, 1);
  const bad = await socketPackets(app, { role: 'customer', table: 1, tableToken: 'é' + t.token.slice(1) });
  assert.ok(has(bad, 'token:revoked') && disconnected(bad), `packets: ${bad.join(' | ')}`);
  const good = await socketPackets(app, { role: 'customer', table: 1, tableToken: t.token }, 800);
  assert.ok(good[0]?.startsWith('40{') && !disconnected(good), `packets: ${good.join(' | ')}`);
});
