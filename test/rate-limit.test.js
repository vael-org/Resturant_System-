// Customer endpoints are limited per table, so one table (or an old QR photo) can't flood the kitchen.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootServer, table, openMeal, order } from './helpers.js';

const app = await bootServer();
after(() => app.close());
const item = () => [{ meal_id: openMeal(app.db).id, quantity: 1 }];

test('the 11th order from one table within 10 minutes is refused, other tables still order', async () => {
  const t = table(app.db, 2);
  for (let i = 0; i < 10; i++) assert.equal((await order(app, t, item())).status, 200, `order ${i + 1}`);
  const r = await order(app, t, item());
  assert.equal(r.status, 429);
  assert.match(r.body.error, /wait|minutes|staff/i);
  assert.equal((await order(app, table(app.db, 3), item())).status, 200);
});

test('waiter calls within 30 seconds raise only one alert', async () => {
  const t = table(app.db, 4);
  for (let i = 0; i < 3; i++) {
    const r = await app.api(`/api/customer/${t.table_number}/call-waiter`, { method: 'POST', body: { t: t.token } });
    assert.equal(r.status, 200);
  }
  const n = app.db.db.prepare("SELECT COUNT(*) AS c FROM notifications WHERE type = 'waiter' AND table_id = ?").get(t.id).c;
  assert.equal(n, 1);
});

test('an order with more than 50 lines is refused', async () => {
  const t = table(app.db, 5);
  const meal = openMeal(app.db);
  const items = Array.from({ length: 51 }, (_, i) => ({ meal_id: meal.id, quantity: 1, note: `n${i}` }));
  assert.equal((await order(app, t, items)).status, 400);
});

test('a large upload without an owner sign-in is refused before its body is read', async () => {
  const r = await app.api('/api/owner/upload', { method: 'POST', body: { data: 'x'.repeat(9 * 1024 * 1024) } });
  assert.equal(r.status, 401); // a body read first would answer 413 (over the 8 MB upload limit)
});

test('a customer request body over 64 kB is refused', async () => {
  const t = table(app.db, 6);
  const r = await app.api(`/api/customer/${t.table_number}/call-waiter`, { method: 'POST', body: { t: t.token, pad: 'x'.repeat(70 * 1024) } });
  assert.equal(r.status, 413);
});
