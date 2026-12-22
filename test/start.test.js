// `node server/server.js` really starts the server, also from a linked install folder, and refuses unsafe settings.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'restaurant-test-start-'));
// Each run waits for its server process to exit, so its database file is closed before this clean-up (Windows locks open files).
after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

/** Runs the server file; resolves with { listening, code, output } after it listened, exited or timed out, and the process is gone. */
function run(entry, env, ms = 8000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', entry], {
      env: { ...process.env, DATA_DIR: path.join(temp, `data-${Math.random().toString(36).slice(2)}`), ...env },
    });
    let output = '';
    let result = null;
    const settle = (r) => { if (!result) { result = r; clearTimeout(timer); child.kill(); } };
    const timer = setTimeout(() => settle({ listening: false, code: null }), ms);
    child.stdout.on('data', (d) => { output += d; if (output.includes('is running')) settle({ listening: true, code: null }); });
    child.stderr.on('data', (d) => { output += d; });
    child.on('exit', (code) => { settle({ listening: false, code }); resolve({ ...result, output }); });
  });
}
const port = () => String(20000 + Math.floor(Math.random() * 20000));

test('the server starts when run directly', async () => {
  const r = await run(path.join(ROOT, 'server', 'server.js'), { PORT: port(), HOST: '127.0.0.1' });
  assert.equal(r.listening, true, r.output);
});

test('the server starts when run through a linked folder', async () => {
  const link = path.join(temp, 'app-link');
  fs.symlinkSync(ROOT, link, 'junction');
  const r = await run(path.join(link, 'server', 'server.js'), { PORT: port(), HOST: '127.0.0.1' });
  assert.equal(r.listening, true, r.output);
});

// Express already refuses these values at start (the app fails closed); this checks the message says why.
test('TRUST_PROXY values that trust every address stop the start with a clear message', async () => {
  for (const value of ['true', '0.0.0.0/0', '::/0', 'loopback, 0.0.0.0/0']) {
    const r = await run(path.join(ROOT, 'server', 'server.js'), { PORT: port(), HOST: '127.0.0.1', TRUST_PROXY: value });
    assert.equal(r.listening, false, value);
    assert.notEqual(r.code, 0, value);
    assert.match(r.output, /would trust every address/, value);
  }
});

test('TRUST_PROXY=loopback is accepted', async () => {
  const r = await run(path.join(ROOT, 'server', 'server.js'), { PORT: port(), HOST: '127.0.0.1', TRUST_PROXY: 'loopback' });
  assert.equal(r.listening, true, r.output);
});
