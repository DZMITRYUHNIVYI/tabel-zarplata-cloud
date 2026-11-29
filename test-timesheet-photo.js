'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { timesheetPhotoViews } = require('./timesheet-photo');

test('keeps the original orientation and provides both sideways alternatives on retry', async () => {
  const input = await sharp({ create: { width: 80, height: 120, channels: 3, background: 'white' } }).jpeg().toBuffer();
  assert.equal((await timesheetPhotoViews(input, false)).length, 1);
  const dimensions = await Promise.all((await timesheetPhotoViews(input, true)).map(async view => {
    const { width, height } = await sharp(view).metadata();
    return [width, height];
  }));
  assert.deepEqual(dimensions, [[80, 120], [120, 80], [120, 80]]);
});
