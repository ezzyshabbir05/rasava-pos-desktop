'use strict';

const { newUuid, istBusinessDate, mulDivTrunc, parseJsonSafe } = require('../../utils.cjs');

function nextSeq(conn, key) {
  conn.prepare(
    'INSERT INTO sequence_counters (counter_key, last_sequence) VALUES (?, 1) ON CONFLICT(counter_key) DO UPDATE SET last_sequence = last_sequence + 1',
  ).run(key);
  const row = conn.prepare('SELECT last_sequence FROM sequence_counters WHERE counter_key = ?').get(key);
  return Number(row.last_sequence);
}

function recordPosAuditTx(conn, ev) {
  const { enqueueOutboxTx } = require('../index.cjs');
  const id = newUuid();
  const meta = ev.metadata && typeof ev.metadata === 'object' ? ev.metadata : {};
  conn.prepare(
    'INSERT INTO pos_audit_logs (id, action, entity_type, entity_id, actor_name, approved_by_name, reason, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    id, ev.action, ev.entity_type, ev.entity_id ?? null, ev.actor_name || '',
    ev.approved_by_name ?? null, ev.reason || '', JSON.stringify(meta), ev.now_ts,
  );
  enqueueOutboxTx(conn, 'AUDIT_LOG', {
    id,
    action: ev.action,
    entity_type: ev.entity_type,
    entity_id: ev.entity_id ?? null,
    actor_name: ev.actor_name || '',
    approved_by_name: ev.approved_by_name ?? null,
    reason: ev.reason || '',
    metadata: meta,
    created_at: ev.now_ts,
  }, ev.now_ts);
}

function resolveOutletTaxConfig(conn) {
  const row = conn.prepare('SELECT payload FROM outlet_settings WHERE id = 1').get();
  const settings = row ? parseJsonSafe(row.payload, {}) : {};
  return {
    gstType: settings?.gst_registration_type || 'UNREGISTERED',
    pricingMode: settings?.tax_pricing_mode || 'EXCLUSIVE',
    roundMode: settings?.rounding_mode || 'NEAREST_WHOLE',
  };
}

function gstCgstSgstSplit(taxMinor) {
  const cgst = Math.trunc(taxMinor / 2);
  const sgst = taxMinor - cgst;
  return [cgst, sgst];
}

function loadSyncedTaxAndRules(conn) {
  const slabsRow = conn.prepare("SELECT payload FROM reference_bundles WHERE bundle_key = 'tax_slabs'").get();
  const rulesRow = conn.prepare("SELECT payload FROM reference_bundles WHERE bundle_key = 'platform_rules'").get();
  const slabs = slabsRow ? parseJsonSafe(slabsRow.payload, []) : [];
  const rules = rulesRow ? parseJsonSafe(rulesRow.payload, {}) : {};
  return {
    slabs: Array.isArray(slabs) ? slabs : [],
    rules: rules && typeof rules === 'object' ? rules : {},
  };
}

function resolveRegistrationRule(rules, gstType) {
  const map = rules && typeof rules['tax.registration_rules'] === 'object' ? rules['tax.registration_rules'] : null;
  const entry = map ? map[gstType] : null;
  if (entry && typeof entry === 'object') {
    const collectsTax = entry.collects_tax !== undefined ? Boolean(entry.collects_tax) : gstType === 'REGULAR';
    const docType = entry.document_type || (collectsTax ? 'TAX_INVOICE' : 'BILL_OF_SUPPLY');
    const prefix = entry.prefix || (collectsTax ? 'INV' : 'BOS');
    return { collectsTax, docType, prefix };
  }
  const collectsTax = gstType === 'REGULAR';
  return {
    collectsTax,
    docType: collectsTax ? 'TAX_INVOICE' : 'BILL_OF_SUPPLY',
    prefix: collectsTax ? 'INV' : 'BOS',
  };
}

