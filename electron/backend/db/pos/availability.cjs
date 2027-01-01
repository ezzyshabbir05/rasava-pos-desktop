'use strict';

const { istWallDate, newUuid, parseJsonSafe, parseRfc3339Unix } = require('../../utils.cjs');

function parseHhmm(raw) {
  const parts = String(raw || '').trim().split(':');
  if (parts.length < 2) return null;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h >= 24 || m < 0 || m >= 60) return null;
  return h * 60 + m;
}

function isWindowsActive(windowsRaw, nowTs) {
  if (!windowsRaw || !String(windowsRaw).trim()) return true;
  const val = parseJsonSafe(windowsRaw, null);
  if (!val) return true;
  const windows = Array.isArray(val) ? val : (Array.isArray(val.windows) ? val.windows : null);
  if (!windows || windows.length === 0) return true;

  const local = istWallDate(nowTs);
  // getUTCDay(): 0=Sun..6=Sat -> ISO weekday 1=Mon..7=Sun
  const rawDay = local.getUTCDay();
  const todayIso = rawDay === 0 ? 7 : rawDay;
  const prevIso = todayIso === 1 ? 7 : todayIso - 1;
  const nowMin = local.getUTCHours() * 60 + local.getUTCMinutes();

  for (const w of windows) {
    const start = parseHhmm(w?.start);
    const end = parseHhmm(w?.end);
    if (start === null || end === null) continue;
    const days = Array.isArray(w?.days) ? w.days : null;
    const matchesDay = (d) => !days || days.length === 0 || days.some((x) => Number(x) === d);
    if (start === end) {
      if (matchesDay(todayIso)) return true;
    } else if (start < end) {
      if (matchesDay(todayIso) && nowMin >= start && nowMin < end) return true;
    } else {
      if ((matchesDay(todayIso) && nowMin >= start) || (matchesDay(prevIso) && nowMin < end)) return true;
    }
  }
  return false;
}

function isScheduleIdActive(conn, scheduleId, nowTs) {
  if (!scheduleId || !String(scheduleId).trim()) return true;
  const row = conn.prepare('SELECT windows FROM menu_schedules WHERE id = ? AND is_active = 1 LIMIT 1').get(scheduleId);
  if (!row) return true;
  return isWindowsActive(row.windows, nowTs);
}

function isAutoRestoreExpired(autoTurnOnAt, nowTs) {
  const exp = parseRfc3339Unix(autoTurnOnAt);
  return exp !== null && exp <= nowTs;
}

function fetchOverrideRow(conn, itemId, variationId, sectionId, channelCode) {
  let row = null;
  if (variationId && sectionId && channelCode) {
    row = conn.prepare(
      'SELECT price_minor, is_visible FROM menu_item_price_overrides WHERE menu_item_id = ? AND menu_item_variation_id = ? AND section_id = ? AND upper(channel_code) = upper(?) LIMIT 1',
    ).get(itemId, variationId, sectionId, channelCode);
  } else if (variationId && sectionId && !channelCode) {
    row = conn.prepare(
      'SELECT price_minor, is_visible FROM menu_item_price_overrides WHERE menu_item_id = ? AND menu_item_variation_id = ? AND section_id = ? AND channel_code IS NULL LIMIT 1',
    ).get(itemId, variationId, sectionId);
  } else if (variationId && !sectionId && channelCode) {
    row = conn.prepare(
      'SELECT price_minor, is_visible FROM menu_item_price_overrides WHERE menu_item_id = ? AND menu_item_variation_id = ? AND section_id IS NULL AND upper(channel_code) = upper(?) LIMIT 1',
    ).get(itemId, variationId, channelCode);
  } else if (!variationId && sectionId && channelCode) {
    row = conn.prepare(
      'SELECT price_minor, is_visible FROM menu_item_price_overrides WHERE menu_item_id = ? AND menu_item_variation_id IS NULL AND section_id = ? AND upper(channel_code) = upper(?) LIMIT 1',
    ).get(itemId, sectionId, channelCode);
  } else if (!variationId && sectionId && !channelCode) {
    row = conn.prepare(
      'SELECT price_minor, is_visible FROM menu_item_price_overrides WHERE menu_item_id = ? AND menu_item_variation_id IS NULL AND section_id = ? AND channel_code IS NULL LIMIT 1',
    ).get(itemId, sectionId);
  } else if (!variationId && !sectionId && channelCode) {
    row = conn.prepare(
      'SELECT price_minor, is_visible FROM menu_item_price_overrides WHERE menu_item_id = ? AND menu_item_variation_id IS NULL AND section_id IS NULL AND upper(channel_code) = upper(?) LIMIT 1',
    ).get(itemId, channelCode);
  }
  if (!row) return null;
  return {
    price_minor: row.price_minor === null || row.price_minor === undefined ? null : Number(row.price_minor),
    is_visible: row.is_visible !== 0,
  };
}

function resolveItemOverride(conn, itemId, variationId, sectionId, orderChannelCode) {
  const ch = orderChannelCode && String(orderChannelCode).trim() ? orderChannelCode : null;
  const vid = variationId || null;
  const sid = sectionId || null;

  const tiers = [];
  if (vid) {
    if (sid && ch) tiers.push([vid, sid, ch]);
    if (sid) tiers.push([vid, sid, null]);
    if (ch) tiers.push([vid, null, ch]);
  }
  if (sid && ch) tiers.push([null, sid, ch]);
  if (sid) tiers.push([null, sid, null]);
  if (ch) tiers.push([null, null, ch]);

  let priceMinor = null;
  let isVisible = null;
  for (const [tv, ts, tc] of tiers) {
    if (priceMinor !== null && isVisible !== null) break;
    const found = fetchOverrideRow(conn, itemId, tv, ts, tc);
    if (!found) continue;
    if (priceMinor === null && found.price_minor !== null) priceMinor = found.price_minor;
    if (isVisible === null && (!found.is_visible || tv !== null)) isVisible = found.is_visible;
  }
  return {
    price_minor: priceMinor,
    is_visible: isVisible === null ? true : isVisible,
  };
}

function resolveEffectivePrice(conn, itemId, variationId, defaultPrice, sectionId, orderChannelCode) {
  const ovr = resolveItemOverride(conn, itemId, variationId, sectionId, orderChannelCode);
  return ovr.price_minor !== null ? ovr.price_minor : defaultPrice;
}

// Re-export placeholder so require('./availability.cjs') is clean and modular
void newUuid;

module.exports = {
  isWindowsActive,
  isScheduleIdActive,
  isAutoRestoreExpired,
  resolveItemOverride,
  resolveEffectivePrice,
};
