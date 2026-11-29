'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { isObviousTelegramNoise, shouldKeepTelegramMessage } = require('./telegram-noise');

test('recognizes only whole, obvious conversational messages', () => {
  for (const text of ['тест', 'ТЕСТ!', 'ку-ку', 'Спасибо', 'ok', 'Доброе утро']) assert.equal(isObviousTelegramNoise(text, false), true, text);
  for (const text of ['тест 10 часов', 'Привет, аванс 100', 'Дима 10 часов', '100', '12345678901234567890123456', 'оплатил', '']) assert.equal(isObviousTelegramNoise(text, false), false, text);
});
test('never discards documents or photos even with a test caption', () => {
  assert.equal(isObviousTelegramNoise('тест', true), false);
});

test('work inbox keeps structured messages and attachments, not casual group chat', () => {
  for (const kind of ['timesheet', 'russo', 'approval', 'mandate', 'unconfigured']) {
    assert.equal(shouldKeepTelegramMessage(kind, 'Дима в конце года взялся за работу', false), false, kind);
    assert.equal(shouldKeepTelegramMessage(kind, 'привет', true), true, kind);
  }
  assert.equal(shouldKeepTelegramMessage('timesheet', 'Сотрудник 10 часов', false), true);
  assert.equal(shouldKeepTelegramMessage('russo', 'Сотрудник 166*14 = 2324 euro', false), true);
  assert.equal(shouldKeepTelegramMessage('mandate', 'Штраф 50 EUR', false), true);
});
