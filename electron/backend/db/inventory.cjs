'use strict';

const { newUuid, clamp, mulDivRound, parseJsonSafe, safeBoolInt } = require('../utils.cjs');

const MAX_RECIPE_DEPTH = 5;

function loadOutletSettingsJsonTx(tx) {
  const row = tx.prepare('SELECT payload FROM outlet_settings WHERE id = 1').get();
  return row ? parseJsonSafe(row.payload, {}) : {};
}

function applyYieldLossTh(netBaseTh, yieldLossBps) {
  if (netBaseTh <= 0) return 0;
  const bps = clamp(Number(yieldLossBps) || 0, 0, 9000);
  const denom = 10000 - bps;
  return mulDivRound(netBaseTh, 10000, denom);
}

function convertToBaseTh(inputQtyTh, factorToBaseTh) {
  if (inputQtyTh <= 0 || factorToBaseTh <= 0) return 0;
  return mulDivRound(inputQtyTh, factorToBaseTh, 1000);
}

function costMinorFromMp(baseQtyTh, avgMp) {
  if (baseQtyTh <= 0 || avgMp <= 0) return 0;
  return mulDivRound(baseQtyTh, avgMp, 1000000);
}

function isInventoryTrackedTx(tx) {
  const settings = loadOutletSettingsJsonTx(tx);
  return String(settings?.inventory_mode || 'DISABLED').toUpperCase() === 'TRACKED';
}

function deductionModeTx(tx) {
  const settings = loadOutletSettingsJsonTx(tx);
  return String(settings?.inventory_deduction_mode || 'ON_SALE_ASYNC').toUpperCase();
}

function autoUnavailableEnabledTx(tx) {
  const settings = loadOutletSettingsJsonTx(tx);
  return Boolean(settings?.auto_unavailable_on_zero_stock);
}

function expandRecipeRecursiveTx(tx, recipeId, yieldQtyTh, neededQtyTh, depth, out) {
  if (neededQtyTh <= 0 || yieldQtyTh <= 0) return;
  const lines = tx.prepare(
    'SELECT inventory_item_id, base_qty_th, yield_loss_bps FROM recipe_lines WHERE recipe_id = ?',
  ).all(recipeId);
  for (const ln of lines) {
    const gross = applyYieldLossTh(ln.base_qty_th, ln.yield_loss_bps);
    const reqTh = mulDivRound(gross, neededQtyTh, yieldQtyTh);
    if (reqTh <= 0) continue;
    const sub =
      depth < MAX_RECIPE_DEPTH
        ? tx.prepare("SELECT id, yield_qty_th FROM recipes WHERE target_type = 'INVENTORY_ITEM' AND target_id = ? LIMIT 1").get(ln.inventory_item_id)
        : null;
    if (sub) {
      expandRecipeRecursiveTx(tx, sub.id, Math.max(1, sub.yield_qty_th), reqTh, depth + 1, out);
    } else {
      out.set(ln.inventory_item_id, (out.get(ln.inventory_item_id) || 0) + reqTh);
    }
  }
}

