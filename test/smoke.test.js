import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootServer, table, openMeal } from './helpers.js';

const app = await bootServer();
after(() => app.close());

test('public settings are served', async () => {
  const r = await app.api('/api/public/settings');
  assert.equal(r.status, 200);
  assert.ok(r.body.restaurant_name);
});

test('a customer with a valid table link sees the menu and can order', async () => {
  const t = table(app.db);
  const menu = await app.api(`/api/customer/${t.table_number}/menu?t=${t.token}`);
  assert.equal(menu.status, 200);
  assert.ok(menu.body.length > 0);
  const meal = openMeal(app.db);
  const r = await app.api(`/api/customer/${t.table_number}/orders`, { method: 'POST', body: { t: t.token, items: [{ meal_id: meal.id, quantity: 1 }] } });
  assert.equal(r.status, 200);
  assert.ok(r.body.order_id);
});

test('a wrong table token is refused', async () => {
  const r = await app.api('/api/customer/1/menu?t=0000000000000000');
  assert.equal(r.status, 403);
});

test('owner routes need a login', async () => {
  const r = await app.api('/api/owner/overview');
  assert.equal(r.status, 401);
});