function buildSellerTaxSnapshotTx(conn, taxRegime, gstRegistrationType) {
  const row = conn.prepare(
    'SELECT trade_name, legal_name, gstin, gst_state_code, state_name, fssai_number FROM outlet_snapshot LIMIT 1',
  ).get();
  if (!row) {
    return { tax_regime: taxRegime, registration_type: gstRegistrationType };
  }
  return {
    tax_regime: taxRegime,
    registration_type: gstRegistrationType,
    trade_name: row.trade_name,
    legal_name: row.legal_name,
    gstin: row.gstin,
    state_code: row.gst_state_code,
    state_name: row.state_name,
    fssai_number: row.fssai_number,
  };
}

function validateIndianGstin(raw) {
  const norm = String(raw || '').trim().toUpperCase();
  if (norm.length !== 15) throw new Error('Buyer GSTIN must be exactly 15 characters.');
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/.test(norm)) {
    if (!/^[0-9]{2}/.test(norm)) throw new Error('Buyer GSTIN must start with a 2-digit state code.');
    throw new Error('Buyer GSTIN format is invalid (expected e.g. 29ABCDE1234F1Z5).');
  }
  return norm;
}

function reclassifyTaxBreakdownForSupply(taxBreakdownJson, sellerStateCode, buyerGstin, supplyType) {
  if (String(supplyType || '').toUpperCase() !== 'B2B') return taxBreakdownJson;
  const sellerSc = String(sellerStateCode || '').trim();
  const buyerG = String(buyerGstin || '').trim();
  if (sellerSc.length !== 2 || buyerG.length < 2) return taxBreakdownJson;
  const buyerSc = buyerG.slice(0, 2);
  if (sellerSc.toUpperCase() === buyerSc.toUpperCase()) return taxBreakdownJson;
  const entries = parseJsonSafe(taxBreakdownJson, null);
  if (!Array.isArray(entries)) return taxBreakdownJson;

  const slabs = new Map();
  const nonGst = [];
  let sawIntra = false;
  for (const entry of entries) {
    const code = String(entry?.code || '').toUpperCase();
    if (code === 'CGST' || code === 'SGST' || code === 'UTGST') {
      sawIntra = true;
      const amt = Number(entry?.amount_minor) || 0;
      const halfBps = Number(entry?.rate_bps) || 0;
      const tb = Number(entry?.taxable_minor) || 0;
      const fullBps = halfBps * 2;
      const prev = slabs.get(fullBps) || [0, 0];
      prev[0] += amt;
      if (tb > prev[1]) prev[1] = tb;
      slabs.set(fullBps, prev);
    } else {
      nonGst.push(entry);
    }
  }
  if (!sawIntra) return taxBreakdownJson;

  const out = [];
  const sortedKeys = Array.from(slabs.keys()).sort((a, b) => a - b);
  for (const fullBps of sortedKeys) {
    const [igstAmt, igstTaxable] = slabs.get(fullBps);
    const pct = fullBps / 100;
    const label = Math.abs(pct - Math.trunc(pct)) < 0.001 ? `IGST (${pct.toFixed(0)}%)` : `IGST (${pct.toFixed(2)}%)`;
    out.push({
      code: 'IGST',
      name: label,
      rate_bps: fullBps,
      taxable_minor: igstTaxable,
      amount_minor: igstAmt,
    });
  }
  out.push(...nonGst);
  return JSON.stringify(out);
}

