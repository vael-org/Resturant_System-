// Small hardening fixes: odd input gets a clean error instead of a crash or an unsafe file.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { bootServer, table, staffTokens } from './helpers.js';

const app = await bootServer();
after(() => app.close());
let tok;
before(async () => { tok = await staffTokens(app); });

test('a table token with multibyte characters is refused with 403, not a server error', async () => {
  const t = table(app.db, 1);
  const fake = encodeURIComponent('é' + t.token.slice(1)); // same string length, longer in bytes
  const r = await app.api(`/api/customer/${t.table_number}/menu?t=${fake}`);
  assert.equal(r.status, 403);
});

test('SVG uploads are refused', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
  const r = await app.api('/api/owner/upload', { method: 'POST', token: tok.owner, body: { data: `data:image/svg+xml;base64,${svg}` } });
  assert.equal(r.status, 400);
});

test('a PNG upload still works', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const r = await app.api('/api/owner/upload', { method: 'POST', token: tok.owner, body: { data: `data:image/png;base64,${png}` } });
  assert.equal(r.status, 200);
  assert.match(r.body.url, /^\/uploads\/.+\.png$/);
});

test('history over more than 366 days is refused', async () => {
  for (const p of ['/api/owner/history', '/api/owner/reports', '/api/owner/export.csv']) {
    const r = await app.api(`${p}?from=1900-01-01&to=2026-01-01`, { token: tok.owner });
    assert.equal(r.status, 400, p);
  }
  assert.equal((await app.api('/api/owner/history?from=2026-01-01&to=2026-12-31', { token: tok.owner })).status, 200);
});

test('making a missing meal available answers 404', async () => {
  const r = await app.api('/api/owner/meals/999999/available', { method: 'POST', token: tok.owner, body: { available: true } });
  assert.equal(r.status, 404);
});

test('making a deleted meal available answers 404', async () => {
  const id = app.db.db.prepare('SELECT id FROM meals ORDER BY id LIMIT 1').get().id;
  assert.equal((await app.api(`/api/owner/meals/${id}`, { method: 'DELETE', token: tok.owner })).status, 200);
  const r = await app.api(`/api/owner/meals/${id}/available`, { method: 'POST', token: tok.owner, body: { available: true } });
  assert.equal(r.status, 404);
});