function onInvoiceSettledInventoryHook(tx, invoiceId, actorName, nowTs, enqueueOutboxTx) {
  if (!isInventoryTrackedTx(tx)) return 0;
  if (deductionModeTx(tx) !== 'ON_SALE_ASYNC') return 0;

  const row = tx.prepare(
    'SELECT inventory_deducted, line_items, invoice_number FROM invoices WHERE id = ?',
  ).get(invoiceId);
  if (!row || row.inventory_deducted !== 0) return 0;

  const lines = parseJsonSafe(row.line_items, []);
  const totals = new Map();

  for (const ln of lines) {
    const orderItemId = ln.order_item_id;
    const qtyTh = Number(ln.quantity_thousandths) || 0;
    if (!orderItemId || qtyTh <= 0) continue;
    const itemMeta = tx.prepare(
      'SELECT menu_item_id, menu_item_variation_id, selected_modifiers FROM order_items WHERE id = ?',
    ).get(orderItemId);
    if (!itemMeta) continue;

    const variationRecipe = itemMeta.menu_item_variation_id
      ? tx.prepare("SELECT id, yield_qty_th FROM recipes WHERE target_type = 'VARIATION' AND target_id = ? LIMIT 1").get(itemMeta.menu_item_variation_id)
      : null;

    if (variationRecipe) {
      expandRecipeRecursiveTx(tx, variationRecipe.id, Math.max(1, variationRecipe.yield_qty_th), qtyTh, 0, totals);
    } else {
      const directRow = itemMeta.menu_item_id
        ? tx.prepare('SELECT direct_inventory_item_id FROM menu_items WHERE id = ?').get(itemMeta.menu_item_id)
        : null;
      const directItem = directRow && directRow.direct_inventory_item_id ? directRow.direct_inventory_item_id : null;
      if (directItem) {
        totals.set(directItem, (totals.get(directItem) || 0) + qtyTh);
      } else if (itemMeta.menu_item_id) {
        const itemRecipe = tx.prepare(
          "SELECT id, yield_qty_th FROM recipes WHERE target_type = 'MENU_ITEM' AND target_id = ? LIMIT 1",
        ).get(itemMeta.menu_item_id);
        if (itemRecipe) {
          expandRecipeRecursiveTx(tx, itemRecipe.id, Math.max(1, itemRecipe.yield_qty_th), qtyTh, 0, totals);
        }
      }
    }

    const mods = parseJsonSafe(itemMeta.selected_modifiers, []);
    if (Array.isArray(mods)) {
      for (const m of mods) {
        const modQty = Math.max(1, Number(m?.qty) || 1);
        if (!m?.addon_option_id) continue;
        const optRec = tx.prepare(
          "SELECT id, yield_qty_th FROM recipes WHERE target_type = 'ADDON_OPTION' AND target_id = ? LIMIT 1",
        ).get(m.addon_option_id);
        if (optRec) {
          expandRecipeRecursiveTx(tx, optRec.id, Math.max(1, optRec.yield_qty_th), qtyTh * modQty, 0, totals);
        }
      }
    }
  }

  const autoUnavailable = autoUnavailableEnabledTx(tx);
  let written = 0;
  for (const [iid, deductTh] of totals.entries()) {
    if (deductTh <= 0) continue;
    const meta = tx.prepare(
      'SELECT base_unit_code, avg_unit_cost_mp, cloud_stock_th FROM inventory_items WHERE id = ?',
    ).get(iid);
    if (!meta) continue;
    const cost = costMinorFromMp(deductTh, meta.avg_unit_cost_mp);
    const idempKey = `sale:${invoiceId}:${iid}`;
    const mvId = newUuid();
    const res = tx.prepare(
      "INSERT OR IGNORE INTO local_stock_ledger (id, idempotency_key, inventory_item_id, movement_type, unit_code, input_qty_th, base_delta_th, unit_cost_mp, total_cost_minor, reference_type, reference_id, notes, actor_name, synced, created_at) VALUES (?,?,?,'SALE_DEPLETION',?,?,?,?,?,'INVOICE',?,?,?,0,?)",
    ).run(mvId, idempKey, iid, meta.base_unit_code, -deductTh, -deductTh, meta.avg_unit_cost_mp, cost, invoiceId, `Bill ${row.invoice_number}`, actorName, nowTs);
    if (Number(res.changes) > 0) {
      enqueueOutboxTx(tx, 'STOCK_LEDGER_ENTRY', {
        id: mvId,
        idempotency_key: idempKey,
        inventory_item_id: iid,
        movement_type: 'SALE_DEPLETION',
        unit_code: meta.base_unit_code,
        input_qty_th: -deductTh,
        base_delta_th: -deductTh,
        unit_cost_mp: meta.avg_unit_cost_mp,
        total_cost_minor: cost,
        reference_type: 'INVOICE',
        reference_id: invoiceId,
        notes: `Bill ${row.invoice_number}`,
        actor_name: actorName,
        created_at: nowTs,
      }, nowTs);
      written += 1;

      if (autoUnavailable) {
        const pdRow = tx.prepare(
          'SELECT COALESCE(SUM(base_delta_th), 0) AS s FROM local_stock_ledger WHERE inventory_item_id = ? AND synced = 0',
        ).get(iid);
        const pendingDelta = pdRow ? Number(pdRow.s) : 0;
        if (meta.cloud_stock_th + pendingDelta <= 0) {
          try {
            tx.prepare('UPDATE menu_items SET is_available = 0 WHERE direct_inventory_item_id = ? AND is_available = 1').run(iid);
            tx.prepare("UPDATE menu_item_variations SET is_available = 0 WHERE is_available = 1 AND id IN (SELECT target_id FROM recipes r JOIN recipe_lines ri ON ri.recipe_id = r.id WHERE r.target_type = 'VARIATION' AND ri.inventory_item_id = ?)").run(iid);
            tx.prepare("UPDATE addon_options SET is_available = 0 WHERE is_available = 1 AND id IN (SELECT target_id FROM recipes r JOIN recipe_lines ri ON ri.recipe_id = r.id WHERE r.target_type = 'ADDON_OPTION' AND ri.inventory_item_id = ?)").run(iid);
          } catch (err) {
            console.warn('auto_unavailable update failed:', err.message);
          }
        }
      }
    }
  }

  tx.prepare('UPDATE invoices SET inventory_deducted = 1 WHERE id = ?').run(invoiceId);
  return written;
}

