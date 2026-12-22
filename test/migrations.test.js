// An existing database from before schema versioning is upgraded in place, keeping its data.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { bootServer } from './helpers.js';

// Build an old-shape database (no user_version, sessions without last_seen_at) before the server opens it.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restaurant-test-old-'));
const old = new DatabaseSync(path.join(dir, 'restaurant.db'));
old.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
          CREATE TABLE sessions (token TEXT PRIMARY KEY, role TEXT NOT NULL, created_at TEXT NOT NULL);
          INSERT INTO settings VALUES ('restaurant_name', 'Old Place');
          INSERT INTO sessions VALUES ('oldtoken', 'kitchen', '${new Date().toISOString()}');`);
old.close();

const app = await bootServer({ DATA_DIR: dir });
after(() => app.close());

test('the old database is brought to the current schema version', () => {
  assert.equal(app.db.db.prepare('PRAGMA user_version').get().user_version, app.db.SCHEMA_VERSION);
  const cols = app.db.db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
  assert.ok(cols.includes('last_seen_at'));
});

test('existing rows survive the upgrade', () => {
  assert.equal(app.db.getSetting('restaurant_name'), 'Old Place');
  assert.equal(app.db.db.prepare("SELECT role FROM sessions WHERE token = 'oldtoken'").get().role, 'kitchen');
});

test('running the migrations again changes nothing', () => {
  assert.equal(app.db.migrate(), 0);
});
