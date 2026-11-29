'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

test('mandate attachment enters queue, preserves original and creates a review draft', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tabel-mandate-test-'));
  fs.writeFileSync(path.join(tmp, 'tabel-state.json'), JSON.stringify({ people: [], projects: [], timesheets: [], invoices: [], settlements: [], mandates: [], telegram: { chats: [{ chatId: '-17', purpose: 'mandate' }], inbox: [] } }));
  const probe = net.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const server = spawn(process.execPath, ['--require', './test-telegram-fetch-mock.js', 'tabel-server.js'], { cwd: __dirname, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: tmp, TELEGRAM_BOT_TOKEN: 'fake', TELEGRAM_WEBHOOK_SECRET: 'test-secret', OPENAI_API_KEY: 'test-key', PUBLIC_BASE_URL: '', REQUIRE_OWNER_AUTH: '0' }, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch(`${base}/health`)).ok) break; } catch {} await new Promise(resolve => setTimeout(resolve, 100)); }
    const update = { update_id: 71, message: { message_id: 12, chat: { id: -17, title: 'Мандаты' }, document: { file_id: 'test-file', file_name: 'document.pdf', mime_type: 'application/pdf', file_size: 18 } } };
    const response = await fetch(`${base}/api/telegram/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'test-secret' }, body: JSON.stringify(update) });
    assert.equal(response.status, 200);
    let state;
    for (let i = 0; i < 60; i++) { state = (await (await fetch(`${base}/api/state`)).json()).state; if (state.telegram.inbox[0]?.status === 'needs_review') break; await new Promise(resolve => setTimeout(resolve, 100)); }
    assert.equal(state.telegram.inbox[0].status, 'needs_review');
    assert.equal(state.telegram.inbox[0].ai.number, 'TEST-1');
    assert.equal(fs.readFileSync(path.join(tmp, 'telegram-files', state.telegram.inbox[0].source.localFile), 'utf8'), '%PDF-test-original');
    assert.deepEqual(state.settlements, []);
    assert.deepEqual(state.mandates, []);
    const queued = { id: 'unconfigured-test', kind: 'unconfigured', status: 'received', source: { chatId: '-17', chatTitle: 'Мандаты', fileId: 'second-file', fileName: 'second.pdf', mimeType: 'application/pdf' } };
    state.telegram.inbox.push(queued);
    const initialSave = await fetch(`${base}/api/state`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...state, _clientBaseRevision: state._serverRevision }) });
    assert.equal(initialSave.status, 200);
    state = (await (await fetch(`${base}/api/state`)).json()).state;
    state.telegram.inbox.find(item => item.id === queued.id).kind = 'mandate';
    const assign = await fetch(`${base}/api/state`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...state, _clientBaseRevision: state._serverRevision }) });
    assert.equal(assign.status, 200);
    for (let i = 0; i < 60; i++) { state = (await (await fetch(`${base}/api/state`)).json()).state; if (state.telegram.inbox.find(item => item.id === queued.id)?.status === 'needs_review') break; await new Promise(resolve => setTimeout(resolve, 100)); }
    assert.equal(state.telegram.inbox.find(item => item.id === queued.id).status, 'needs_review');
  } finally { server.kill(); }
});

for (const [code, expected] of [[400, 'failed'], [503, 'received']]) {
test(`preserves the original and handles OpenAI HTTP ${code}`, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tabel-mandate-fail-test-'));
  fs.writeFileSync(path.join(tmp, 'tabel-state.json'), JSON.stringify({ people: [], projects: [], timesheets: [], invoices: [], settlements: [], telegram: { chats: [{ chatId: '-17', purpose: 'mandate' }], inbox: [] } }));
  const probe = net.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const server = spawn(process.execPath, ['--require', './test-telegram-fetch-mock.js', 'tabel-server.js'], { cwd: __dirname, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: tmp, TELEGRAM_BOT_TOKEN: 'fake', TELEGRAM_WEBHOOK_SECRET: 'test-secret', OPENAI_API_KEY: 'test-key', PUBLIC_BASE_URL: '', REQUIRE_OWNER_AUTH: '0', TEST_OPENAI_FAIL: String(code) }, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch(`${base}/health`)).ok) break; } catch {} await new Promise(resolve => setTimeout(resolve, 100)); }
    const update = { update_id: 72, message: { message_id: 13, chat: { id: -17, title: 'Мандаты' }, document: { file_id: 'test-file', file_name: 'document.pdf', mime_type: 'application/pdf' } } };
    const response = await fetch(`${base}/api/telegram/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'test-secret' }, body: JSON.stringify(update) });
    assert.equal(response.status, 200);
    let record;
    for (let i = 0; i < 60; i++) { record = (await (await fetch(`${base}/api/state`)).json()).state.telegram.inbox[0]; if (record?.error === 'test failure') break; await new Promise(resolve => setTimeout(resolve, 100)); }
    assert.equal(record.status, expected);
    assert.equal(record.error, 'test failure');
    if (code === 503) {
      assert.equal(record.retryCount, 1);
      assert.ok(Date.parse(record.retryAt) > Date.now());
    } else assert.equal(record.retryAt, undefined);
    assert.equal(fs.readFileSync(path.join(tmp, 'telegram-files', record.source.localFile), 'utf8'), '%PDF-test-original');
  } finally { server.kill(); }
});
}
