'use strict';

const { newUuid, businessDateWithCutoff, clamp, parseJsonSafe } = require('../../utils.cjs');
const { formatKotEscpos } = require('../../escpos.cjs');
const availability = require('./availability.cjs');
const {
  nextSeq,
  recordPosAuditTx,
  modifierDeltaSum,
  loadKotSnapshotTx,
  loadOrderDetailTx,
  snapshotOrderToOutbox,
} = require('./helpers.cjs');

function normalizeStationCode(raw) {
  const trimmed = String(raw || '').trim();
  return trimmed ? trimmed.toUpperCase() : 'KITCHEN';
}

function listTableSessionsTx(conn) {
  return conn.prepare(
    'SELECT table_id, customer_id, guest_name, guest_phone, party_size, waiter_name, notes, active_order_id, seated_at, updated_at FROM table_sessions ORDER BY seated_at ASC',
  ).all();
}

function loadMovableItemTx(tx, itemId, orderId) {
  const row = tx.prepare(
    'SELECT menu_item_id, menu_item_variation_id, variation_name, item_name, kot_print_name, hsn_sac_code, category_name, dietary_type, kitchen_station, unit_price_minor, packing_charge_minor, packing_charge_mode, quantity_thousandths, tax_rate_bps, is_tax_inclusive, is_discountable, selected_modifiers, note, is_complimentary, kitchen_status, kot_id FROM order_items WHERE id = ? AND order_id = ?',
  ).get(itemId, orderId);
  if (!row) throw new Error('Order item not found on source order.');
  return row;
}