function splitTaxWithSlabs(slabs, bps, lineTax, billDateIst) {
  if (lineTax === 0 || bps <= 0) return { regime: 'GST', splits: [] };
  const slab = (slabs || []).find((s) => {
    if (s?.is_active === false) return false;
    if (Number(s?.rate_bps) !== bps) return false;
    if (s?.effective_from && billDateIst < s.effective_from) return false;
    if (s?.effective_to && billDateIst > s.effective_to) return false;
    return true;
  });
  if (slab) {
    const regime = typeof slab.tax_regime === 'string' && slab.tax_regime.trim() ? slab.tax_regime : 'GST';
    const comps = Array.isArray(slab.components) ? slab.components : [];
    if (comps.length > 0) {
      const totalShare = comps.reduce((acc, c) => acc + Math.max(0, Number(c?.share_bps) || 0), 0);
      if (totalShare > 0) {
        const out = [];
        let remaining = lineTax;
        for (let idx = 0; idx < comps.length; idx += 1) {
          const c = comps[idx];
          const code = c?.code || 'TAX';
          const name = c?.name || code;
          const shareBps = Math.max(0, Number(c?.share_bps) || 0);
          let amt;
          if (idx === comps.length - 1) {
            amt = remaining;
          } else {
            amt = mulDivTrunc(lineTax, shareBps, totalShare);
            remaining -= amt;
          }
          const compBps = mulDivTrunc(bps, shareBps, totalShare);
          out.push([code, name, compBps, amt]);
        }
        return { regime, splits: out };
      }
    }
    const [cgst, sgst] = gstCgstSgstSplit(lineTax);
    const halfBps = Math.trunc(bps / 2);
    return { regime, splits: [['CGST', 'CGST', halfBps, cgst], ['SGST', 'SGST', halfBps, sgst]] };
  }
  const [cgst, sgst] = gstCgstSgstSplit(lineTax);
  const halfBps = Math.trunc(bps / 2);
  return { regime: 'GST', splits: [['CGST', 'CGST', halfBps, cgst], ['SGST', 'SGST', halfBps, sgst]] };
}

function resolveRoundingStepMinor(rules, roundMode) {
  const modes = rules && Array.isArray(rules['billing.rounding_modes']) ? rules['billing.rounding_modes'] : null;
  if (modes) {
    const found = modes.find((x) => String(x?.code || '').toUpperCase() === String(roundMode || '').toUpperCase());
    if (found) return Number(found.step_minor) || 0;
  }
  if (roundMode === 'NEAREST_WHOLE') return 100;
  if (roundMode === 'NEAREST_HALF') return 50;
  return 0;
}

function roundGrandTotalStep(preRound, stepMinor) {
  if (stepMinor <= 1) return preRound;
  return Math.trunc((preRound + Math.trunc(stepMinor / 2)) / stepMinor) * stepMinor;
}

function modifierDeltaSum(modifiers) {
  if (!Array.isArray(modifiers)) return 0;
  let sum = 0;
  for (const m of modifiers) {
    const delta = Number(m?.price_delta_minor);
    if (!Number.isFinite(delta)) continue;
    const qty = Math.max(1, Number(m?.qty) || 1);
    sum += Math.trunc(delta) * qty;
  }
  return sum;
}

function loadInvoiceSnapshotTx(conn, invoiceId) {
  const r = conn.prepare(`
    SELECT id, order_id, invoice_number, invoice_type,
           subtotal_minor, discount_minor, charges_minor, charges_breakdown, tax_minor, round_off_minor,
           grand_total_minor, paid_minor, refunded_minor, tax_breakdown, line_items,
           status, tax_regime, seller_tax_snapshot, supply_type, buyer_gstin, customer_id, original_invoice_id,
           refund_reason, reprint_count, original_printed_at, z_report_id, created_by_name, created_at
    FROM invoices WHERE id = ?
  `).get(invoiceId);
  if (!r) throw new Error('Invoice not found');
  return {
    ...r,
    charges_breakdown: parseJsonSafe(r.charges_breakdown, []),
    tax_breakdown: parseJsonSafe(r.tax_breakdown, []),
    line_items: parseJsonSafe(r.line_items, []),
    seller_tax_snapshot: parseJsonSafe(r.seller_tax_snapshot, {}),
  };
}

function loadKotSnapshotTx(conn, kotId) {
  const r = conn.prepare(
    'SELECT id, order_id, kot_number, station_code, kot_type, kitchen_status, reprint_count, items, created_by_name, created_at FROM kitchen_order_tickets WHERE id = ?',
  ).get(kotId);
  if (!r) throw new Error('KOT not found');
  return { ...r, items: parseJsonSafe(r.items, []) };
}

function loadCustomerSnapshotTx(conn, customerId) {
  const r = conn.prepare(
    'SELECT id, display_name, phone, email, gstin, credit_limit_minor, credit_balance_minor, is_credit_allowed, is_blocked, notes, updated_at FROM customers WHERE id = ?',
  ).get(customerId);
  if (!r) throw new Error('Customer not found');
  return {
    ...r,
    is_credit_allowed: r.is_credit_allowed !== 0,
    is_blocked: r.is_blocked !== 0,
  };
}

