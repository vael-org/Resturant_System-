// Daily backups are complete copies of the database, and only the newest 14 are kept.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { bootServer } from './helpers.js';

const app = await bootServer();
after(() => app.close());

test('a backup is a readable copy with the same data', () => {
  const file = app.db.runBackup('2026-01-01');
  assert.ok(fs.existsSync(file));
  const copy = new DatabaseSync(file, { readOnly: true });
  const live = app.db.db.prepare('SELECT COUNT(*) AS c FROM meals').get().c;
  assert.equal(copy.prepare('SELECT COUNT(*) AS c FROM meals').get().c, live);
  copy.close();
});

test('a second backup on the same day replaces the first instead of failing', () => {
  const file = app.db.runBackup('2026-01-01');
  assert.ok(fs.existsSync(file));
});

test('when the business day rolls over, the day that ended is backed up', () => {
  const ended = app.db.businessDate();
  const file = path.join(app.dataDir, 'backups', `restaurant-${ended}.db`);
  fs.rmSync(file, { force: true });
  app.server.dayTick(new Date(Date.now() + 86400_000));
  assert.ok(fs.existsSync(file), `no backup for ${ended}`);
});

test('only the newest 14 backups are kept', () => {
  // dates later than any backup the earlier tests made, so these 20 are the newest
  for (let d = 1; d <= 20; d++) app.db.runBackup(`2099-02-${String(d).padStart(2, '0')}`);
  const files = fs.readdirSync(path.join(app.dataDir, 'backups')).filter((f) => f.endsWith('.db')).sort();
  assert.equal(files.length, 14);
  assert.equal(files.at(-1), 'restaurant-2099-02-20.db');
  assert.equal(files[0], 'restaurant-2099-02-07.db');
});