function resolveOrderItemsTotals(tx, ids) {
  const totals = new Map();
  for (const oid of ids || []) {
    const row = tx.prepare(
      'SELECT menu_item_id, menu_item_variation_id, quantity_thousandths, selected_modifiers FROM order_items WHERE id = ?',
    ).get(oid);
    if (!row || row.quantity_thousandths <= 0) continue;
    const directRow = row.menu_item_id
      ? tx.prepare('SELECT direct_inventory_item_id FROM menu_items WHERE id = ?').get(row.menu_item_id)
      : null;
    const direct = directRow && directRow.direct_inventory_item_id ? directRow.direct_inventory_item_id : null;
    if (direct) {
      totals.set(direct, (totals.get(direct) || 0) + row.quantity_thousandths);
    } else {
      const rec =
        (row.menu_item_variation_id &&
          tx.prepare("SELECT id, yield_qty_th FROM recipes WHERE target_type = 'VARIATION' AND target_id = ? LIMIT 1").get(row.menu_item_variation_id)) ||
        (row.menu_item_id &&
          tx.prepare("SELECT id, yield_qty_th FROM recipes WHERE target_type = 'MENU_ITEM' AND target_id = ? LIMIT 1").get(row.menu_item_id));
      if (rec) {
        expandRecipeRecursiveTx(tx, rec.id, Math.max(1, rec.yield_qty_th), row.quantity_thousandths, 0, totals);
      }
    }
    const mods = parseJsonSafe(row.selected_modifiers, []);
    if (Array.isArray(mods)) {
      for (const m of mods) {
        const modQty = Math.max(1, Number(m?.qty) || 1);
        if (!m?.addon_option_id) continue;
        const optRec = tx.prepare(
          "SELECT id, yield_qty_th FROM recipes WHERE target_type = 'ADDON_OPTION' AND target_id = ? LIMIT 1",
        ).get(m.addon_option_id);
        if (optRec) {
          expandRecipeRecursiveTx(tx, optRec.id, Math.max(1, optRec.yield_qty_th), row.quantity_thousandths * modQty, 0, totals);
        }
      }
    }
  }
  return totals;
}

