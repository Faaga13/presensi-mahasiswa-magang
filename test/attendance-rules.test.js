'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { addMinutesToTime, minutesBetween, isLate } = require('../lib/attendance-rules');

test('target pulang menambahkan 8 jam 15 menit kerja efektif dan 30 menit istirahat', () => {
  const elapsedPresence = 495 + 30;
  assert.equal(elapsedPresence, 525);
  assert.equal(addMinutesToTime('07:30:00', elapsedPresence), '16:15');
  assert.equal(addMinutesToTime('08:00:00', elapsedPresence), '16:45');
  assert.equal(addMinutesToTime('08:30:00', elapsedPresence), '17:15');
});

test('durasi aktual dihitung dari selisih waktu masuk dan pulang', () => {
  assert.equal(minutesBetween('08:30:00', '17:15:00'), 525);
  assert.equal(minutesBetween('08:30:00', '17:00:00'), 510);
});

test('batas keterlambatan inklusif sampai tepat 08:30:00', () => {
  assert.equal(isLate('08:29:59', '08:30'), false);
  assert.equal(isLate('08:30:00', '08:30'), false);
  assert.equal(isLate('08:30:01', '08:30'), true);
  assert.equal(isLate('08:31:00', '08:30'), true);
});
