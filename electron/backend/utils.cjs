'use strict';

const crypto = require('node:crypto');

const IST_OFFSET_SECS = 5 * 3600 + 1800;

function unixNow() {
  return Math.floor(Date.now() / 1000);
}

/**
 * Generates an RFC 9562 UUIDv7 string (time-ordered, matching Rust `uuid::Uuid::now_v7()`).
 */
function newUuid() {
  const ms = BigInt(Date.now());
  const bytes = crypto.randomBytes(16);
  // 48-bit big-endian Unix timestamp in milliseconds
  bytes[0] = Number((ms >> 40n) & 0xffn);
  bytes[1] = Number((ms >> 32n) & 0xffn);
  bytes[2] = Number((ms >> 24n) & 0xffn);
  bytes[3] = Number((ms >> 16n) & 0xffn);
  bytes[4] = Number((ms >> 8n) & 0xffn);
  bytes[5] = Number(ms & 0xffn);
  // Version 7
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  // Variant 10xxxxxx
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Generates a cryptographically secure 256-bit bearer secret with the given prefix.
 */
function generateSecureToken(prefix) {
  return `${prefix}${crypto.randomBytes(32).toString('base64url')}`;
}

function sha256Hex(raw) {
  return crypto.createHash('sha256').update(String(raw), 'utf8').digest('hex');
}

function clamp(n, min, max) {
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

/**
 * Returns `Date` shifted into IST (`UTC+05:30`) so UTC getters yield IST wall-clock components.
 */
function istWallDate(unixTs) {
  return new Date((Number(unixTs) + IST_OFFSET_SECS) * 1000);
}

function istBusinessDate(unixTs) {
  const d = istWallDate(unixTs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function businessDateWithCutoff(unixTs, cutoffHour = 4) {
  const clamped = clamp(Number(cutoffHour) || 0, 0, 12);
  return istBusinessDate(Number(unixTs) - clamped * 3600);
}

function indiaFyCode(unixTs) {
  const d = istWallDate(unixTs);
  const y = d.getUTCFullYear();
  const startY = d.getUTCMonth() + 1 >= 4 ? y : y - 1;
  return `${String(startY % 100).padStart(2, '0')}${String((startY + 1) % 100).padStart(2, '0')}`;
}

function formatIstShort(unixTs) {
  const d = istWallDate(unixTs);
  const day = String(d.getUTCDate()).padStart(2, '0');
  const mon = String(d.getUTCMonth() + 1).padStart(2, '0');
  const yr = d.getUTCFullYear();
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${day}-${mon}-${yr} ${hh}:${mm}`;
}

function parseJsonSafe(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function parseRfc3339Unix(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / 1000);
}

/**
 * Exact integer half-up division matching Rust `(a * b + denom / 2) / denom` using BigInt.
 */
function mulDivRound(a, b, denom) {
  const d = BigInt(denom);
  if (d === 0n) return 0;
  return Number((BigInt(a) * BigInt(b) + d / 2n) / d);
}

/**
 * Exact integer truncating division matching Rust `(a * b) / denom` using BigInt.
 */
function mulDivTrunc(a, b, denom) {
  const d = BigInt(denom);
  if (d === 0n) return 0;
  return Number((BigInt(a) * BigInt(b)) / d);
}

function calcLineMinor(unitPriceMinor, qtyTh, isComp) {
  if (isComp || qtyTh <= 0) return 0;
  return mulDivRound(unitPriceMinor, qtyTh, 1000);
}

function safeStr(val, fallback = '') {
  return typeof val === 'string' ? val : fallback;
}

function safeNullStr(val) {
  return typeof val === 'string' ? val : null;
}

function safeInt(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function safeNullInt(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function safeBoolInt(val, fallback = 0) {
  if (val === null || val === undefined) return fallback;
  return val ? 1 : 0;
}

function formatUtcCompact(date = new Date()) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return { dash: `${y}${m}${d}-${hh}${mm}${ss}`, iso: `${y}${m}${d}T${hh}${mm}${ss}Z` };
}

module.exports = {
  unixNow,
  newUuid,
  generateSecureToken,
  sha256Hex,
  clamp,
  istWallDate,
  istBusinessDate,
  businessDateWithCutoff,
  indiaFyCode,
  formatIstShort,
  parseJsonSafe,
  parseRfc3339Unix,
  mulDivRound,
  mulDivTrunc,
  calcLineMinor,
  safeStr,
  safeNullStr,
  safeInt,
  safeNullInt,
  safeBoolInt,
  formatUtcCompact,
};