function onCreditNoteInventoryHook(tx, cnId, cnNumber, restockIds, wasteIds, reason, actorName, nowTs, enqueueOutboxTx) {
  if (!isInventoryTrackedTx(tx)) return;
  if ((!restockIds || !restockIds.length) && (!wasteIds || !wasteIds.length)) return;

  for (const [iid, qtyTh] of resolveOrderItemsTotals(tx, restockIds).entries()) {
    if (qtyTh <= 0) continue;
    const meta = tx.prepare('SELECT base_unit_code, avg_unit_cost_mp FROM inventory_items WHERE id = ?').get(iid);
    if (!meta) continue;
    const cost = costMinorFromMp(qtyTh, meta.avg_unit_cost_mp);
    const idemp = `cn_restock:${cnId}:${iid}`;
    const mvId = newUuid();
    const res = tx.prepare(
      "INSERT OR IGNORE INTO local_stock_ledger (id, idempotency_key, inventory_item_id, movement_type, unit_code, input_qty_th, base_delta_th, unit_cost_mp, total_cost_minor, reference_type, reference_id, notes, actor_name, synced, created_at) VALUES (?,?,?,'REFUND_RESTOCK',?,?,?,?,?,'CREDIT_NOTE',?,?,?,0,?)",
    ).run(mvId, idemp, iid, meta.base_unit_code, qtyTh, qtyTh, meta.avg_unit_cost_mp, cost, cnId, `Restock ${cnNumber}: ${reason}`, actorName, nowTs);
    if (Number(res.changes) > 0) {
      enqueueOutboxTx(tx, 'STOCK_LEDGER_ENTRY', {
        id: mvId,
        idempotency_key: idemp,
        inventory_item_id: iid,
        movement_type: 'REFUND_RESTOCK',
        unit_code: meta.base_unit_code,
        input_qty_th: qtyTh,
        base_delta_th: qtyTh,
        unit_cost_mp: meta.avg_unit_cost_mp,
        total_cost_minor: cost,
        reference_type: 'CREDIT_NOTE',
        reference_id: cnId,
        notes: `Restock ${cnNumber}: ${reason}`,
        actor_name: actorName,
        created_at: nowTs,
      }, nowTs);
    }
  }

  for (const [iid, qtyTh] of resolveOrderItemsTotals(tx, wasteIds).entries()) {
    if (qtyTh <= 0) continue;
    const meta = tx.prepare('SELECT base_unit_code, avg_unit_cost_mp FROM inventory_items WHERE id = ?').get(iid);
    if (!meta) continue;
    const cost = costMinorFromMp(qtyTh, meta.avg_unit_cost_mp);
    const wid = newUuid();
    enqueueOutboxTx(tx, 'WASTAGE_LOG', {
      id: wid,
      inventory_item_id: iid,
      unit_code: meta.base_unit_code,
      input_qty_th: qtyTh,
      base_qty_th: qtyTh,
      reason: 'GUEST_RETURN',
      cost_minor: cost,
      notes: `${cnNumber}: ${reason}`,
      actor_name: actorName,
      created_at: nowTs,
    }, nowTs);
  }
}

