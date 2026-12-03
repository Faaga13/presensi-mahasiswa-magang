'use strict';
const { addMinutesToTime, minutesBetween } = require('./attendance-rules');
const WORK_START = '07:30';
function weekday(date) { return new Date(`${date}T12:00:00+07:00`).getDay(); }
function isWorkday(date) { const day = weekday(date); return day >= 1 && day <= 5; }
function dayRules(date) {
  const friday = weekday(date) === 5;
  return { friday, breakMinutes: friday ? 90 : 30, effectiveWorkMinutes: friday ? 420 : 495 };
}
function effectiveStartTime(checkin) { return checkin > `${WORK_START}:00` ? checkin : `${WORK_START}:00`; }
function targetCheckout(date, checkin) {
  const rules = dayRules(date);
  return rules.friday ? '16:00' : addMinutesToTime(effectiveStartTime(checkin), rules.effectiveWorkMinutes + rules.breakMinutes);
}
function actualEffectiveMinutes(date, checkin, checkout) {
  if (!checkin || !checkout) return null;
  return Math.max(0, minutesBetween(effectiveStartTime(checkin), checkout) - dayRules(date).breakMinutes);
}
module.exports = { WORK_START, weekday, isWorkday, dayRules, effectiveStartTime, targetCheckout, actualEffectiveMinutes };
