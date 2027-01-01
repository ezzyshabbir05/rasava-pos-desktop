'use strict';

const { jsonErr } = require('../error.cjs');
const { unixNow } = require('../utils.cjs');

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_SECS = 30;
const POS_PIN_REGEX = /^[0-9]{6}$/;
const throttleMap = new Map();

function checkLockout(username, now) {
  const key = String(username || '').trim().toLowerCase();
  const entry = throttleMap.get(key);
  if (!entry) return null;
  if (entry.fails >= MAX_FAILED_ATTEMPTS && now - entry.lastTs < LOCKOUT_SECS) {
    return LOCKOUT_SECS - (now - entry.lastTs);
  }
  return null;
}

function recordAttempt(username, ok, now) {
  const key = String(username || '').trim().toLowerCase();
  if (ok) {
    throttleMap.delete(key);
    return;
  }
  if (throttleMap.size >= 1000) {
    for (const [k, v] of throttleMap.entries()) {
      if (now - v.lastTs >= LOCKOUT_SECS) throttleMap.delete(k);
    }
  }
  const prev = throttleMap.get(key);
  if (!prev || now - prev.lastTs >= LOCKOUT_SECS) {
    throttleMap.set(key, { fails: 1, lastTs: now });
  } else {
    throttleMap.set(key, { fails: prev.fails + 1, lastTs: now });
  }
}

async function localStaffLogin(state, req) {
  const username = String(req?.username || '').trim();
  const pin = String(req?.pin ?? '').trim();
  if (!username || !pin) {
    return jsonErr(400, 'MISSING_CREDENTIALS', 'Enter both username and 6-digit PIN.');
  }
  if (!POS_PIN_REGEX.test(pin)) {
    return jsonErr(400, 'INVALID_PIN_FORMAT', 'POS PIN must be strictly 6 numeric digits.');
  }
  const now = unixNow();
  const wait = checkLockout(username, now);
  if (wait !== null) {
    return jsonErr(429, 'STAFF_AUTH_LOCKED', `Too many failed attempts. Try again in ${wait}s.`);
  }
  if (state.db.activeStaffCount() === 0) {
    return jsonErr(
      401,
      'NO_STAFF_SYNCED',
      'No crew accounts with a 6-digit POS PIN are synced yet. Set POS PINs in Rasava Meridian and click Sync now.',
    );
  }
  const data = await state.db.loginStaffPin(username, pin, now);
  if (!data) {
    recordAttempt(username, false, now);
    return jsonErr(401, 'INVALID_STAFF_CREDENTIALS', 'Invalid username or PIN.');
  }
  recordAttempt(username, true, now);
  return { status: 200, body: data };
}

async function localStaffSwitch(state, headers, req) {
  const oldTok = headers['x-staff-token'] ? String(headers['x-staff-token']) : '';
  const resp = await localStaffLogin(state, req);
  if (resp.status >= 200 && resp.status < 300 && oldTok.trim()) {
    state.db.logoutStaffSession(oldTok);
  }
  return resp;
}

function localStaffLogout(state, req) {
  const tok = req?.token ? String(req.token) : '';
  if (tok) state.db.logoutStaffSession(tok);
  return { status: 200, body: { ok: true } };
}

function localStaffRestore(state, req) {
  const tok = req?.token ? String(req.token).trim() : '';
  if (!tok) return jsonErr(401, 'SESSION_EXPIRED', 'No active staff session.');
  const data = state.db.restoreStaffSession(tok, unixNow());
  if (!data) return jsonErr(401, 'SESSION_EXPIRED', 'Staff session expired or account is inactive.');
  return { status: 200, body: data };
}

function localStaffActiveIds(state) {
  return { status: 200, body: { ids: state.db.activeStaffIds() } };
}

module.exports = {
  localStaffLogin,
  localStaffSwitch,
  localStaffLogout,
  localStaffRestore,
  localStaffActiveIds,
};