module.exports = function attachInventoryMethods(LocalDb) {
  const p = LocalDb.prototype;

  p.getInventoryCursor = function getInventoryCursor() {
    const row = this.conn.prepare('SELECT inventory_version FROM sync_cursors WHERE id = 1').get();
    return row ? Number(row.inventory_version) || 0 : 0;
  };

  p.saveInventoryCursor = function saveInventoryCursor(version) {
    this.conn.prepare(
      'INSERT INTO sync_cursors (id, inventory_version) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET inventory_version = excluded.inventory_version',
    ).run(version);
  };

  p.isInventoryTracked = function isInventoryTracked() {
    return isInventoryTrackedTx(this.conn);
  };

  p.saveInventoryBundle = function saveInventoryBundle(bundle) {
    if (!bundle || typeof bundle !== 'object') return;
    this.withTx((tx) => {
      tx.exec('DELETE FROM recipe_lines');
      tx.exec('DELETE FROM recipes');
      tx.exec('DELETE FROM inventory_item_units');
      tx.exec('DELETE FROM inventory_items');

      if (Array.isArray(bundle.inventory_items)) {
        const st = tx.prepare(
          'INSERT INTO inventory_items (id, name, category, item_class, base_unit_code, cloud_stock_th, reorder_level_th, avg_unit_cost_mp, track_expiry, version) VALUES (?,?,?,?,?,?,?,?,?,?)',
        );
        for (const m of bundle.inventory_items) {
          if (!m?.id) continue;
          st.run(
            m.id, m.name || '', m.category || 'General', m.item_class || 'RAW',
            m.base_unit_code || 'g', m.cloud_stock_th ?? 0, m.reorder_level_th ?? 0,
            m.avg_unit_cost_mp ?? 0, safeBoolInt(m.track_expiry, 0), m.version ?? 1,
          );
        }
      }
      if (Array.isArray(bundle.inventory_item_units)) {
        const st = tx.prepare(
          'INSERT INTO inventory_item_units (inventory_item_id, unit_code, factor_to_base_th, is_purchase_default, is_recipe_default, is_count_default) VALUES (?,?,?,?,?,?)',
        );
        for (const u of bundle.inventory_item_units) {
          if (!u?.inventory_item_id || !u?.unit_code) continue;
          st.run(
            u.inventory_item_id, u.unit_code, Math.max(1, Number(u.factor_to_base_th) || 1000),
            safeBoolInt(u.is_purchase_default, 0), safeBoolInt(u.is_recipe_default, 0), safeBoolInt(u.is_count_default, 0),
          );
        }
      }
      if (Array.isArray(bundle.recipes)) {
        const st = tx.prepare(
          'INSERT INTO recipes (id, target_type, target_id, yield_qty_th, yield_unit_code, version) VALUES (?,?,?,?,?,?)',
        );
        for (const r of bundle.recipes) {
          if (!r?.id || !r?.target_type || !r?.target_id) continue;
          st.run(r.id, r.target_type, r.target_id, Math.max(1, Number(r.yield_qty_th) || 1000), r.yield_unit_code || 'pcs', r.version ?? 1);
        }
      }
      if (Array.isArray(bundle.recipe_lines)) {
        const st = tx.prepare(
          'INSERT INTO recipe_lines (recipe_id, inventory_item_id, unit_code, input_qty_th, base_qty_th, yield_loss_bps) VALUES (?,?,?,?,?,?)',
        );
        for (const l of bundle.recipe_lines) {
          if (!l?.recipe_id || !l?.inventory_item_id) continue;
          st.run(
            l.recipe_id, l.inventory_item_id, l.unit_code || 'g',
            Math.max(1, Number(l.input_qty_th) || 0), Math.max(1, Number(l.base_qty_th) || 0),
            clamp(Number(l.yield_loss_bps) || 0, 0, 9000),
          );
        }
      }
    });
  };

  p.listAllItems = function listAllItems() {
    if (!isInventoryTrackedTx(this.conn)) return [];
    const unitsMap = new Map();
    const uRows = this.conn.prepare(
      'SELECT inventory_item_id, unit_code, factor_to_base_th FROM inventory_item_units ORDER BY factor_to_base_th ASC',
    ).all();
    for (const u of uRows) {
      if (!unitsMap.has(u.inventory_item_id)) unitsMap.set(u.inventory_item_id, []);
      unitsMap.get(u.inventory_item_id).push({ unit_code: u.unit_code, factor_to_base_th: u.factor_to_base_th });
    }
    const items = this.conn.prepare(`
      SELECT ii.id, ii.name, ii.category, ii.item_class, ii.base_unit_code,
             ii.cloud_stock_th + COALESCE((SELECT SUM(l.base_delta_th) FROM local_stock_ledger l WHERE l.inventory_item_id = ii.id AND l.synced = 0), 0) AS live_stock_th,
             ii.reorder_level_th
      FROM inventory_items ii
      ORDER BY ii.category ASC, ii.name ASC
    `).all();
    return items.map((r) => ({
      id: r.id,
      name: r.name,
      category: r.category,
      item_class: r.item_class,
      base_unit_code: r.base_unit_code,
      current_stock_th: Number(r.live_stock_th) || 0,
      reorder_level_th: Number(r.reorder_level_th) || 0,
      units: unitsMap.get(r.id) || [],
    }));
  };

  p.listLowStockItems = function listLowStockItems() {
    return this.listAllItems().filter((it) => it.current_stock_th <= it.reorder_level_th);
  };

  p.logLocalWastage = function logLocalWastage(inventoryItemId, unitCode, inputQtyTh, reason, notes, actorName, nowTs) {
    if (inputQtyTh <= 0) throw new Error('Wastage quantity must be positive.');
    const { enqueueOutboxTx } = require('./index.cjs');
    return this.withTx((tx) => {
      if (!isInventoryTrackedTx(tx)) throw new Error('Inventory tracking is disabled for this outlet.');
      const meta = tx.prepare('SELECT base_unit_code, avg_unit_cost_mp FROM inventory_items WHERE id = ?').get(inventoryItemId);
      if (!meta) throw new Error('Inventory item not found locally.');
      const cleanUc = String(unitCode || '').trim().toLowerCase();
      let factor = 1000;
      if (cleanUc && cleanUc !== String(meta.base_unit_code).toLowerCase()) {
        const fRow = tx.prepare(
          'SELECT factor_to_base_th FROM inventory_item_units WHERE inventory_item_id = ? AND lower(unit_code) = ?',
        ).get(inventoryItemId, cleanUc);
        if (fRow) factor = Number(fRow.factor_to_base_th) || 1000;
      }
      const usedUc = cleanUc || meta.base_unit_code;
      const baseQty = Math.max(1, convertToBaseTh(inputQtyTh, factor));
      const cost = costMinorFromMp(baseQty, meta.avg_unit_cost_mp);
      const wid = newUuid();
      const mvId = newUuid();
      const idemp = `waste:${wid}`;
      tx.prepare(
        "INSERT INTO local_stock_ledger (id, idempotency_key, inventory_item_id, movement_type, unit_code, input_qty_th, base_delta_th, unit_cost_mp, total_cost_minor, reference_type, reference_id, notes, actor_name, synced, created_at) VALUES (?,?,?,'WASTAGE',?,?,?,?,?,'WASTAGE',?,?,?,0,?)",
      ).run(mvId, idemp, inventoryItemId, usedUc, -inputQtyTh, -baseQty, meta.avg_unit_cost_mp, cost, wid, notes || '', actorName, nowTs);
      enqueueOutboxTx(tx, 'WASTAGE_LOG', {
        id: wid,
        inventory_item_id: inventoryItemId,
        unit_code: usedUc,
        input_qty_th: inputQtyTh,
        base_qty_th: baseQty,
        reason: String(reason || '').trim().toUpperCase(),
        cost_minor: cost,
        notes: notes || '',
        actor_name: actorName,
        created_at: nowTs,
      }, nowTs);
      enqueueOutboxTx(tx, 'STOCK_LEDGER_ENTRY', {
        id: mvId,
        idempotency_key: idemp,
        inventory_item_id: inventoryItemId,
        movement_type: 'WASTAGE',
        unit_code: usedUc,
        input_qty_th: -inputQtyTh,
        base_delta_th: -baseQty,
        unit_cost_mp: meta.avg_unit_cost_mp,
        total_cost_minor: cost,
        reference_type: 'WASTAGE',
        reference_id: wid,
        notes: notes || '',
        actor_name: actorName,
        created_at: nowTs,
      }, nowTs);
      return { id: wid, cost_minor: cost };
    });
  };
};

module.exports.onInvoiceSettledInventoryHook = onInvoiceSettledInventoryHook;
module.exports.onCreditNoteInventoryHook = onCreditNoteInventoryHook;
module.exports.loadOutletSettingsJsonTx = loadOutletSettingsJsonTx;
module.exports.isInventoryTrackedTx = isInventoryTrackedTx;
