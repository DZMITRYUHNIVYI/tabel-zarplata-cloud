'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

test('startup processes waiting and interrupted files without touching applied or hidden records', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabel-recovery-'));
  fs.mkdirSync(path.join(dir, 'telegram-files'));
  fs.writeFileSync(path.join(dir, 'telegram-files', 'original.pdf'), '%PDF-existing-original');
  const source = { fileName: 'test.pdf', mimeType: 'application/pdf' };
  fs.writeFileSync(path.join(dir, 'tabel-state.json'), JSON.stringify({ telegram: { inbox: [
    { id: 'waiting', kind: 'mandate', status: 'received', retryCount: 1,
      retryAt: new Date(Date.now() + 1500).toISOString(), source: { ...source, fileId: 'file' } },
    { id: 'interrupted', kind: 'mandate', status: 'processing', source: { ...source, localFile: 'original.pdf' } },
    { id: 'applied', kind: 'timesheet', status: 'applied', source: { ...source, fileId: 'file' } },
    { id: 'hidden', kind: 'mandate', status: 'received', hiddenAt: '2026-11-29', source: { ...source, fileId: 'file' } },
    { id: 'russo', kind: 'russo', status: 'received', source: { ...source, fileId: 'file' } },
  ] } }));
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, ['--require', './test-telegram-fetch-mock.js', 'tabel-server.js'], {
    cwd: __dirname, stdio: 'ignore',
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir,
      TELEGRAM_BOT_TOKEN: 'fake', TELEGRAM_WEBHOOK_SECRET: '', PUBLIC_BASE_URL: '',
      OPENAI_API_KEY: 'test-key', REQUIRE_OWNER_AUTH: '0', TEST_OPENAI_FAIL: '0', AI_CONCURRENCY: '1' },
  });
  const exited = once(child, 'exit');
  try {
    let rows;
    for (let attempt = 0; attempt < 60; attempt++) {
      const data = await fetch(`http://127.0.0.1:${port}/api/state`).then(res => res.json()).catch(() => null);
      rows = data?.state?.telegram?.inbox;
      if (rows?.slice(0, 2).every(row => row.status === 'needs_review')) break;
      await delay(100);
    }
    assert.deepEqual(rows?.map(row => row.status), ['needs_review', 'needs_review', 'applied', 'received', 'received']);
    assert.equal(rows[0].retryAt, undefined);
    assert.equal(rows[1].source.localFile, 'original.pdf');
    assert.equal(rows[1].ai.number, 'TEST-1');
  } finally {
    child.kill();
    await exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