function moveOrSplitItemTx(tx, itemId, row, targetOrderId, moveQtyTh, nowTs) {
  if (moveQtyTh === row.quantity_thousandths) {
    tx.prepare('UPDATE order_items SET order_id = ?, updated_at = ? WHERE id = ?').run(targetOrderId, nowTs, itemId);
  } else {
    tx.prepare('UPDATE order_items SET quantity_thousandths = quantity_thousandths - ?, updated_at = ? WHERE id = ?').run(moveQtyTh, nowTs, itemId);
    tx.prepare(`
      INSERT INTO order_items (
        id, order_id, menu_item_id, menu_item_variation_id, variation_name, item_name,
        kot_print_name, hsn_sac_code, category_name, dietary_type, kitchen_station,
        unit_price_minor, packing_charge_minor, packing_charge_mode, quantity_thousandths,
        tax_rate_bps, is_tax_inclusive, is_discountable, selected_modifiers, note,
        is_complimentary, kitchen_status, kot_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      newUuid(), targetOrderId, row.menu_item_id, row.menu_item_variation_id,
      row.variation_name, row.item_name, row.kot_print_name, row.hsn_sac_code,
      row.category_name, row.dietary_type, row.kitchen_station, row.unit_price_minor,
      row.packing_charge_minor, row.packing_charge_mode, moveQtyTh, row.tax_rate_bps,
      row.is_tax_inclusive, row.is_discountable, row.selected_modifiers, row.note,
      row.is_complimentary, row.kitchen_status, row.kot_id, nowTs, nowTs,
    );
  }
}

function nextKotNumberTx(tx, settings, cutoffHour, nowTs) {
  const rawPrefix = settings && typeof settings.kot_prefix === 'string' && settings.kot_prefix.trim() ? settings.kot_prefix.trim() : 'K';
  const prefix = rawPrefix.toUpperCase();
  const dailyReset = settings?.kot_daily_reset !== false;
  const key = dailyReset ? `kot:${businessDateWithCutoff(nowTs, cutoffHour)}` : 'kot';
  const seq = nextSeq(tx, key);
  return `${prefix}-${String(seq).padStart(3, '0')}`;
}

function computeOrderTokenTx(tx, settings, channelCode, bizDate) {
  const tokCfg = settings?.operational_config?.token;
  const mode = tokCfg?.numberingMode || 'ORDER_SEQ';
  if (mode === 'ORDER_SEQ') return [null, null];
  if (mode === 'HYBRID' && channelCode === 'DINE_IN') return [null, null];
  const rawPrefix = tokCfg && typeof tokCfg.prefix === 'string' && tokCfg.prefix.trim() ? tokCfg.prefix.trim() : 'T';
  const dailyReset = tokCfg?.dailyReset !== false;
  const perChannel = Boolean(tokCfg?.perChannel);
  const startNum = Math.max(1, Number(tokCfg?.startNumber) || 1);

  const key = dailyReset
    ? (perChannel ? `tok:${bizDate}:${channelCode}` : `tok:${bizDate}`)
    : (perChannel ? `tok:all:${channelCode}` : 'tok:all');
  const seq = nextSeq(tx, key) + (startNum - 1);
  let prefix;
  if (perChannel) {
    if (channelCode === 'TAKEAWAY') prefix = 'T';
    else if (channelCode === 'COUNTER') prefix = 'C';
    else if (channelCode === 'DELIVERY') prefix = 'DL';
    else if (channelCode === 'DINE_IN') prefix = 'D';
    else prefix = channelCode.slice(0, 2);
  } else {
    prefix = rawPrefix.toUpperCase();
  }
  return [`${prefix}-${String(seq).padStart(2, '0')}`, bizDate];
}

function enqueueStationKotPrintsTx(tx, kotId, kotNumber, kotType, stationCode, orderDetail, actorName, stItemsRaw, nowTs) {
  const opsMod = require('../ops.cjs');
  const settings = opsMod.loadOutletSettingsJsonTx(tx);
  if (settings?.auto_print_kot === false) return;
  const guestName = settings?.kot_show_guest_name ? orderDetail.guest_name : null;
  const stItems = stItemsRaw.map((row) => ({
    item_name: row.name,
    variation_name: row.variation_name,
    qty_delta_th: row.quantity_thousandths,
    note: row.note,
    modifiers: parseJsonSafe(row.selected_modifiers, []),
  }));
  const settingsKotCopies = clamp(Number(settings?.kot_copies) || 1, 1, 2);
  for (const pr of opsMod.resolvePrintersForStationTx(tx, 'KOT', stationCode)) {
    const { text, bytes } = formatKotEscpos({
      kotNumber,
      kotType,
      stationCode,
      orderNumber: orderDetail.order_number || '',
      channelCode: orderDetail.order_channel_code || 'DINE_IN',
      tableCode: orderDetail.table_code || null,
      guestName,
      actorName,
      items: stItems,
      createdAt: nowTs,
      paperWidthMm: pr.paper_width_mm,
    });
    const b64 = bytes.toString('base64');
    const copies = Math.max(pr.copies, settingsKotCopies);
    for (let i = 0; i < copies; i += 1) {
      opsMod.enqueuePrintJobRawTx(tx, 'KOT', pr.id, kotId, text, b64, nowTs);
    }
  }
}

function enqueueVoidKotPrintTx(tx, kotId, kotNumber, orderDetail, stationCode, itemName, variationName, modifiers, cancelQtyTh, reason, actorName, nowTs) {
  const opsMod = require('../ops.cjs');
  const settings = opsMod.loadOutletSettingsJsonTx(tx);
  if (settings?.auto_print_kot === false) return;
  const guestName = settings?.kot_show_guest_name ? orderDetail.guest_name : null;
  const stItems = [{ item_name: itemName, variation_name: variationName, qty_delta_th: cancelQtyTh, reason, modifiers }];
  for (const pr of opsMod.resolvePrintersForStationTx(tx, 'VOID_KOT', stationCode)) {
    const { text, bytes } = formatKotEscpos({
      kotNumber,
      kotType: 'VOID',
      stationCode,
      orderNumber: orderDetail.order_number || '',
      channelCode: orderDetail.order_channel_code || 'DINE_IN',
      tableCode: orderDetail.table_code || null,
      guestName,
      actorName,
      items: stItems,
      createdAt: nowTs,
      paperWidthMm: pr.paper_width_mm,
    });
    const b64 = bytes.toString('base64');
    for (let i = 0; i < pr.copies; i += 1) {
      opsMod.enqueuePrintJobRawTx(tx, 'VOID_KOT', pr.id, kotId, text, b64, nowTs);
    }
  }
}

function attachOrderMethods(LocalDb) {
  const p = LocalDb.prototype;

  p.listTableSessions = function listTableSessions() {
    return listTableSessionsTx(this.conn);
  };

  p.seatTable = function seatTable(input) {
    return this.withTx((tx) => {
      const exists = tx.prepare('SELECT id FROM dining_tables WHERE id = ? AND is_active = 1').get(input.table_id);
      if (!exists) throw new Error('Table not found');
      const activeRow = tx.prepare(
        "SELECT id FROM orders WHERE table_id = ? AND status IN ('OPEN', 'BILLED', 'HOLD') ORDER BY updated_at DESC LIMIT 1",
      ).get(input.table_id);
      const activeOrderId = activeRow ? activeRow.id : null;
      const partySize = clamp(Number(input.party_size) || 2, 1, 50);
      const guestName = String(input.guest_name || '').trim();
      const guestPhone = String(input.guest_phone || '').trim();
      const waiterName = String(input.waiter_name || '').trim();
      const notes = String(input.notes || '').trim();

      tx.prepare(`
        INSERT INTO table_sessions (table_id, customer_id, guest_name, guest_phone, party_size, waiter_name, notes, active_order_id, seated_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(table_id) DO UPDATE SET
          customer_id = excluded.customer_id,
          guest_name = excluded.guest_name,
          guest_phone = excluded.guest_phone,
          party_size = excluded.party_size,
          waiter_name = excluded.waiter_name,
          notes = excluded.notes,
          active_order_id = COALESCE(excluded.active_order_id, table_sessions.active_order_id),
          updated_at = excluded.updated_at
      `).run(input.table_id, input.customer_id ?? null, guestName, guestPhone, partySize, waiterName, notes, activeOrderId, input.now_ts, input.now_ts);

      if (activeOrderId) {
        tx.prepare(
          'UPDATE orders SET customer_id = ?, guest_name = ?, guest_phone = ?, notes = ?, updated_at = ? WHERE id = ?',
        ).run(input.customer_id ?? null, guestName, guestPhone, notes, input.now_ts, activeOrderId);
        snapshotOrderToOutbox(tx, activeOrderId, input.now_ts);
      }

      return tx.prepare(
        'SELECT table_id, customer_id, guest_name, guest_phone, party_size, waiter_name, notes, active_order_id, seated_at, updated_at FROM table_sessions WHERE table_id = ?',
      ).get(input.table_id);
    });
  };

  p.releaseTable = function releaseTable(tableId) {
    this.withTx((tx) => {
      const active = tx.prepare(
        "SELECT id FROM orders WHERE table_id = ? AND status IN ('OPEN', 'BILLED', 'HOLD') LIMIT 1",
      ).get(tableId);
      if (active) throw new Error('Cannot release a table with an active order. Cancel or settle the order first.');
      tx.prepare('DELETE FROM table_sessions WHERE table_id = ?').run(tableId);
    });
  };

  p.moveTableSession = function moveTableSession(fromTableId, toTableId, nowTs) {
    if (fromTableId === toTableId) return;
    this.withTx((tx) => {
      const targetExists = tx.prepare('SELECT id FROM dining_tables WHERE id = ? AND is_active = 1').get(toTableId);
      if (!targetExists) throw new Error('Target table not found');
      const targetOrder = tx.prepare(
        "SELECT id FROM orders WHERE table_id = ? AND status IN ('OPEN', 'BILLED', 'HOLD') LIMIT 1",
      ).get(toTableId);
      const targetSession = tx.prepare('SELECT table_id FROM table_sessions WHERE table_id = ?').get(toTableId);
      if (targetOrder || targetSession) throw new Error('Target table is already occupied');
      const srcRow = tx.prepare('SELECT active_order_id FROM table_sessions WHERE table_id = ?').get(fromTableId);
      if (srcRow && srcRow.active_order_id) throw new Error('Table has an active order. Move the order instead.');
      const res = tx.prepare('UPDATE table_sessions SET table_id = ?, updated_at = ? WHERE table_id = ?').run(toTableId, nowTs, fromTableId);
      if (Number(res.changes) === 0) throw new Error('No seated session on source table');
    });
  };

  p.createOrGetOrder = function createOrGetOrder(input) {
    const opsMod = require('../ops.cjs');
    return this.withTx((tx) => {
      if (input.table_id && !input.hold) {
        const existing = tx.prepare(
          "SELECT id FROM orders WHERE table_id = ? AND status IN ('OPEN', 'BILLED', 'HOLD') ORDER BY updated_at DESC LIMIT 1",
        ).get(input.table_id);
        if (existing) return loadOrderDetailTx(tx, existing.id);
      }

      const tableRow = input.table_id
        ? tx.prepare('SELECT table_code FROM dining_tables WHERE id = ?').get(input.table_id)
        : null;
      const tableCode = tableRow ? tableRow.table_code : null;

      let effCustId = input.customer_id ?? null;
      let effGuestName = String(input.guest_name || '').trim();
      let effGuestPhone = String(input.guest_phone || '').trim();
      let effNotes = '';
      if (input.table_id) {
        const sRow = tx.prepare('SELECT customer_id, guest_name, guest_phone, notes FROM table_sessions WHERE table_id = ?').get(input.table_id);
        if (sRow) {
          if (!effCustId) effCustId = sRow.customer_id;
          if (!effGuestName) effGuestName = sRow.guest_name || '';
          if (!effGuestPhone) effGuestPhone = sRow.guest_phone || '';
          effNotes = sRow.notes || '';
        }
      }

      const cutoffRow = tx.prepare('SELECT day_cutoff_hour FROM outlet_snapshot LIMIT 1').get();
      const cutoffHour = cutoffRow ? Number(cutoffRow.day_cutoff_hour) || 4 : 4;
      const settings = opsMod.loadOutletSettingsJsonTx(tx);
      const bizDate = businessDateWithCutoff(input.now_ts, cutoffHour);
      const chUpper = String(input.order_channel_code || 'DINE_IN').toUpperCase();
      const [tokenNumber, tokenDate] = computeOrderTokenTx(tx, settings, chUpper, bizDate);

      const seq = nextSeq(tx, 'order');
      const orderId = newUuid();
      const orderNumber = `ORD-${String(seq).padStart(4, '0')}`;
      const status = input.hold ? 'HOLD' : 'OPEN';
      tx.prepare(
        'INSERT INTO orders (id, order_number, token_number, token_date, order_channel_code, table_id, table_code, customer_id, guest_name, guest_phone, delivery_address, notes, status, created_by_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        orderId, orderNumber, tokenNumber, tokenDate, chUpper, input.table_id ?? null,
        tableCode, effCustId, effGuestName, effGuestPhone,
        String(input.delivery_address || '').trim(), effNotes, status, input.actor_name, input.now_ts, input.now_ts,
      );
      if (input.table_id) {
        tx.prepare(`
          INSERT INTO table_sessions (table_id, customer_id, guest_name, guest_phone, party_size, waiter_name, notes, active_order_id, seated_at, updated_at)
          VALUES (?, ?, ?, ?, 2, ?, ?, ?, ?, ?)
          ON CONFLICT(table_id) DO UPDATE SET
            active_order_id = excluded.active_order_id,
            customer_id = COALESCE(excluded.customer_id, table_sessions.customer_id),
            guest_name = CASE WHEN excluded.guest_name != '' THEN excluded.guest_name ELSE table_sessions.guest_name END,
            guest_phone = CASE WHEN excluded.guest_phone != '' THEN excluded.guest_phone ELSE table_sessions.guest_phone END,
            updated_at = excluded.updated_at
        `).run(input.table_id, effCustId, effGuestName, effGuestPhone, input.actor_name, effNotes, orderId, input.now_ts, input.now_ts);
      }
      snapshotOrderToOutbox(tx, orderId, input.now_ts);
      return loadOrderDetailTx(tx, orderId);
    });
  };

  p.getOrderDetail = function getOrderDetail(orderId) {
    return loadOrderDetailTx(this.conn, orderId);
  };

  p.addOrderItem = function addOrderItem(input) {
    return this.withTx((tx) => {
      const ord = tx.prepare('SELECT order_channel_code, table_id, status FROM orders WHERE id = ?').get(input.order_id);
      if (!ord) throw new Error('Order not found');
      if (['BILLED', 'CLOSED', 'CANCELLED'].includes(ord.status)) {
        throw new Error('Cancel the active bill or reopen the order before adding items.');
      }

      const secRow = ord.table_id
        ? tx.prepare('SELECT section_id FROM dining_tables WHERE id = ?').get(ord.table_id)
        : null;
      const sectionId = secRow ? secRow.section_id : null;

      const item = tx.prepare(`
        SELECT mi.name, mi.kot_print_name, mi.hsn_sac_code, mi.category_name, mi.dietary_type,
               mi.kitchen_station, mi.allow_decimals, mi.base_price_minor,
               mi.packing_charge_minor, mi.packing_charge_mode, mi.gst_rate_bps,
               mi.is_tax_inclusive, mi.schedule_id, mc.schedule_id AS category_schedule_id,
               mi.has_variations, mi.is_discountable, mi.is_open_price,
               mi.is_available, mi.auto_turn_on_at, mi.is_active, mc.is_active AS category_active
        FROM menu_items mi
        JOIN menu_categories mc ON mc.id = mi.category_id
        WHERE mi.id = ?
      `).get(input.item_id);
      if (!item) throw new Error('Menu item not found');
      if (item.is_active === 0 || item.category_active === 0) {
        throw new Error(`${item.name} is no longer active on the menu.`);
      }
      if (!availability.isScheduleIdActive(tx, item.category_schedule_id, input.now_ts)) {
        throw new Error(`${item.name}'s category is currently outside its scheduled hours.`);
      }
      if (!availability.isScheduleIdActive(tx, item.schedule_id, input.now_ts)) {
        throw new Error(`${item.name} is currently outside its scheduled hours.`);
      }
      if (item.is_available === 0 && !availability.isAutoRestoreExpired(item.auto_turn_on_at, input.now_ts)) {
        throw new Error(`${item.name} is currently unavailable.`);
      }
      if (input.quantity_thousandths <= 0) throw new Error('Quantity must be greater than zero.');
      if (item.allow_decimals === 0 && input.quantity_thousandths % 1000 !== 0) {
        throw new Error(`${item.name} does not allow fractional quantities.`);
      }

      let variationId = null;
      let variationName = null;
      let defaultPrice = item.base_price_minor;
      let packingCharge = item.packing_charge_minor;
      let effGstRateBps = item.gst_rate_bps;
      let effStation = item.kitchen_station;

      if (item.has_variations !== 0) {
        let chosenVid = input.variation_id || null;
        if (!chosenVid) {
          const defVar = tx.prepare(
            'SELECT id FROM menu_item_variations WHERE menu_item_id = ? AND is_active = 1 AND is_available = 1 ORDER BY is_default DESC, display_order ASC LIMIT 1',
          ).get(input.item_id);
          chosenVid = defVar ? defVar.id : null;
        }
        if (!chosenVid) throw new Error(`No available variation for ${item.name}`);
        const vrow = tx.prepare(
          'SELECT name, price_minor, packing_charge_minor, gst_rate_bps, kitchen_station, schedule_id, is_available, auto_turn_on_at FROM menu_item_variations WHERE id = ? AND menu_item_id = ? AND is_active = 1',
        ).get(chosenVid, input.item_id);
        if (!vrow) throw new Error(`Selected variation not found for ${item.name}`);
        if (!availability.isScheduleIdActive(tx, vrow.schedule_id, input.now_ts)) {
          throw new Error(`${item.name} (${vrow.name}) is currently outside its scheduled hours.`);
        }
        if (vrow.is_available === 0 && !availability.isAutoRestoreExpired(vrow.auto_turn_on_at, input.now_ts)) {
          throw new Error(`${item.name} (${vrow.name}) is currently unavailable.`);
        }
        variationId = chosenVid;
        variationName = vrow.name;
        defaultPrice = vrow.price_minor;
        if (vrow.packing_charge_minor !== null) packingCharge = vrow.packing_charge_minor;
        if (vrow.gst_rate_bps !== null) effGstRateBps = vrow.gst_rate_bps;
        if (vrow.kitchen_station && String(vrow.kitchen_station).trim()) effStation = vrow.kitchen_station;
      }

      const resolvedOverride = availability.resolveItemOverride(tx, input.item_id, variationId, sectionId, ord.order_channel_code);
      if (!resolvedOverride.is_visible) {
        throw new Error(`${item.name} is currently unavailable for this menu.`);
      }

      const groupRows = tx.prepare(`
        SELECT ag.id, ag.name, ag.is_required, ag.min_choices, ag.max_choices,
               ag.allow_repeat, ag.max_qty_per_option,
               l.menu_item_variation_id, l.min_choices_override, l.max_choices_override,
               l.allow_repeat_override, l.display_order
        FROM menu_item_addon_groups l
        JOIN addon_groups ag ON ag.id = l.addon_group_id
        WHERE l.menu_item_id = ?
          AND ag.is_active = 1
          AND (l.menu_item_variation_id IS NULL OR l.menu_item_variation_id = ?)
        ORDER BY (CASE WHEN l.menu_item_variation_id IS NOT NULL THEN 0 ELSE 1 END) ASC,
                 l.display_order ASC, ag.display_order ASC, ag.name ASC
      `).all(input.item_id, variationId);

      const effectiveGroups = [];
      const seenGroupIds = new Set();
      const effectiveGroupMap = new Map();
      for (const r of groupRows) {
        if (seenGroupIds.has(r.id)) continue;
        seenGroupIds.add(r.id);
        const effMin = r.min_choices_override !== null
          ? Number(r.min_choices_override)
          : Math.max(Number(r.min_choices) || 0, r.is_required !== 0 ? 1 : 0);
        const effMax = r.max_choices_override !== null ? Number(r.max_choices_override) : r.max_choices;
        const effRepeat = r.allow_repeat_override !== null ? r.allow_repeat_override !== 0 : r.allow_repeat !== 0;
        const effMaxPerOpt = clamp(Number(r.max_qty_per_option) || 10, 1, 50);
        const g = { id: r.id, name: r.name, min_choices: effMin, max_choices: effMax, allow_repeat: effRepeat, max_qty_per_option: effMaxPerOpt };
        effectiveGroups.push(g);
        effectiveGroupMap.set(r.id, g);
      }

      const normalizedMods = [];
      const addonCountsByGroup = new Map();
      const seenOptionIds = new Set();
      if (Array.isArray(input.modifiers)) {
        for (const m of input.modifiers) {
          const rawQty = m?.qty === undefined || m?.qty === null ? 1 : Number(m.qty);
          if (!Number.isFinite(rawQty) || rawQty <= 0) throw new Error('Add-on quantity must be at least 1.');
          const optId = m?.addon_option_id;
          if (!optId) continue;
          if (seenOptionIds.has(optId)) throw new Error('Duplicate add-on option submitted.');
          seenOptionIds.add(optId);
          const arow = tx.prepare(
            'SELECT addon_group_id, name, price_minor, is_available, auto_turn_on_at FROM addon_options WHERE id = ? AND is_active = 1',
          ).get(optId);
          if (!arow) throw new Error('Selected add-on no longer exists');
          const grp = effectiveGroupMap.get(arow.addon_group_id);
          if (!grp) throw new Error(`Add-on '${arow.name}' is not allowed for this dish or size.`);
          if (arow.is_available === 0 && !availability.isAutoRestoreExpired(arow.auto_turn_on_at, input.now_ts)) {
            throw new Error(`Add-on '${arow.name}' is currently unavailable.`);
          }
          const effQty = grp.allow_repeat ? Math.min(Math.trunc(rawQty), grp.max_qty_per_option) : 1;
          addonCountsByGroup.set(arow.addon_group_id, (addonCountsByGroup.get(arow.addon_group_id) || 0) + effQty);
          normalizedMods.push({
            addon_option_id: optId,
            group_id: arow.addon_group_id,
            group_name: grp.name,
            name: arow.name,
            price_delta_minor: arow.price_minor,
            qty: effQty,
          });
        }
      }

      for (const g of effectiveGroups) {
        const picked = addonCountsByGroup.get(g.id) || 0;
        if (g.min_choices > 0 && picked < g.min_choices) {
          throw new Error(`Please choose at least ${g.min_choices} option(s) in ${g.name}`);
        }
        if (g.max_choices !== null && g.max_choices !== undefined && picked > g.max_choices) {
          throw new Error(`Select at most ${g.max_choices} option(s) in ${g.name}`);
        }
      }

      let basePrice;
      if (item.is_open_price !== 0) {
        if (input.open_price_minor === null || input.open_price_minor === undefined || input.open_price_minor < 0) {
          throw new Error(`Enter a valid non-negative price for ${item.name}`);
        }
        basePrice = Math.trunc(Number(input.open_price_minor));
      } else {
        basePrice = resolvedOverride.price_minor !== null ? resolvedOverride.price_minor : defaultPrice;
      }
      const unitPrice = Math.max(0, basePrice + modifierDeltaSum(normalizedMods));
      const modsStr = JSON.stringify(normalizedMods);
      const note = String(input.note || '').trim();

      let existingStaged = null;
      if (item.is_open_price === 0) {
        existingStaged = tx.prepare(
          "SELECT id FROM order_items WHERE order_id = ? AND menu_item_id = ? AND COALESCE(menu_item_variation_id, '') = COALESCE(?, '') AND kitchen_status = 'STAGED' AND selected_modifiers = ? AND note = ? LIMIT 1",
        ).get(input.order_id, input.item_id, variationId, modsStr, note);
      }

      if (existingStaged) {
        tx.prepare('UPDATE order_items SET quantity_thousandths = quantity_thousandths + ?, updated_at = ? WHERE id = ?').run(
          input.quantity_thousandths, input.now_ts, existingStaged.id,
        );
      } else {
        tx.prepare(`
          INSERT INTO order_items
            (id, order_id, menu_item_id, menu_item_variation_id, variation_name, item_name,
             kot_print_name, hsn_sac_code, category_name, dietary_type, kitchen_station,
             unit_price_minor, packing_charge_minor, packing_charge_mode, quantity_thousandths,
             tax_rate_bps, is_tax_inclusive, is_discountable, selected_modifiers, note,
             kitchen_status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'STAGED', ?, ?)
        `).run(
          newUuid(), input.order_id, input.item_id, variationId, variationName,
          item.name, item.kot_print_name, item.hsn_sac_code, item.category_name,
          item.dietary_type, effStation, unitPrice, packingCharge, item.packing_charge_mode,
          input.quantity_thousandths, effGstRateBps, item.is_tax_inclusive, item.is_discountable,
          modsStr, note, input.now_ts, input.now_ts,
        );
      }
      tx.prepare('UPDATE orders SET updated_at = ? WHERE id = ?').run(input.now_ts, input.order_id);
      return loadOrderDetailTx(tx, input.order_id);
    });
  };

  p.updateStagedItem = function updateStagedItem(orderId, orderItemId, qtyTh, note, nowTs) {
    return this.withTx((tx) => {
      const ord = tx.prepare('SELECT status FROM orders WHERE id = ?').get(orderId);
      if (!ord) throw new Error('Order not found');
      if (['BILLED', 'CLOSED', 'CANCELLED'].includes(ord.status)) {
        throw new Error('Cancel the active bill or reopen the order before modifying items.');
      }
      if (qtyTh > 0) {
        const allowRow = tx.prepare(
          'SELECT mi.allow_decimals FROM order_items oi LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id WHERE oi.id = ? AND oi.order_id = ?',
        ).get(orderItemId, orderId);
        if (allowRow && allowRow.allow_decimals === 0 && qtyTh % 1000 !== 0) {
          throw new Error('This item does not allow fractional quantities.');
        }
      }
      if (qtyTh <= 0) {
        tx.prepare("DELETE FROM order_items WHERE id = ? AND order_id = ? AND kitchen_status = 'STAGED'").run(orderItemId, orderId);
      } else if (note !== null && note !== undefined) {
        tx.prepare(
          "UPDATE order_items SET quantity_thousandths = ?, note = ?, updated_at = ? WHERE id = ? AND order_id = ? AND kitchen_status = 'STAGED'",
        ).run(qtyTh, String(note).trim(), nowTs, orderItemId, orderId);
      } else {
        tx.prepare(
          "UPDATE order_items SET quantity_thousandths = ?, updated_at = ? WHERE id = ? AND order_id = ? AND kitchen_status = 'STAGED'",
        ).run(qtyTh, nowTs, orderItemId, orderId);
      }
      tx.prepare('UPDATE orders SET updated_at = ? WHERE id = ?').run(nowTs, orderId);
      return loadOrderDetailTx(tx, orderId);
    });
  };

  p.fireKot = function fireKot(orderId, actorName, nowTs) {
    const { enqueueOutboxTx } = require('../index.cjs');
    const opsMod = require('../ops.cjs');
    return this.withTx((tx) => {
      const staged = tx.prepare(
        "SELECT oi.id, COALESCE(NULLIF(TRIM(oi.kot_print_name), ''), NULLIF(TRIM(mi.kot_print_name), ''), oi.item_name) AS name, oi.variation_name, oi.kitchen_station, oi.quantity_thousandths, oi.note, oi.selected_modifiers FROM order_items oi LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id WHERE oi.order_id = ? AND oi.kitchen_status = 'STAGED' AND COALESCE(oi.fire_status, 'IMMEDIATE') != 'HELD' ORDER BY oi.created_at ASC",
      ).all(orderId);
      if (staged.length === 0) throw new Error('No new items to send to kitchen');

      const prevKots = Number(
        tx.prepare("SELECT COUNT(*) AS c FROM kitchen_order_tickets WHERE order_id = ? AND kot_type != 'VOID'").get(orderId)?.c,
      ) || 0;
      const kotType = prevKots === 0 ? 'NEW' : 'ADDON';

      const byStation = new Map();
      for (const row of staged) {
        const stKey = normalizeStationCode(row.kitchen_station);
        if (!byStation.has(stKey)) byStation.set(stKey, []);
        byStation.get(stKey).push(row);
      }

      const settings = opsMod.loadOutletSettingsJsonTx(tx);
      const cutoffRow = tx.prepare('SELECT day_cutoff_hour FROM outlet_snapshot LIMIT 1').get();
      const cutoffHour = cutoffRow ? Number(cutoffRow.day_cutoff_hour) || 4 : 4;
      const createdKots = [];

      const sortedStations = Array.from(byStation.keys()).sort();
      for (const stationCode of sortedStations) {
        const stItems = byStation.get(stationCode);
        const kotId = newUuid();
        const kotNumber = nextKotNumberTx(tx, settings, cutoffHour, nowTs);
        const itemsJson = stItems.map((it) => ({
          order_item_id: it.id,
          item_name: it.name,
          variation_name: it.variation_name,
          kitchen_station: stationCode,
          qty_delta_th: it.quantity_thousandths,
          note: it.note,
          selected_modifiers: parseJsonSafe(it.selected_modifiers, []),
        }));
        tx.prepare(
          "INSERT INTO kitchen_order_tickets (id, order_id, kot_number, station_code, kot_type, kitchen_status, items, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)",
        ).run(kotId, orderId, kotNumber, stationCode, kotType, JSON.stringify(itemsJson), actorName, nowTs);
        for (const it of stItems) {
          tx.prepare("UPDATE order_items SET kitchen_status = 'PENDING', kot_id = ?, updated_at = ? WHERE id = ? AND kitchen_status = 'STAGED'").run(
            kotId, nowTs, it.id,
          );
        }
        enqueueOutboxTx(tx, 'KOT_RECORD', loadKotSnapshotTx(tx, kotId), nowTs);
        createdKots.push({ kotId, kotNumber, stationCode, stItems });
      }

      tx.prepare("UPDATE orders SET status = CASE WHEN status = 'HOLD' THEN 'OPEN' ELSE status END, updated_at = ? WHERE id = ?").run(nowTs, orderId);
      snapshotOrderToOutbox(tx, orderId, nowTs);
      const out = loadOrderDetailTx(tx, orderId);
      for (const k of createdKots) {
        enqueueStationKotPrintsTx(tx, k.kotId, k.kotNumber, kotType, k.stationCode, out, actorName, k.stItems, nowTs);
      }
      return out;
    });
  };

  p.voidFiredItem = function voidFiredItem(input) {
    const { enqueueOutboxTx } = require('../index.cjs');
    const opsMod = require('../ops.cjs');
    return this.withTx((tx) => {
      const settings = opsMod.loadOutletSettingsJsonTx(tx);
      const requireReason = settings?.require_void_reason !== false;
      if (requireReason && !String(input.reason || '').trim()) {
        throw new Error('A void reason is required by outlet settings.');
      }
      const ord = tx.prepare('SELECT status FROM orders WHERE id = ?').get(input.order_id);
      if (!ord) throw new Error('Order not found');
      if (!['OPEN', 'HOLD'].includes(ord.status)) throw new Error('Cancel the active bill before voiding items.');

      const row = tx.prepare(
        "SELECT COALESCE(NULLIF(TRIM(kot_print_name), ''), item_name) AS name, variation_name, kitchen_station, quantity_thousandths, selected_modifiers, kitchen_status FROM order_items WHERE id = ? AND order_id = ?",
      ).get(input.order_item_id, input.order_id);
      if (!row) throw new Error('Order item not found');
      if (row.kitchen_status === 'STAGED') {
        throw new Error('Staged items have not been sent to the kitchen — remove them directly instead of issuing a VOID KOT.');
      }
      if (row.kitchen_status === 'VOID') throw new Error('This item is already voided.');
      const stationCode = normalizeStationCode(row.kitchen_station);
      if (input.cancel_qty_th <= 0 || input.cancel_qty_th > Math.max(0, row.quantity_thousandths)) {
        throw new Error('Cancel quantity exceeds active quantity');
      }

      const remaining = row.quantity_thousandths - input.cancel_qty_th;
      if (remaining === 0) {
        tx.prepare(
          "UPDATE order_items SET quantity_thousandths = 0, kitchen_status = 'VOID', void_reason = ?, approved_by_name = ?, updated_at = ? WHERE id = ? AND order_id = ?",
        ).run(input.reason, input.approved_by_name ?? null, input.now_ts, input.order_item_id, input.order_id);
      } else {
        tx.prepare(
          'UPDATE order_items SET quantity_thousandths = ?, void_reason = ?, approved_by_name = ?, updated_at = ? WHERE id = ? AND order_id = ?',
        ).run(remaining, input.reason, input.approved_by_name ?? null, input.now_ts, input.order_item_id, input.order_id);
      }

      const cutoffRow = tx.prepare('SELECT day_cutoff_hour FROM outlet_snapshot LIMIT 1').get();
      const cutoffHour = cutoffRow ? Number(cutoffRow.day_cutoff_hour) || 4 : 4;
      const kotId = newUuid();
      const kotNumber = nextKotNumberTx(tx, settings, cutoffHour, input.now_ts);
      const modsVal = parseJsonSafe(row.selected_modifiers, []);
      const displayName = row.variation_name ? `${row.name} (${row.variation_name})` : row.name;
      const voidItems = [{
        order_item_id: input.order_item_id,
        item_name: displayName,
        variation_name: row.variation_name,
        kitchen_station: stationCode,
        qty_delta_th: input.cancel_qty_th,
        note: input.reason,
        selected_modifiers: modsVal,
      }];
      tx.prepare(
        "INSERT INTO kitchen_order_tickets (id, order_id, kot_number, station_code, kot_type, kitchen_status, items, created_by_name, created_at) VALUES (?, ?, ?, ?, 'VOID', 'VOID', ?, ?, ?)",
      ).run(kotId, input.order_id, kotNumber, stationCode, JSON.stringify(voidItems), input.actor_name, input.now_ts);
      tx.prepare('UPDATE orders SET updated_at = ? WHERE id = ?').run(input.now_ts, input.order_id);

      recordPosAuditTx(tx, {
        action: 'VOID_ITEM',
        entity_type: 'order_item',
        entity_id: input.order_item_id,
        actor_name: input.actor_name,
        approved_by_name: input.approved_by_name,
        reason: input.reason,
        metadata: { order_id: input.order_id, item_name: displayName, station_code: stationCode, cancel_qty_th: input.cancel_qty_th },
        now_ts: input.now_ts,
      });
      snapshotOrderToOutbox(tx, input.order_id, input.now_ts);
      enqueueOutboxTx(tx, 'KOT_RECORD', loadKotSnapshotTx(tx, kotId), input.now_ts);
      const out = loadOrderDetailTx(tx, input.order_id);
      enqueueVoidKotPrintTx(tx, kotId, kotNumber, out, stationCode, row.name, row.variation_name, modsVal, input.cancel_qty_th, input.reason, input.actor_name, input.now_ts);
      return out;
    });
  };

  p.toggleItemComp = function toggleItemComp(input) {
    return this.withTx((tx) => {
      const ord = tx.prepare('SELECT status FROM orders WHERE id = ?').get(input.order_id);
      if (!ord) throw new Error('Order not found');
      if (!['OPEN', 'HOLD'].includes(ord.status)) throw new Error('Cancel the active bill before changing complimentary items.');
      tx.prepare('UPDATE order_items SET is_complimentary = ?, updated_at = ? WHERE id = ? AND order_id = ?').run(
        input.is_complimentary ? 1 : 0, input.now_ts, input.order_item_id, input.order_id,
      );
      tx.prepare('UPDATE orders SET updated_at = ? WHERE id = ?').run(input.now_ts, input.order_id);
      recordPosAuditTx(tx, {
        action: 'COMP_ITEM',
        entity_type: 'order_item',
        entity_id: input.order_item_id,
        actor_name: input.actor_name,
        approved_by_name: input.approved_by_name,
        reason: input.reason || '',
        metadata: { order_id: input.order_id, is_complimentary: Boolean(input.is_complimentary) },
        now_ts: input.now_ts,
      });
      snapshotOrderToOutbox(tx, input.order_id, input.now_ts);
      return loadOrderDetailTx(tx, input.order_id);
    });
  };

  p.applyOrderDiscount = function applyOrderDiscount(orderId, discountMinor, actor, approver, nowTs) {
    return this.withTx((tx) => {
      const ord = tx.prepare('SELECT status FROM orders WHERE id = ?').get(orderId);
      if (!ord) throw new Error('Order not found');
      if (!['OPEN', 'HOLD'].includes(ord.status)) throw new Error('Cancel the active bill before changing the discount.');
      const clean = Math.max(0, Math.trunc(Number(discountMinor) || 0));
      tx.prepare('UPDATE orders SET discount_minor = ?, updated_at = ? WHERE id = ?').run(clean, nowTs, orderId);
      recordPosAuditTx(tx, {
        action: 'ORDER_DISCOUNT',
        entity_type: 'order',
        entity_id: orderId,
        actor_name: actor,
        approved_by_name: approver,
        reason: 'Applied order discount',
        metadata: { discount_minor: clean },
        now_ts: nowTs,
      });
      snapshotOrderToOutbox(tx, orderId, nowTs);
      return loadOrderDetailTx(tx, orderId);
    });
  };

  p.updateOrderGuest = function updateOrderGuest(input) {
    return this.withTx((tx) => {
      tx.prepare(
        'UPDATE orders SET customer_id = ?, guest_name = ?, guest_phone = ?, delivery_address = ?, notes = ?, updated_at = ? WHERE id = ?',
      ).run(
        input.customer_id ?? null, String(input.guest_name || '').trim(), String(input.guest_phone || '').trim(),
        String(input.delivery_address || '').trim(), String(input.notes || '').trim(), input.now_ts, input.order_id,
      );
      const ord = tx.prepare('SELECT table_id FROM orders WHERE id = ?').get(input.order_id);
      if (ord && ord.table_id) {
        tx.prepare(
          'UPDATE table_sessions SET customer_id = ?, guest_name = ?, guest_phone = ?, notes = ?, updated_at = ? WHERE table_id = ?',
        ).run(
          input.customer_id ?? null, String(input.guest_name || '').trim(), String(input.guest_phone || '').trim(),
          String(input.notes || '').trim(), input.now_ts, ord.table_id,
        );
      }
      snapshotOrderToOutbox(tx, input.order_id, input.now_ts);
      return loadOrderDetailTx(tx, input.order_id);
    });
  };

  p.setOrderHold = function setOrderHold(orderId, hold, nowTs) {
    return this.withTx((tx) => {
      tx.prepare("UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND status IN ('OPEN', 'HOLD')").run(
        hold ? 'HOLD' : 'OPEN', nowTs, orderId,
      );
      snapshotOrderToOutbox(tx, orderId, nowTs);
      return loadOrderDetailTx(tx, orderId);
    });
  };

  p.moveOrderTable = function moveOrderTable(orderId, targetTableId, actor, nowTs) {
    return this.withTx((tx) => {
      const ord = tx.prepare('SELECT table_id, table_code, order_channel_code, status FROM orders WHERE id = ?').get(orderId);
      if (!ord) throw new Error('Order not found');
      if (!['OPEN', 'HOLD'].includes(ord.status)) throw new Error('Cancel the active bill before moving this order to another table.');

      const occupied = tx.prepare(
        "SELECT id FROM orders WHERE table_id = ? AND id != ? AND status IN ('OPEN', 'BILLED', 'HOLD') LIMIT 1",
      ).get(targetTableId, orderId);
      const seated = tx.prepare(
        'SELECT table_id FROM table_sessions WHERE table_id = ? AND (active_order_id IS NULL OR active_order_id != ?)',
      ).get(targetTableId, orderId);
      if (occupied || seated) throw new Error('Target table is already occupied');

      const tgt = tx.prepare('SELECT table_code, section_id FROM dining_tables WHERE id = ?').get(targetTableId);
      if (!tgt) throw new Error('Target table not found');

      tx.prepare('UPDATE orders SET table_id = ?, table_code = ?, updated_at = ? WHERE id = ?').run(
        targetTableId, tgt.table_code, nowTs, orderId,
      );

      if (ord.table_id && ord.table_id !== targetTableId) {
        const sib = tx.prepare(
          "SELECT id FROM orders WHERE table_id = ? AND id != ? AND status IN ('HOLD', 'OPEN', 'BILLED') ORDER BY created_at ASC LIMIT 1",
        ).get(ord.table_id, orderId);
        if (sib) {
          tx.prepare('UPDATE table_sessions SET active_order_id = ?, updated_at = ? WHERE table_id = ?').run(sib.id, nowTs, ord.table_id);
          tx.prepare(
            "INSERT INTO table_sessions (table_id, guest_name, guest_phone, party_size, waiter_name, active_order_id, seated_at, updated_at) SELECT ?, o.guest_name, o.guest_phone, COALESCE(ts.party_size, 2), COALESCE(ts.waiter_name, ''), ?, COALESCE(ts.seated_at, ?), ? FROM orders o LEFT JOIN table_sessions ts ON ts.table_id = ? WHERE o.id = ? LIMIT 1",
          ).run(targetTableId, orderId, nowTs, nowTs, ord.table_id, orderId);
        } else {
          const moved = tx.prepare('UPDATE table_sessions SET table_id = ?, active_order_id = ?, updated_at = ? WHERE table_id = ?').run(
            targetTableId, orderId, nowTs, ord.table_id,
          );
          if (Number(moved.changes) === 0) {
            tx.prepare('DELETE FROM table_sessions WHERE active_order_id = ? AND table_id != ?').run(orderId, targetTableId);
          }
        }
      }

      // Reprice ONLY STAGED items for the new table section
      const stagedRows = tx.prepare(
        "SELECT oi.id, oi.menu_item_id, oi.menu_item_variation_id, oi.selected_modifiers, COALESCE(iv.price_minor, CASE WHEN oi.menu_item_variation_id IS NULL THEN mi.base_price_minor ELSE NULL END) AS base_eff, mi.is_open_price FROM order_items oi JOIN menu_items mi ON mi.id = oi.menu_item_id LEFT JOIN menu_item_variations iv ON iv.id = oi.menu_item_variation_id AND iv.is_active = 1 WHERE oi.order_id = ? AND oi.kitchen_status = 'STAGED'",
      ).all(orderId);
      for (const r of stagedRows) {
        if (r.is_open_price !== 0 || r.base_eff === null) continue;
        const mods = parseJsonSafe(r.selected_modifiers, []);
        const areaPrice = availability.resolveEffectivePrice(tx, r.menu_item_id, r.menu_item_variation_id, r.base_eff, tgt.section_id, ord.order_channel_code);
        const unitPrice = Math.max(0, areaPrice + modifierDeltaSum(mods));
        tx.prepare('UPDATE order_items SET unit_price_minor = ?, updated_at = ? WHERE id = ?').run(unitPrice, nowTs, r.id);
      }

      recordPosAuditTx(tx, {
        action: 'MOVE_TABLE',
        entity_type: 'order',
        entity_id: orderId,
        actor_name: actor,
        approved_by_name: null,
        reason: `Moved ${ord.table_code || ''} -> ${tgt.table_code}`,
        metadata: { target_table_id: targetTableId, target_table_code: tgt.table_code },
        now_ts: nowTs,
      });
      snapshotOrderToOutbox(tx, orderId, nowTs);
      return loadOrderDetailTx(tx, orderId);
    });
  };

  p.reopenOrder = function reopenOrder(orderId, reason, actor, approver, nowTs) {
    const billingMod = require('./billing.cjs');
    return this.withTx((tx) => {
      const ord = tx.prepare('SELECT status FROM orders WHERE id = ?').get(orderId);
      if (!ord) throw new Error('Order not found');
      if (ord.status === 'OPEN' || ord.status === 'HOLD') return loadOrderDetailTx(tx, orderId);
      if (ord.status !== 'BILLED') {
        throw new Error('Only billed orders with an unpaid invoice can be reopened (use Refund / Credit Note for paid orders).');
      }
      const activeInv = tx.prepare(
        "SELECT id FROM invoices WHERE order_id = ? AND status != 'CANCELLED' AND invoice_type != 'CREDIT_NOTE' LIMIT 1",
      ).get(orderId);
      if (activeInv) {
        billingMod.voidUnpaidInvoiceAndReopenTx(tx, activeInv.id, reason, actor, approver, 'REOPEN_ORDER', nowTs);
      } else {
        tx.prepare("UPDATE orders SET status = 'OPEN', updated_at = ? WHERE id = ?").run(nowTs, orderId);
        recordPosAuditTx(tx, {
          action: 'REOPEN_ORDER',
          entity_type: 'order',
          entity_id: orderId,
          actor_name: actor,
          approved_by_name: approver,
          reason,
          metadata: { was_printed: false },
          now_ts: nowTs,
        });
        snapshotOrderToOutbox(tx, orderId, nowTs);
      }
      return loadOrderDetailTx(tx, orderId);
    });
  };

  p.listKots = function listKots(stationFilter) {
    const clean = stationFilter && String(stationFilter).trim() && String(stationFilter).trim().toUpperCase() !== 'ALL'
      ? normalizeStationCode(stationFilter)
      : null;
    return this.conn.prepare(
      'SELECT k.id, k.order_id, o.order_number, o.table_code, o.order_channel_code, k.kot_number, k.station_code, k.kot_type, k.kitchen_status, k.reprint_count, k.items, k.created_by_name, k.created_at FROM kitchen_order_tickets k JOIN orders o ON o.id = k.order_id WHERE (? IS NULL OR k.station_code = ?) ORDER BY k.created_at DESC LIMIT 150',
    ).all(clean, clean).map((r) => ({ ...r, items: parseJsonSafe(r.items, []) }));
  };

  p.updateKotStatus = function updateKotStatus(kotId, status, nowTs) {
    const { enqueueOutboxTx } = require('../index.cjs');
    return this.withTx((tx) => {
      const next = String(status || '').trim().toUpperCase();
      if (!['PENDING', 'PREPARING', 'READY', 'SERVED'].includes(next)) {
        throw new Error(`Invalid KOT status '${next}'.`);
      }
      const k = tx.prepare('SELECT order_id, kitchen_status, kot_type FROM kitchen_order_tickets WHERE id = ?').get(kotId);
      if (!k) throw new Error('KOT not found.');
      if (k.kot_type === 'VOID') throw new Error('Void KOT tickets cannot change status.');
      if (k.kitchen_status === 'SERVED' && next !== 'SERVED') throw new Error('Served KOT tickets cannot move backwards.');
      if (k.kitchen_status === 'READY' && next === 'PENDING') throw new Error('Ready KOT tickets cannot move back to PENDING.');

      tx.prepare('UPDATE kitchen_order_tickets SET kitchen_status = ? WHERE id = ?').run(next, kotId);
      tx.prepare(
        "UPDATE order_items SET kitchen_status = ?, updated_at = ? WHERE kot_id = ? AND order_id = ? AND kitchen_status NOT IN ('VOID', 'SERVED')",
      ).run(next, nowTs, kotId, k.order_id);
      enqueueOutboxTx(tx, 'KOT_RECORD', loadKotSnapshotTx(tx, kotId), nowTs);
      snapshotOrderToOutbox(tx, k.order_id, nowTs);
      return { ok: true, kot_id: kotId, kitchen_status: next };
    });
  };

  p.reprintKot = function reprintKot(kotId, actorName, nowTs) {
    const { enqueueOutboxTx } = require('../index.cjs');
    const opsMod = require('../ops.cjs');
    return this.withTx((tx) => {
      const k = tx.prepare(
        'SELECT order_id, kot_number, station_code, kot_type, items, reprint_count FROM kitchen_order_tickets WHERE id = ?',
      ).get(kotId);
      if (!k) throw new Error('KOT not found.');
      const nextCount = (Number(k.reprint_count) || 0) + 1;
      tx.prepare('UPDATE kitchen_order_tickets SET reprint_count = ? WHERE id = ?').run(nextCount, kotId);
      enqueueOutboxTx(tx, 'KOT_RECORD', loadKotSnapshotTx(tx, kotId), nowTs);
      const orderDetail = loadOrderDetailTx(tx, k.order_id);
      const items = parseJsonSafe(k.items, []);
      const role = k.kot_type === 'VOID' ? 'VOID_KOT' : 'KOT';
      const settings = opsMod.loadOutletSettingsJsonTx(tx);
      const guestName = settings?.kot_show_guest_name ? orderDetail.guest_name : null;
      for (const pr of opsMod.resolvePrintersForStationTx(tx, role, k.station_code)) {
        const { text, bytes } = formatKotEscpos({
          kotNumber: k.kot_number,
          kotType: k.kot_type,
          stationCode: k.station_code,
          orderNumber: orderDetail.order_number || '',
          channelCode: orderDetail.order_channel_code || 'DINE_IN',
          tableCode: orderDetail.table_code || null,
          guestName,
          actorName,
          items,
          createdAt: nowTs,
          paperWidthMm: pr.paper_width_mm,
        });
        opsMod.enqueuePrintJobRawTx(tx, role, pr.id, kotId, text, bytes.toString('base64'), nowTs);
      }
      return { ok: true, kot_id: kotId, kot_number: k.kot_number, station_code: k.station_code, reprint_count: nextCount };
    });
  };

  p.mergeOrders = function mergeOrders(sourceOrderId, targetOrderId, actorName, nowTs) {
    if (sourceOrderId === targetOrderId) throw new Error('Cannot merge an order into itself.');
    const { enqueueOutboxTx } = require('../index.cjs');
    return this.withTx((tx) => {
      const src = tx.prepare('SELECT status, order_number, discount_minor, charges_minor, applied_charges, packing_waived FROM orders WHERE id = ?').get(sourceOrderId);
      if (!src) throw new Error('Source order not found.');
      const tgt = tx.prepare('SELECT status, order_number, applied_charges, packing_waived FROM orders WHERE id = ?').get(targetOrderId);
      if (!tgt) throw new Error('Target order not found.');

      if (!['OPEN', 'HOLD'].includes(src.status)) {
        throw new Error(`Source order ${src.order_number} must be OPEN or HOLD to merge (cancel active invoice first).`);
      }
      if (!['OPEN', 'HOLD'].includes(tgt.status)) {
        throw new Error(`Target order ${tgt.order_number} must be OPEN or HOLD to accept merged items (status: ${tgt.status}).`);
      }
      const srcInv = Number(tx.prepare("SELECT COUNT(*) AS c FROM invoices WHERE order_id = ? AND status != 'CANCELLED' AND invoice_type != 'CREDIT_NOTE'").get(sourceOrderId)?.c) || 0;
      if (srcInv > 0) throw new Error(`Cancel the active invoice on ${src.order_number} before merging.`);
      const tgtInv = Number(tx.prepare("SELECT COUNT(*) AS c FROM invoices WHERE order_id = ? AND status != 'CANCELLED' AND invoice_type != 'CREDIT_NOTE'").get(targetOrderId)?.c) || 0;
      if (tgtInv > 0) throw new Error(`Cancel the active invoice on ${tgt.order_number} before merging.`);

      tx.prepare('UPDATE order_items SET order_id = ?, updated_at = ? WHERE order_id = ?').run(targetOrderId, nowTs, sourceOrderId);

      const mergedCharges = parseJsonSafe(tgt.applied_charges, []);
      const srcEntries = parseJsonSafe(src.applied_charges, []);
      for (const se of srcEntries) {
        const skey = se?.charge_id || se?.code || se?.id;
        if (skey) {
          if (!mergedCharges.some((te) => (te?.charge_id || te?.code || te?.id) === skey)) mergedCharges.push(se);
        } else {
          mergedCharges.push(se);
        }
      }
      const mergedPackingWaived = tgt.packing_waived !== 0 && src.packing_waived !== 0 ? 1 : 0;
      const kotIds = tx.prepare('SELECT id FROM kitchen_order_tickets WHERE order_id = ?').all(sourceOrderId).map((r) => r.id);
      tx.prepare('UPDATE kitchen_order_tickets SET order_id = ? WHERE order_id = ?').run(targetOrderId, sourceOrderId);
      tx.prepare(
        "UPDATE orders SET discount_minor = discount_minor + ?, charges_minor = charges_minor + ?, applied_charges = ?, packing_waived = ?, status = CASE WHEN status = 'HOLD' THEN 'OPEN' ELSE status END, updated_at = ? WHERE id = ?",
      ).run(src.discount_minor, src.charges_minor, JSON.stringify(mergedCharges), mergedPackingWaived, nowTs, targetOrderId);
      tx.prepare(
        "UPDATE orders SET status = 'CANCELLED', merged_into_order_id = ?, discount_minor = 0, charges_minor = 0, applied_charges = '[]', table_id = NULL, table_code = NULL, updated_at = ? WHERE id = ?",
      ).run(targetOrderId, nowTs, sourceOrderId);

      const srcSess = tx.prepare('SELECT table_id FROM table_sessions WHERE active_order_id = ?').get(sourceOrderId);
      if (srcSess) {
        const sib = tx.prepare(
          "SELECT id FROM orders WHERE table_id = ? AND id != ? AND status IN ('HOLD', 'OPEN', 'BILLED') ORDER BY created_at ASC LIMIT 1",
        ).get(srcSess.table_id, sourceOrderId);
        if (sib) {
          tx.prepare('UPDATE table_sessions SET active_order_id = ?, updated_at = ? WHERE table_id = ?').run(sib.id, nowTs, srcSess.table_id);
        } else {
          tx.prepare('DELETE FROM table_sessions WHERE table_id = ? AND active_order_id = ?').run(srcSess.table_id, sourceOrderId);
        }
      }

      recordPosAuditTx(tx, {
        action: 'MERGE_ORDER',
        entity_type: 'order',
        entity_id: targetOrderId,
        actor_name: actorName,
        approved_by_name: null,
        reason: `Merged ${src.order_number} into ${tgt.order_number}`,
        metadata: { source_order_id: sourceOrderId, source_order_number: src.order_number, target_order_number: tgt.order_number },
        now_ts: nowTs,
      });
      for (const kid of kotIds) enqueueOutboxTx(tx, 'KOT_RECORD', loadKotSnapshotTx(tx, kid), nowTs);
      snapshotOrderToOutbox(tx, sourceOrderId, nowTs);
      snapshotOrderToOutbox(tx, targetOrderId, nowTs);
      return loadOrderDetailTx(tx, targetOrderId);
    });
  };

  p.transferOrderItems = function transferOrderItems(sourceOrderId, targetOrderId, targetTableId, items, actorName, nowTs) {
    if (!Array.isArray(items) || items.length === 0) throw new Error('Select at least one item to transfer.');
    return this.withTx((tx) => {
      const src = tx.prepare('SELECT status FROM orders WHERE id = ?').get(sourceOrderId);
      if (!src) throw new Error('Source order not found.');
      if (!['OPEN', 'HOLD'].includes(src.status)) throw new Error('Cancel the active bill on the source order before transferring items.');

      let resolvedTargetOrderId;
      if (targetOrderId && String(targetOrderId).trim()) {
        if (targetOrderId === sourceOrderId) throw new Error('Target order must be different from source order.');
        const tgt = tx.prepare('SELECT status FROM orders WHERE id = ?').get(targetOrderId);
        if (!tgt) throw new Error('Target order not found.');
        if (!['OPEN', 'HOLD'].includes(tgt.status)) throw new Error('Target order must be OPEN or HOLD to accept transferred items.');
        resolvedTargetOrderId = targetOrderId;
      } else if (targetTableId && String(targetTableId).trim()) {
        const existing = tx.prepare(
          "SELECT id, status FROM orders WHERE table_id = ? AND status IN ('OPEN', 'HOLD', 'BILLED') ORDER BY updated_at DESC LIMIT 1",
        ).get(targetTableId);
        if (existing) {
          if (existing.id === sourceOrderId) throw new Error('Items are already on this table.');
          if (!['OPEN', 'HOLD'].includes(existing.status)) throw new Error("Target table's order is already billed. Cancel its bill first.");
          resolvedTargetOrderId = existing.id;
        } else {
          const tbl = tx.prepare('SELECT table_code FROM dining_tables WHERE id = ?').get(targetTableId);
          if (!tbl) throw new Error('Target table not found.');
          const seq = nextSeq(tx, 'order');
          const newOid = newUuid();
          const ordNo = `ORD-${String(seq).padStart(4, '0')}`;
          tx.prepare(
            "INSERT INTO orders (id, order_number, order_channel_code, table_id, table_code, status, created_by_name, created_at, updated_at) VALUES (?, ?, 'DINE_IN', ?, ?, 'OPEN', ?, ?, ?)",
          ).run(newOid, ordNo, targetTableId, tbl.table_code, actorName, nowTs, nowTs);
          tx.prepare(
            "INSERT INTO table_sessions (table_id, guest_name, guest_phone, party_size, waiter_name, active_order_id, seated_at, updated_at) VALUES (?, '', '', 2, ?, ?, ?, ?) ON CONFLICT(table_id) DO UPDATE SET active_order_id = excluded.active_order_id, updated_at = excluded.updated_at",
          ).run(targetTableId, actorName, newOid, nowTs, nowTs);
          resolvedTargetOrderId = newOid;
        }
      } else {
        throw new Error('Specify a target order or table.');
      }

      let movedCount = 0;
      for (const pair of items) {
        const itemId = pair.order_item_id;
        const moveQtyTh = Number(pair.quantity_thousandths) || 0;
        if (moveQtyTh <= 0) continue;
        const row = loadMovableItemTx(tx, itemId, sourceOrderId);
        if (moveQtyTh > row.quantity_thousandths) {
          throw new Error(`Cannot transfer more than available quantity for '${row.item_name}'.`);
        }
        if (row.kitchen_status === 'VOID') continue;
        moveOrSplitItemTx(tx, itemId, row, resolvedTargetOrderId, moveQtyTh, nowTs);
        movedCount += 1;
      }
      if (movedCount === 0) throw new Error('No eligible items transferred.');

      tx.prepare('UPDATE orders SET updated_at = ? WHERE id IN (?, ?)').run(nowTs, sourceOrderId, resolvedTargetOrderId);
      recordPosAuditTx(tx, {
        action: 'TRANSFER_ITEMS',
        entity_type: 'order',
        entity_id: resolvedTargetOrderId,
        actor_name: actorName,
        approved_by_name: null,
        reason: `Transferred ${movedCount} item(s) to target order`,
        metadata: { source_order_id: sourceOrderId, target_order_id: resolvedTargetOrderId, moved_count: movedCount },
        now_ts: nowTs,
      });
      snapshotOrderToOutbox(tx, sourceOrderId, nowTs);
      snapshotOrderToOutbox(tx, resolvedTargetOrderId, nowTs);
      return {
        source: loadOrderDetailTx(tx, sourceOrderId),
        target: loadOrderDetailTx(tx, resolvedTargetOrderId),
      };
    });
  };

  p.splitOrderItems = function splitOrderItems(sourceOrderId, items, actorName, nowTs) {
    const requested = (items || []).filter((x) => (Number(x.quantity_thousandths) || 0) > 0);
    if (requested.length === 0) {
      throw new Error('Select at least one fired item quantity to split into a separate order.');
    }
    return this.withTx((tx) => {
      const src = tx.prepare(
        'SELECT order_number, order_channel_code, table_id, table_code, customer_id, guest_name, guest_phone, delivery_address, status, applied_charges, packing_waived FROM orders WHERE id = ?',
      ).get(sourceOrderId);
      if (!src) throw new Error('Source order not found.');
      if (!['OPEN', 'HOLD'].includes(src.status)) throw new Error(`Cancel the active bill on ${src.order_number} before splitting items.`);
      const activeInv = Number(tx.prepare("SELECT COUNT(*) AS c FROM invoices WHERE order_id = ? AND status != 'CANCELLED' AND invoice_type != 'CREDIT_NOTE'").get(sourceOrderId)?.c) || 0;
      if (activeInv > 0) throw new Error(`Cancel the active bill on ${src.order_number} before splitting items.`);

      const reqMap = new Map();
      for (const line of requested) {
        reqMap.set(line.order_item_id, (reqMap.get(line.order_item_id) || 0) + Number(line.quantity_thousandths));
      }
      const activeRows = tx.prepare(
        "SELECT id, quantity_thousandths, kitchen_status, item_name FROM order_items WHERE order_id = ? AND kitchen_status != 'VOID'",
      ).all(sourceOrderId);
      const rowMap = new Map(activeRows.map((r) => [r.id, r]));

      let totalMovedTh = 0;
      for (const [itemId, moveQtyTh] of reqMap.entries()) {
        const row = rowMap.get(itemId);
        if (!row) throw new Error(`Selected item was not found on ${src.order_number}.`);
        if (row.kitchen_status === 'STAGED') throw new Error(`Fire KOT for '${row.item_name}' before splitting it into another order.`);
        if (moveQtyTh <= 0 || moveQtyTh > row.quantity_thousandths) {
          throw new Error(`Split quantity exceeds available quantity for '${row.item_name}'.`);
        }
        totalMovedTh += moveQtyTh;
      }
      let totalRemainingTh = 0;
      for (const [itemId, row] of rowMap.entries()) {
        const moved = reqMap.get(itemId) || 0;
        totalRemainingTh += Math.max(0, row.quantity_thousandths - moved);
      }
      if (totalMovedTh <= 0) throw new Error('Select at least one fired item to split.');
      if (totalRemainingTh <= 0) throw new Error(`Leave at least one item on ${src.order_number}. To bill everything together, generate the bill directly.`);

      const seq = nextSeq(tx, 'order');
      const siblingId = newUuid();
      const siblingNum = `ORD-${String(seq).padStart(4, '0')}`;
      tx.prepare(`
        INSERT INTO orders (
          id, order_number, order_channel_code, table_id, table_code,
          customer_id, guest_name, guest_phone, delivery_address,
          status, parent_order_id, discount_minor, charges_minor, applied_charges, packing_waived, notes,
          created_by_name, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, 0, 0, ?, ?, '', ?, ?, ?)
      `).run(
        siblingId, siblingNum, src.order_channel_code, src.table_id, src.table_code,
        src.customer_id, src.guest_name, src.guest_phone, src.delivery_address,
        sourceOrderId, src.applied_charges, src.packing_waived, actorName, nowTs, nowTs,
      );

      for (const [itemId, moveQtyTh] of reqMap.entries()) {
        const row = loadMovableItemTx(tx, itemId, sourceOrderId);
        moveOrSplitItemTx(tx, itemId, row, siblingId, moveQtyTh, nowTs);
      }
      tx.prepare('UPDATE orders SET updated_at = ? WHERE id = ?').run(nowTs, sourceOrderId);
      recordPosAuditTx(tx, {
        action: 'SPLIT_ORDER',
        entity_type: 'order',
        entity_id: siblingId,
        actor_name: actorName,
        approved_by_name: null,
        reason: `Split ${reqMap.size} line(s) from ${src.order_number} into ${siblingNum}`,
        metadata: { source_order_id: sourceOrderId, sibling_order_id: siblingId, sibling_order_number: siblingNum },
        now_ts: nowTs,
      });
      snapshotOrderToOutbox(tx, sourceOrderId, nowTs);
      snapshotOrderToOutbox(tx, siblingId, nowTs);
      return {
        source: loadOrderDetailTx(tx, sourceOrderId),
        sibling: loadOrderDetailTx(tx, siblingId),
      };
    });
  };
}

attachOrderMethods.listTableSessionsTx = listTableSessionsTx;
attachOrderMethods.nextKotNumberTx = nextKotNumberTx;
attachOrderMethods.computeOrderTokenTx = computeOrderTokenTx;

module.exports = attachOrderMethods;
