// Behind a reverse proxy (TRUST_PROXY), limits use the real client address, and logins are limited per role.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { bootServer, table, openMeal, order, staffTokens } from './helpers.js';

const app = await bootServer({ TRUST_PROXY: 'loopback' });
after(() => app.close());
let ownerPassword;
before(async () => { ownerPassword = (await staffTokens(app)).ownerPassword; }); // finishes first-run setup (if any) before counting failures
const from = (ip) => ({ headers: { 'X-Forwarded-For': ip } });
const item = () => [{ meal_id: openMeal(app.db).id, quantity: 1 }];

test('one address can place at most 60 orders in 10 minutes, another address is not affected', async () => {
  let ok = 0;
  for (let n = 1; n <= 7 && ok < 60; n++) {
    const t = table(app.db, n);
    for (let i = 0; i < 10 && ok < 60; i++) {
      const r = await order(app, t, item(), from('203.0.113.10'));
      assert.equal(r.status, 200, `order ${ok + 1}`);
      ok++;
    }
  }
  assert.equal(ok, 60);
  // table 7 has room left under its own limit, so a refusal here is the address limit
  const t7 = table(app.db, 7);
  assert.equal((await order(app, t7, item(), from('203.0.113.10'))).status, 429);
  assert.equal((await order(app, t7, item(), from('203.0.113.11'))).status, 200);
});

test('a locked-out kitchen PIN guesser does not lock the owner out from the same address', async () => {
  for (let i = 0; i < 8; i++) {
    await app.api('/api/auth/kitchen', { method: 'POST', body: { secret: '000000' }, ...from('198.51.100.1') });
  }
  const k = await app.api('/api/auth/kitchen', { method: 'POST', body: { secret: '000000' }, ...from('198.51.100.1') });
  assert.equal(k.status, 429);
  const o = await app.api('/api/auth/owner', { method: 'POST', body: { secret: ownerPassword }, ...from('198.51.100.1') });
  assert.equal(o.status, 200);
});

test('wrong owner passwords spread over many addresses lock owner logins for everyone', async () => {
  // 20 failures in total, never more than 7 from one address (the per-address lock is at 8)
  for (let n = 0; n < 20; n++) {
    const ip = `192.0.2.${Math.floor(n / 7) + 1}`;
    const r = await app.api('/api/auth/owner', { method: 'POST', body: { secret: 'nope' }, ...from(ip) });
    assert.equal(r.status, 401, `failure ${n + 1} from ${ip}`);
  }
  const r = await app.api('/api/auth/owner', { method: 'POST', body: { secret: ownerPassword }, ...from('192.0.2.99') });
  assert.equal(r.status, 429);
});
