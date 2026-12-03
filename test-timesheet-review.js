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
    await page.route('**/api/state', async route => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch();
      const payload = await response.json();
      const item = payload.state.telegram.inbox.find(record => record.id === 'review1');
      Object.assign(item.source, { localFile: 'fixture.png', mimeType: 'image/png' });
      payload.state.telegram.inbox.push(...Array.from({ length: 600 }, (_, index) => ({
        id: 'list-fixture-' + index, kind: 'russo', status: 'received', source: { chatTitle: 'Fixture' }
      })));
      await route.fulfill({ response, json: payload });
    });
    await page.route('**/api/telegram/source/review1', route => route.fulfill({
      contentType: 'image/png',
      body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1sAAAAASUVORK5CYII=', 'base64')
    }));
    await page.goto(base);
    await page.waitForFunction(() => typeof cloudReady !== 'undefined' && cloudReady);
    await page.locator('[data-view="inbox"]').click();
    await page.locator('[data-inbox-review="review1"]').click();
    const first = page.locator('[data-review-row]').first();
    assert.ok(await page.locator('#reviewSourceImage').isVisible());
    assert.ok(await page.locator('#inboxTable').isVisible());
    const firstCell = first.locator('[data-review-day="0"]');
    await firstCell.click();
    await page.keyboard.press('9');
    assert.equal(await firstCell.inputValue(), '9');
    await page.locator('#telegramReviewNotes').fill('Review notes');
    await page.getByText('Создать объект', { exact: true }).click();
    const projectForm = page.locator('[data-review-create="project"]');
    await projectForm.locator('[name="name"]').fill('New project in review');
    await projectForm.getByRole('button', { name: 'Создать и выбрать объект' }).click();
    assert.equal(await page.locator('#telegramReviewProject option:checked').textContent(), 'New project in review');
    await page.locator('#telegramReviewProject').selectOption('proj');
    await page.getByText('Создать сотрудника', { exact: true }).click();
    const personForm = page.locator('[data-review-create="person"]');
    await personForm.locator('[name="name"]').fill('New person in review');
    await personForm.locator('[name="bankAccount"]').fill('TEST ACCOUNT 123');
    await personForm.getByRole('button', { name: 'Создать и добавить в табель' }).click();
    assert.equal(await page.locator('[data-review-row]').nth(1).locator('option:checked').textContent(), 'New person in review');
    assert.equal(await firstCell.inputValue(), '9');
    assert.equal(await page.locator('#telegramReviewNotes').inputValue(), 'Review notes');
    assert.ok(await page.locator('#reviewSourceImage').isVisible());
    const newPersonCell = page.locator('[data-review-row]').nth(1).locator('[data-review-day="15"]');
    await newPersonCell.click();
    await page.keyboard.press('8');
    await page.evaluate(() => handleCloudConflict({ current: JSON.parse(JSON.stringify(state)) }));
    assert.ok(await page.locator('#reviewSaveConflict').isVisible());
    assert.equal(await newPersonCell.inputValue(), '8');
    assert.equal(await newPersonCell.evaluate(cell => cell === document.activeElement), true);
    await page.keyboard.press('Backspace');
    await page.keyboard.press('7');
    assert.equal(await newPersonCell.inputValue(), '7');
    await page.locator('[data-review-row]').nth(1).getByRole('button', { name: 'Убрать сотрудника' }).click();
    const roster = page.locator('[data-roster-month="2026-11"]');
    await roster.locator('summary').click();
    await roster.locator('input[value="p2"]').check();
    await roster.locator('[data-add-review-roster]').click();
    assert.equal(await firstCell.inputValue(), '9');
    const secondCell = page.locator('[data-review-row]').nth(1).locator('[data-review-day="1"]');
    await secondCell.click();
    await secondCell.pressSequentially('7,5');
    assert.equal(await secondCell.inputValue(), '7,5');
    let warning = '';
    page.on('dialog', dialog => {
      warning = dialog.message();
      return dialog.type() === 'confirm' ? dialog.dismiss() : dialog.accept();
    });
    await page.getByRole('button', { name: 'Подтвердить и внести в табель' }).click();
    assert.match(warning, /Расхождений: 1/);
    await page.locator('[data-review-row]').first().locator('[data-review-day="0"]').fill('8');
    await page.getByRole('button', { name: 'Подтвердить и внести в табель' }).click();
    await page.waitForTimeout(1000);
    const result = (await (await fetch(`${base}/api/state`)).json()).state;
    assert.equal(result.people.find(person => person.name === 'New person in review').bankAccount, 'TEST ACCOUNT 123');
    assert.equal(result.timesheets[0].entries.find(row => row.personId === 'p1').hours[0], 8);
    assert.equal(result.timesheets[0].entries.find(row => row.personId === 'p2').hours[1], 7.5);
    assert.equal(result.telegram.inbox[0].reviewHistory.length, 1);
    await page.locator('#inboxReviewPanel').getByRole('button', { name: 'Закрыть', exact: true }).click();
    assert.ok(await page.locator('#inboxTable').isVisible());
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
