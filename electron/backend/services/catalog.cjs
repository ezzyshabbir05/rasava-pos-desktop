'use strict';

const { jsonErr, dbErr } = require('../error.cjs');
const { unixNow } = require('../utils.cjs');
const { signedStationFetch } = require('./sync.cjs');
const { requireStaffSession, requirePerm } = require('./pos.cjs');

function localMenu(state) {
  return { status: 200, body: state.db.loadMenuPayload() };
}

function localFloorplan(state) {
  return { status: 200, body: state.db.loadFloorplanPayload() };
}

async function applyAvailability(state, targetType, targetId, isAvailable, autoTurnOnAt) {
  const upper = String(targetType || 'ITEM').toUpperCase();
  const normType = upper === 'VARIATION' ? 'VARIATION' : upper === 'ADDON_OPTION' ? 'ADDON_OPTION' : 'ITEM';
  let found;
  try {
    found = state.db.setTargetAvailability(normType, targetId, Boolean(isAvailable), autoTurnOnAt ?? null);
  } catch (err) {
    return dbErr('set_target_availability', err);
  }
  if (!found) return jsonErr(404, 'ITEM_NOT_FOUND', 'Menu target not found locally');

  const now = unixNow();
  let syncedCloud = false;
  const ident = state.db.loadIdentity();
  if (ident && ident.device_status === 'ACTIVE') {
    try {
      const res = await signedStationFetch(
        'POST',
        '/api/v1/master-station/menu/availability',
        ident,
        now,
        state.appVersion,
        {
          target_type: normType,
          target_id: targetId,
          item_id: normType === 'ITEM' ? targetId : null,
          is_available: Boolean(isAvailable),
          auto_turn_on_at: isAvailable ? null : (autoTurnOnAt ?? null),
        },
      );
      if (res && res.ok) {
        syncedCloud = true;
        state.db.clearPendingAvailability(normType, targetId);
      } else {
        console.warn(`cloud availability push returned HTTP ${res ? res.status : 'err'} (queued locally)`);
        state.db.queuePendingAvailability(normType, targetId, Boolean(isAvailable), autoTurnOnAt ?? null, now);
      }
    } catch (err) {
      console.warn('cloud availability push failed (queued locally):', err.message);
      state.db.queuePendingAvailability(normType, targetId, Boolean(isAvailable), autoTurnOnAt ?? null, now);
    }
  } else {
    state.db.queuePendingAvailability(normType, targetId, Boolean(isAvailable), autoTurnOnAt ?? null, now);
  }

  state.emitLocal('CONFIG_UPDATED');
  return {
    status: 200,
    body: {
      ok: true,
      target_type: normType,
      target_id: targetId,
      item_id: targetId,
      is_available: Boolean(isAvailable),
      auto_turn_on_at: isAvailable ? null : (autoTurnOnAt ?? null),
      synced_cloud: syncedCloud,
    },
  };
}

async function localSetItemAvailability(state, headers, itemId, body) {
  const auth = requireStaffSession(headers, state, unixNow());
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'menu.manage');
  if (perm) return perm;
  return applyAvailability(state, 'ITEM', itemId, body?.is_available, body?.auto_turn_on_at);
}

async function localSetCatalogAvailability(state, headers, body) {
  const auth = requireStaffSession(headers, state, unixNow());
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'menu.manage');
  if (perm) return perm;
  return applyAvailability(
    state,
    body?.target_type || 'ITEM',
    body?.target_id,
    body?.is_available,
    body?.auto_turn_on_at,
  );
}

module.exports = {
  localMenu,
  localFloorplan,
  localSetItemAvailability,
  localSetCatalogAvailability,
};
