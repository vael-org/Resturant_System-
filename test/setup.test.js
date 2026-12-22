// A fresh install must replace the default owner password and kitchen PIN before anything else works.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootServer } from './helpers.js';

const app = await bootServer();
after(() => app.close());
let owner;

test('owner login with the default password works but reports that setup is required', async () => {
  const r = await app.api('/api/auth/owner', { method: 'POST', body: { secret: 'admin123' } });
  assert.equal(r.status, 200);
  owner = r.body.token;
  assert.equal(r.body.setup_required, true);
  const me = await app.api('/api/auth/me', { token: owner });
  assert.equal(me.body.setup_required, true);
});

test('until setup is done, owner and staff screens are refused', async () => {
  const r = await app.api('/api/owner/overview', { token: owner });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'setup_required');
  const s = await app.api('/api/staff/orders', { token: owner });
  assert.equal(s.status, 403);
});

test('the kitchen cannot log in with the default PIN while setup is pending', async () => {
  const r = await app.api('/api/auth/kitchen', { method: 'POST', body: { secret: '1234' } });
  assert.equal(r.status, 403);
  assert.match(r.body.error, /owner/i);
});

test('setup refuses weak or default values', async () => {
  const cases = [
    { password: 'short', pin: '135790' },          // password under 8
    { password: 'admin123', pin: '135790' },       // the default password
    { password: 'good-password', pin: '1234' },    // PIN under 6 digits
    { password: 'good-password', pin: '12ab56' },  // not digits
  ];
  for (const body of cases) {
    const r = await app.api('/api/owner/setup', { method: 'POST', token: owner, body });
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

test('setup needs an owner session', async () => {
  const r = await app.api('/api/owner/setup', { method: 'POST', body: { password: 'good-password', pin: '135790' } });
  assert.equal(r.status, 401);
});

test('after setup the owner works, the kitchen uses the new PIN and the old one fails', async () => {
  const r = await app.api('/api/owner/setup', { method: 'POST', token: owner, body: { password: 'good-password', pin: '135790' } });
  assert.equal(r.status, 200);
  assert.equal((await app.api('/api/owner/overview', { token: owner })).status, 200);
  assert.equal((await app.api('/api/auth/kitchen', { method: 'POST', body: { secret: '135790' } })).status, 200);
  assert.equal((await app.api('/api/auth/kitchen', { method: 'POST', body: { secret: '1234' } })).status, 401);
  assert.equal((await app.api('/api/auth/owner', { method: 'POST', body: { secret: 'admin123' } })).status, 401);
  const again = await app.api('/api/auth/owner', { method: 'POST', body: { secret: 'good-password' } });
  assert.equal(again.body.setup_required, false);
});

test('setup cannot be run a second time to bypass the current-password check', async () => {
  const r = await app.api('/api/owner/setup', { method: 'POST', token: owner, body: { password: 'other-password', pin: '975310' } });
  assert.equal(r.status, 409);
});

test('the kitchen role cannot use the setup endpoint', async () => {
  const k = await app.api('/api/auth/kitchen', { method: 'POST', body: { secret: '135790' } });
  const r = await app.api('/api/owner/setup', { method: 'POST', token: k.body.token, body: { password: 'kitchen-try-1', pin: '111111' } });
  assert.equal(r.status, 401);
});

test('changing the password later also needs at least 8 characters', async () => {
  const r = await app.api('/api/owner/password', { method: 'POST', token: owner, body: { current: 'good-password', next: 'seven77' } });
  assert.equal(r.status, 400);
});

test('the default password cannot be set again later (it would reopen setup)', async () => {
  const r = await app.api('/api/owner/password', { method: 'POST', token: owner, body: { current: 'good-password', next: 'admin123' } });
  assert.equal(r.status, 400);
  const me = await app.api('/api/auth/me', { token: owner });
  assert.equal(me.body.setup_required, false);
});

test('changing the kitchen PIN later also needs 6 to 8 digits', async () => {
  assert.equal((await app.api('/api/owner/kitchen-pin', { method: 'POST', token: owner, body: { pin: '4321' } })).status, 400);
  assert.equal((await app.api('/api/owner/kitchen-pin', { method: 'POST', token: owner, body: { pin: '864200' } })).status, 200);
});
