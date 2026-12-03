'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

test('owner gate protects data, writes, files and leaves webhook protected separately', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tabel-owner-test-'));
  fs.writeFileSync(path.join(tmp, 'tabel-state.json'), JSON.stringify({ people: [], projects: [], timesheets: [], invoices: [], telegram: { chats: [{ chatId: '-100123', purpose: 'timesheet' }], inbox: [] } }));
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const salt = Buffer.alloc(16, 9);
  const hash = `scrypt$${salt.toString('hex')}$${crypto.scryptSync('example-password', salt, 64).toString('hex')}`;
  const child = spawn(process.execPath, ['tabel-server.js'], { cwd: __dirname, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: tmp, TELEGRAM_BOT_TOKEN: '', TELEGRAM_WEBHOOK_SECRET: 'test-secret', OPENAI_API_KEY: '', PUBLIC_BASE_URL: base, REQUIRE_OWNER_AUTH: '1', OWNER_PASSWORD_HASH: hash, OWNER_INSECURE_LOCAL_COOKIE: '1' }, stdio: 'ignore' });
  try {
    let ready = false;
    for (let i = 0; i < 60; i++) { try { if ((await fetch(`${base}/health`)).ok) { ready = true; break; } } catch {} await new Promise(r => setTimeout(r, 100)); }
    assert.ok(ready);
    const mode = await fetch(`${base}/api/auth-mode`, { headers: { origin: 'null' } });
    assert.equal(mode.headers.get('access-control-allow-origin'), '*');
    assert.equal((await mode.json()).ownerLoginRequired, true);
    assert.equal((await fetch(`${base}/api/state`)).status, 401);
    assert.equal((await fetch(`${base}/api/backup`)).status, 401);
    assert.equal((await fetch(`${base}/staff`)).status, 200);
    assert.equal((await fetch(`${base}/staff/data`)).status, 401);
    assert.equal((await fetch(`${base}/staff/mandates/overview`)).status, 401);
    assert.equal((await fetch(`${base}/api/staff-admin`)).status, 401);
    assert.equal((await fetch(`${base}/api/telegram/source/test`)).status, 401);
    assert.equal((await fetch(`${base}/api/state`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: '{}' })).status, 401);
    assert.equal((await fetch(`${base}/api/login`, { method: 'POST', headers: { origin: 'https://elsewhere.invalid', 'content-type': 'application/json' }, body: JSON.stringify({ password: 'example-password' }) })).status, 403);
    assert.equal((await fetch(`${base}/api/telegram/webhook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
    const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ password: 'example-password' }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(`${base}/api/staff-admin`, { headers: { cookie } })).status, 200);
    assert.equal((await fetch(`${base}/api/state`, { headers: { cookie } })).status, 200);
    const backup = await fetch(`${base}/api/backup`, { headers: { cookie } });
    assert.equal(backup.status, 200);
    assert.equal((await backup.json()).format, 'tabel-backup-v1');
    const original = Buffer.from('%PDF-test-history');
    const upload = (headers, changes = {}) => fetch(`${base}/api/telegram/history-original`, {
      method: 'POST', headers: { origin: base, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ chatId: '-100123', messageId: 12, fileName: 'test.pdf', base64: original.toString('base64'), ...changes }),
    });
    assert.equal((await upload({})).status, 401);
    assert.equal((await upload({ cookie }, { chatId: '-100999' })).status, 400);
    assert.equal((await upload({ cookie }, { base64: Buffer.from('<html>').toString('base64') })).status, 415);
    assert.equal((await upload({ cookie })).status, 201);
    assert.equal((await (await upload({ cookie })).json()).duplicate, true);
    assert.equal((await (await upload({ cookie }, { messageId: 13 })).json()).duplicate, true);
    const { state } = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json();
    assert.deepEqual(state.timesheets, []);
    assert.equal(state.telegram.inbox.length, 1);
    const [record] = state.telegram.inbox;
    assert.equal(record.status, 'history_imported');
    const preserved = await fetch(`${base}/api/telegram/source/${record.id}`, { headers: { cookie } });
    assert.deepEqual(Buffer.from(await preserved.arrayBuffer()), original);
    const previewUrl = `${base}/api/telegram/source/${record.id}?preview=pdf`;
    assert.equal((await fetch(previewUrl)).status, 401);
    const preview = await fetch(previewUrl, { headers: { cookie } });
    assert.equal(preview.headers.get('content-type'), 'application/pdf');
    assert.deepEqual(Buffer.from(await preview.arrayBuffer()), original);
    assert.equal((await fetch(`${base}/api/state`, { method: 'POST', headers: { cookie, origin: 'https://elsewhere.invalid', 'content-type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await fetch(`${base}/api/logout`, { method: 'POST', headers: { cookie, origin: base } })).status, 200);
    assert.equal((await fetch(`${base}/api/state`, { headers: { cookie } })).status, 401);
  } finally { child.kill(); }
});

test('viewer can read only their own approved project rows and revocation takes effect immediately', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tabel-viewer-test-'));
  fs.writeFileSync(path.join(tmp, 'tabel-state.json'), JSON.stringify({
    people: [{ id: 'alice', name: 'Alice', rate: 42 }, { id: 'bob', name: 'Bob' }],
    projects: [{ id: 'allowed', name: 'Allowed' }, { id: 'private', name: 'Private' }],
    timesheets: [
      { month: '2026-11', projectId: 'allowed', entries: [{ personId: 'alice', hours: [8] }, { personId: 'bob', hours: [12] }] },
      { month: '2026-11', projectId: 'private', entries: [{ personId: 'alice', hours: [10] }] }
    ], settlements: [{ amount: 500 }], telegram: { inbox: [] }
  }));
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${probe.address().port}`;
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const salt = Buffer.alloc(16, 8);
  const hash = `scrypt$${salt.toString('hex')}$${crypto.scryptSync('example-password', salt, 64).toString('hex')}`;
  const child = spawn(process.execPath, ['tabel-server.js'], {
    cwd: __dirname, stdio: 'ignore',
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: tmp, PUBLIC_BASE_URL: base,
      REQUIRE_OWNER_AUTH: '1', OWNER_PASSWORD_HASH: hash, OWNER_INSECURE_LOCAL_COOKIE: '1', TELEGRAM_BOT_TOKEN: '', ENABLE_LEGACY_EMPLOYEE_VIEWER: '1' },
  });
  const get = (route, cookie) => fetch(base + route, { headers: cookie ? { cookie } : {} });
  const post = (route, data, cookie, origin = base) => fetch(base + route, {
    method: 'POST', headers: { origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(data),
  });
  try {
    let ready = false;
    for (let i = 0; i < 60; i++) {
      try { if ((await get('/health')).ok) { ready = true; break; } } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready);
    assert.equal((await get('/view')).status, 200);
    assert.equal((await get('/api/viewer/timesheets')).status, 401);
    const owner = (await post('/api/login', { password: 'example-password' })).headers.get('set-cookie').split(';')[0];
    const grant = { action: 'issue', personId: 'alice', projectIds: ['allowed'] };
    assert.equal((await post('/api/viewer-admin', grant)).status, 401);
    assert.equal((await post('/api/viewer-admin', grant, owner, 'https://other.invalid')).status, 403);
    const { key } = await (await post('/api/viewer-admin', grant, owner)).json();
    assert.ok(!fs.readFileSync(path.join(tmp, 'viewer-access.json'), 'utf8').includes(key));
    const viewer = (await post('/api/viewer/login', { key })).headers.get('set-cookie').split(';')[0];
    assert.deepEqual(await (await get('/api/viewer/timesheets', viewer)).json(), {
      name: 'Alice', sheets: [{ project: 'Allowed', month: '2026-11', hours: [8, ...Array(29).fill(0)] }],
    });
    for (const route of ['/api/viewer-admin', '/api/state', '/api/backup', '/api/telegram/source/test']) {
      assert.equal((await get(route, viewer)).status, 401);
    }
    assert.equal((await post('/api/state', {}, viewer)).status, 401);
    assert.equal((await post('/api/viewer/timesheets', {}, viewer)).status, 404);
    const update = { ...grant, action: 'update', projectIds: ['private'] };
    assert.equal((await post('/api/viewer-admin', update, viewer)).status, 401);
    assert.equal((await post('/api/viewer-admin', { ...update, projectIds: ['unknown'] }, owner)).status, 400);
    assert.equal((await post('/api/viewer-admin', update, owner)).status, 200);
    assert.deepEqual(await (await get('/api/viewer/timesheets', viewer)).json(), {
      name: 'Alice', sheets: [{ project: 'Private', month: '2026-11', hours: [10, ...Array(29).fill(0)] }],
    });
    const { grants } = await (await get('/api/viewer-admin', owner)).json();
    assert.equal((await post('/api/viewer-admin', { action: 'revoke', id: grants[0].id }, owner)).status, 200);
    assert.equal((await get('/api/viewer/timesheets', viewer)).status, 401);
    assert.equal((await post('/api/viewer/login', { key })).status, 401);
  } finally { child.kill(); }
});
