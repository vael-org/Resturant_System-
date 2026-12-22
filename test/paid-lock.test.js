// A paid order is closed: the kitchen can't reopen it and the owner can't cancel it or its items.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { bootServer, table, openMeal, staffTokens, order } from './helpers.js';

const app = await bootServer();
after(() => app.close());
let tok;
before(async () => { tok = await staffTokens(app); });

async function paidOrder(tableNumber) {
  const t = table(app.db, tableNumber);
  const meal = openMeal(app.db);
  const o = await order(app, t, [{ meal_id: meal.id, quantity: 2 }]);
  assert.equal(o.status, 200);
  const v = await app.api(`/api/customer/${t.table_number}/visit?t=${t.token}`);
  const pay = await app.api(`/api/owner/visits/${v.body.visit.id}/pay`, { method: 'POST', token: tok.owner, body: { method: 'cash' } });
  assert.equal(pay.status, 200);
  return o.body.order_id;
}

test('kitchen cannot reopen a paid order', async () => {
  const id = await paidOrder(2);
  const r = await app.api(`/api/staff/orders/${id}/status`, { method: 'POST', token: tok.kitchen, body: { status: 'cooking' } });
  assert.equal(r.status, 409);
  assert.equal(app.db.db.prepare('SELECT status FROM orders WHERE id = ?').get(id).status, 'finished');
});

test('owner cannot cancel a paid order, even if it is back in pending', async () => {
  const id = await paidOrder(3);
  app.db.db.prepare("UPDATE orders SET status = 'pending' WHERE id = ?").run(id); // state reachable before this fix
  const r = await app.api(`/api/owner/orders/${id}/cancel`, { method: 'POST', token: tok.owner, body: { reason: 'test' } });
  assert.equal(r.status, 409);
  assert.equal(app.db.db.prepare('SELECT status FROM orders WHERE id = ?').get(id).status, 'pending');
});

test('owner cannot cancel an item of a paid order', async () => {
  const id = await paidOrder(4);
  app.db.db.prepare("UPDATE orders SET status = 'pending' WHERE id = ?").run(id);
  const item = app.db.db.prepare('SELECT id FROM order_items WHERE order_id = ?').get(id);
  const r = await app.api(`/api/owner/order-items/${item.id}/cancel`, { method: 'POST', token: tok.owner, body: { reason: 'test' } });
  assert.equal(r.status, 409);
  assert.equal(app.db.db.prepare('SELECT cancelled FROM order_items WHERE id = ?').get(item.id).cancelled, 0);
});

test('a paid order never shows in the kitchen queue', async () => {
  const id = await paidOrder(5);
  app.db.db.prepare("UPDATE orders SET status = 'cooking' WHERE id = ?").run(id);
  const r = await app.api('/api/staff/orders', { token: tok.kitchen });
  assert.equal(r.status, 200);
  assert.ok(!r.body.some((o) => o.id === id), 'paid order is in the active queue');
});

test('an unpaid order can still be cancelled while pending', async () => {
  const t = table(app.db, 6);
  const o = await order(app, t, [{ meal_id: openMeal(app.db).id, quantity: 1 }]);
  const r = await app.api(`/api/owner/orders/${o.body.order_id}/cancel`, { method: 'POST', token: tok.owner, body: { reason: 'guest left' } });
  assert.equal(r.status, 200);
});
