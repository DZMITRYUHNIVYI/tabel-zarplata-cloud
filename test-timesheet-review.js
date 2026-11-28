'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');

test('review edits hours, adds an employee and refuses conflicting existing hours', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tabel-review-test-'));
  const hours = Array(30).fill(0); hours[0] = 8;
  const state = { people: [{ id: 'p1', name: 'Test Person One', rate: 10 }, { id: 'p2', name: 'Test Person Two', rate: 10 }], projects: [{ id: 'proj', name: 'Test Project' }], timesheets: [{ id: 's1', projectId: 'proj', month: '2026-11', entries: [{ personId: 'p1', hours }] }], invoices: [], monthlyHours: [], settlements: [], advances: [], expenses: [], mandates: [], telegram: { chats: [], inbox: [{ id: 'review1', kind: 'timesheet', status: 'needs_review', source: { chatTitle: 'test' }, ai: { projectId: 'proj', month: '2026-11', monthEntries: { '2026-11': [{ personId: 'p1', personName: 'Test Person One', hours: Array(30).fill(0) }] } } }] } };
  fs.writeFileSync(path.join(tmp, 'tabel-state.json'), JSON.stringify(state));
  const probe = net.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const server = spawn(process.execPath, ['tabel-server.js'], { cwd: __dirname, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: tmp, TELEGRAM_BOT_TOKEN: '', TELEGRAM_WEBHOOK_SECRET: '', OPENAI_API_KEY: '', REQUIRE_OWNER_AUTH: '0' }, stdio: 'ignore' });
  let browser;
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 60; i++) { try { if ((await fetch(`${base}/health`)).ok) break; } catch {} await new Promise(resolve => setTimeout(resolve, 100)); }
    browser = await chromium.launch({ headless: true, executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', args: ['--no-sandbox'] });
    const page = await browser.newPage();
    await page.goto(base);
    await page.waitForFunction(() => typeof cloudReady !== 'undefined' && cloudReady);
    await page.locator('[data-view="inbox"]').click();
    await page.locator('[data-inbox-review="review1"]').click();
    const first = page.locator('[data-review-row]').first();
    await first.locator('[data-review-day="0"]').fill('9');
    await page.locator('#review-add-2026-11').selectOption('p2');
    await page.getByRole('button', { name: 'Добавить сотрудника' }).click();
    await page.locator('[data-review-row]').nth(1).locator('[data-review-day="1"]').fill('7.5');
    let warning = '';
    page.on('dialog', dialog => { warning = dialog.message(); return dialog.accept(); });
    await page.getByRole('button', { name: 'Подтвердить и внести в табель' }).click();
    assert.match(warning, /Конфликт/);
    await page.locator('[data-review-row]').first().locator('[data-review-day="0"]').fill('8');
    await page.getByRole('button', { name: 'Подтвердить и внести в табель' }).click();
    await page.waitForTimeout(1000);
    const result = (await (await fetch(`${base}/api/state`)).json()).state;
    assert.equal(result.timesheets[0].entries.find(row => row.personId === 'p1').hours[0], 8);
    assert.equal(result.timesheets[0].entries.find(row => row.personId === 'p2').hours[1], 7.5);
    assert.equal(result.telegram.inbox[0].reviewHistory.length, 1);
    result.telegram.inbox.push({ id: 'mandate1', kind: 'mandate', status: 'needs_review', source: { chatTitle: 'Мандаты' }, ai: { documentType: 'mandate', number: 'SYNTHETIC-1', plate: 'TEST', amount: 50, currency: 'EUR' } });
    const insert = await fetch(`${base}/api/state`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...result, _clientBaseRevision: result._serverRevision }) });
    assert.equal(insert.status, 200);
    await page.locator('#inboxRefreshBtn').click();
    await page.locator('[data-inbox-review="mandate1"]').click();
    await page.locator('#reviewMandatePerson').selectOption('p1');
    await page.locator('[data-confirm-mandate="mandate1"]').click();
    await page.waitForTimeout(1000);
    const completed = (await (await fetch(`${base}/api/state`)).json()).state;
    assert.equal(completed.mandates[0].number, 'SYNTHETIC-1');
    assert.equal(completed.mandates[0].personId, 'p1');
    assert.equal(completed.mandates[0].payment, 'unpaid');
    assert.equal(completed.mandates[0].sourceIncomingId, 'mandate1');
  } finally { if (browser) await browser.close(); server.kill(); }
});
