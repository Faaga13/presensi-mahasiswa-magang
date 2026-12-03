'use strict';

function addMinutesToTime(time, minutes) {
  const [h, m] = String(time).slice(0, 5).split(':').map(Number);
  const total = h * 60 + m + Number(minutes);
  return `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function minutesBetween(start, end) {
  const [sh, sm] = String(start).slice(0, 5).split(':').map(Number);
  const [eh, em] = String(end).slice(0, 5).split(':').map(Number);
  let diff = eh * 60 + em - (sh * 60 + sm);
  if (diff < 0) diff += 24 * 60;
  return diff;
}

function isLate(localTime, deadline) {
  return String(localTime) > `${deadline}:00`;
}

module.exports = { addMinutesToTime, minutesBetween, isLate };
