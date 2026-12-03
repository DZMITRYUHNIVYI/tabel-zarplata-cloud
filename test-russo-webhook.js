'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

test('Russo webhook ignores unapproved reactions and marks only verified periods once', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tabel-reaction-test-'));
  const state = { people: [{ id: 'alice', name: 'Test Person', rate: 15, currency: 'EUR', legalEntity: 'V&V', bankAccount: '12345678901234567890123456' }],
    projects: [{ id: 'p', name: 'Test Project' }],
    timesheets: ['2026-09', '2026-10', '2026-11', '2025-11'].map((month, i) => ({
      id: 's' + i, month, projectId: 'p', entries: [{ personId: 'alice', hours: [4, 4] }]
    })), invoices: [], settlements: [], telegram: { chats: [{ chatId: '-17', purpose: 'russo' }], inbox: [] } };
  fs.writeFileSync(path.join(tmp, 'tabel-state.json'), JSON.stringify(state));
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, ['tabel-server.js'], { cwd: __dirname, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: tmp, TELEGRAM_BOT_TOKEN: '', TELEGRAM_WEBHOOK_SECRET: 'test-secret', RUSSO_APPROVER_IDS: '35', OPENAI_API_KEY: '', REQUIRE_OWNER_AUTH: '0' }, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  try {
    let available = false;
    for (let i = 0; i < 60; i++) {
      try { available = (await fetch(`${base}/api/health`)).ok; if (available) break; } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(available, 'test server did not start');
    const update = { update_id: 42, message_reaction: { chat: { id: -17 }, message_id: 24, user: { id: 31, is_bot: false }, date: 1795720000, old_reaction: [], new_reaction: [{ type: 'emoji', emoji: '👍' }] } };
    for (let i = 0; i < 2; i++) {
      const response = await fetch(`${base}/api/telegram/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 'test-secret' }, body: JSON.stringify(update) });
      assert.equal(response.status, 200);
    }
    const result = await (await fetch(`${base}/api/state`)).json();
    assert.equal(result.state.telegram.inbox.length, 1);
    assert.equal(result.state.telegram.inbox[0].reaction.action, 'thumb_added');
    assert.deepEqual(result.state.settlements, []);
    const send = async payload => {
      const response = await fetch(`${base}/api/telegram/webhook`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 'test-secret' }, body: JSON.stringify(payload) });
      assert.equal(response.status, 200);
      return response.json();
    };
    const makeMessage = (id, period, hours) => ({ message_id: id, date: 1795720000, chat: { id: -17 },
      text: `TEST PROJECT\n${period}\nV&V\n\n${hours}*15 = ${hours * 15} euro\n\nTEST PERSON\n12345678901234567890123456` });
    const react = (id, messageId, actor = 35, added = true) => send({ update_id: id, message_reaction: {
      ...update.message_reaction, message_id: messageId, user: { id: actor },
      old_reaction: added ? [] : [{ type: 'emoji', emoji: '👍' }], new_reaction: added ? [{ type: 'emoji', emoji: '👍' }] : []
    } });
    await send({ update_id: 43, message: makeMessage(25, 'НОЯБРЬ', 8) });
    assert.equal((await react(44, 25, 31)).record.status, 'needs_review');
    assert.equal((await react(45, 25)).record.status, 'applied');
    assert.equal((await react(46, 25)).record.status, 'duplicate');
    assert.equal((await react(47, 25, 35, false)).record.status, 'needs_review');
    await send({ update_id: 48, message: makeMessage(26, 'СЕНТЯБРЬ–ОКТЯБРЬ 2026', 15) });
    assert.equal((await react(49, 26)).record.status, 'needs_review');
    await send({ update_id: 50, message: makeMessage(27, 'СЕНТЯБРЬ–ОКТЯБРЬ 2026', 16) });
    assert.equal((await react(51, 27)).record.status, 'applied');
    await send({ update_id: 52, message: makeMessage(28, 'НОЯБРЬ 2025', 8) });
    await send({ update_id: 53, edited_message: makeMessage(28, 'НОЯБРЬ 2026', 8) });
    assert.equal((await react(54, 28)).record.status, 'needs_review');
    const after = await (await fetch(`${base}/api/state`)).json();
    assert.deepEqual(after.state.settlements.map(row => row.month).sort(), ['2026-09', '2026-10', '2026-11']);
  } finally { child.kill(); }
});
