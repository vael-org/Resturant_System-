// Customer text in the CSV export must not turn into spreadsheet formulas.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootServer, table, openMeal, staffTokens, order } from './helpers.js';

const app = await bootServer();
after(() => app.close());

test('notes starting with = + - @ are exported as text', async () => {
  const tok = await staffTokens(app);
  const t = table(app.db, 2);
  const meal = openMeal(app.db);
  const notes = ['=1+1', '+SUM(A1)', '-2+3', '@cmd'];
  const r = await order(app, t, notes.map((note) => ({ meal_id: meal.id, quantity: 1, note })));
  assert.equal(r.status, 200);
  const csv = await app.api('/api/owner/export.csv', { token: tok.owner });
  assert.equal(csv.status, 200);
  for (const n of notes) {
    assert.ok(csv.text.includes(`'${n}`), `note ${n} is not neutralised`);
    assert.ok(!new RegExp(`(^|,)${n.replace(/[+()]/g, '\\$&')}(,|$)`, 'm').test(csv.text), `note ${n} appears raw`);
  }
});

test('numbers stay numbers', async () => {
  const tok = await staffTokens(app);
  const csv = await app.api('/api/owner/export.csv', { token: tok.owner });
  const row = csv.text.split('\r\n')[1].split(',');
  assert.match(row[1], /^\d+$/, 'order id is a plain number');
});