function loadOrderDetailTx(conn, orderId) {
  const r = conn.prepare(
    'SELECT id, order_number, order_channel_code, table_id, table_code, customer_id, guest_name, guest_phone, delivery_address, status, merged_into_order_id, parent_order_id, discount_minor, charges_minor, applied_charges, packing_waived, estimate_print_count, notes, created_by_name, created_at, updated_at, token_number, token_date, tab_label, guest_count, scheduled_for, deposit_minor, virtual_brand_id, advance_notes, advance_status FROM orders WHERE id = ?',
  ).get(orderId);
  if (!r) throw new Error('Order not found');
  const order = {
    ...r,
    applied_charges: parseJsonSafe(r.applied_charges, []),
    packing_waived: r.packing_waived !== 0,
  };

  const items = conn.prepare(
    'SELECT id, menu_item_id, menu_item_variation_id, variation_name, item_name, category_name, dietary_type, kitchen_station, unit_price_minor, packing_charge_minor, packing_charge_mode, quantity_thousandths, tax_rate_bps, is_tax_inclusive, is_discountable, selected_modifiers, note, is_complimentary, kitchen_status, void_reason, approved_by_name, kot_id, course_code, fire_status, seat_number FROM order_items WHERE order_id = ? ORDER BY created_at ASC',
  ).all(orderId).map((it) => ({
    ...it,
    is_tax_inclusive: it.is_tax_inclusive === null ? null : it.is_tax_inclusive !== 0,
    is_discountable: it.is_discountable !== 0,
    selected_modifiers: parseJsonSafe(it.selected_modifiers, []),
    is_complimentary: it.is_complimentary !== 0,
  }));

  const kitchen_order_tickets = conn.prepare(
    'SELECT id, kot_number, station_code, kot_type, kitchen_status, reprint_count, items, created_by_name, created_at FROM kitchen_order_tickets WHERE order_id = ? ORDER BY created_at DESC',
  ).all(orderId).map((k) => ({
    ...k,
    order_id: orderId,
    items: parseJsonSafe(k.items, []),
  }));

  const invoices = conn.prepare(
    'SELECT id, invoice_number, invoice_type, subtotal_minor, discount_minor, charges_minor, charges_breakdown, tax_minor, round_off_minor, grand_total_minor, paid_minor, refunded_minor, tax_breakdown, line_items, status, supply_type, buyer_gstin, customer_id, reprint_count, original_printed_at, created_by_name, created_at FROM invoices WHERE order_id = ? ORDER BY created_at DESC',
  ).all(orderId).map((inv) => ({
    ...inv,
    order_id: orderId,
    order_channel_code: order.order_channel_code,
    table_code: order.table_code,
    charges_breakdown: parseJsonSafe(inv.charges_breakdown, []),
    tax_breakdown: parseJsonSafe(inv.tax_breakdown, []),
    line_items: parseJsonSafe(inv.line_items, []),
  }));

  order.items = items;
  order.kitchen_order_tickets = kitchen_order_tickets;
  order.invoices = invoices;
  return order;
}

function snapshotOrderToOutbox(conn, orderId, nowTs) {
  const { enqueueOutboxTx } = require('../index.cjs');
  const snap = loadOrderDetailTx(conn, orderId);
  enqueueOutboxTx(conn, 'ORDER_SNAPSHOT', snap, nowTs);
}

module.exports = {
  nextSeq,
  recordPosAuditTx,
  resolveOutletTaxConfig,
  gstCgstSgstSplit,
  loadSyncedTaxAndRules,
  resolveRegistrationRule,
  istDateString: istBusinessDate,
  buildSellerTaxSnapshotTx,
  validateIndianGstin,
  reclassifyTaxBreakdownForSupply,
  splitTaxWithSlabs,
  resolveRoundingStepMinor,
  roundGrandTotalStep,
  modifierDeltaSum,
  loadInvoiceSnapshotTx,
  loadKotSnapshotTx,
  loadCustomerSnapshotTx,
  loadOrderDetailTx,
  snapshotOrderToOutbox,
};
