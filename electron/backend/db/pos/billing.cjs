'use strict';

const { newUuid, clamp, mulDivRound, calcLineMinor, parseJsonSafe, indiaFyCode } = require('../../utils.cjs');
const { formatInvoiceEscpos, formatEstimateEscpos } = require('../../escpos.cjs');
const {
  buildSellerTaxSnapshotTx,
  istDateString,
  loadCustomerSnapshotTx,
  loadInvoiceSnapshotTx,
  loadOrderDetailTx,
  loadSyncedTaxAndRules,
  nextSeq,
  reclassifyTaxBreakdownForSupply,
  recordPosAuditTx,
  resolveOutletTaxConfig,
  resolveRegistrationRule,
  resolveRoundingStepMinor,
  roundGrandTotalStep,
  snapshotOrderToOutbox,
  splitTaxWithSlabs,
  validateIndianGstin,
} = require('./helpers.cjs');

function isServiceChargeLabel(label) {
  const lower = String(label || '').trim().toLowerCase();
  return (
    lower.includes('service charge') ||
    lower.includes('svc charge') ||
    lower.includes('staff contribution') ||
    lower.includes('discretionary charge')
  );
}

function jsonStrVec(val) {
  if (!Array.isArray(val)) return [];
  return val.filter((x) => typeof x === 'string').map((s) => s.trim()).filter(Boolean);
}

function isInvoiceZSealedTx(tx, zReportId, createdAt) {
  if (zReportId) return true;
  const lastZRow = tx.prepare('SELECT COALESCE(MAX(created_at), 0) AS ts FROM day_end_reports').get();
  const lastZTs = lastZRow ? Number(lastZRow.ts) || 0 : 0;
  return lastZTs > 0 && createdAt <= lastZTs;
}

function voidUnpaidInvoiceAndReopenTx(tx, invoiceId, reason, actor, approver, action, nowTs) {
  const { enqueueOutboxTx } = require('../index.cjs');
  const trimmedReason = String(reason || '').trim();
  if (trimmedReason.length < 2) {
    throw new Error('Enter a reason before cancelling or reopening this bill.');
  }
  const inv = tx.prepare(
    'SELECT order_id, invoice_number, invoice_type, status, paid_minor, grand_total_minor, original_printed_at, z_report_id, created_at FROM invoices WHERE id = ?',
  ).get(invoiceId);
  if (!inv) throw new Error('Invoice not found.');
  if (inv.invoice_type === 'CREDIT_NOTE') throw new Error('Credit notes cannot be cancelled.');
  if (inv.status === 'CANCELLED') throw new Error('Invoice is already cancelled.');
  if (inv.status !== 'UNPAID' || inv.paid_minor > 0) {
    throw new Error('Paid or partially paid invoices cannot be cancelled or reopened. Issue a Credit Note refund instead.');
  }
  if (isInvoiceZSealedTx(tx, inv.z_report_id, inv.created_at)) {
    throw new Error('This tax invoice belongs to a sealed Fiscal Day-Close (Z-Close) and cannot be reopened or cancelled.');
  }

  tx.prepare("UPDATE invoices SET status = 'CANCELLED', refund_reason = ? WHERE id = ?").run(trimmedReason, invoiceId);
  tx.prepare("UPDATE orders SET status = 'OPEN', updated_at = ? WHERE id = ?").run(nowTs, inv.order_id);

  recordPosAuditTx(tx, {
    action,
    entity_type: 'invoice',
    entity_id: invoiceId,
    actor_name: actor,
    approved_by_name: approver,
    reason: trimmedReason,
    metadata: {
      invoice_number: inv.invoice_number,
      order_id: inv.order_id,
      cancelled_amount_minor: inv.grand_total_minor,
      was_printed: inv.original_printed_at !== null && inv.original_printed_at !== undefined,
    },
    now_ts: nowTs,
  });
  enqueueOutboxTx(tx, 'INVOICE_RECORD', loadInvoiceSnapshotTx(tx, invoiceId), nowTs);
  snapshotOrderToOutbox(tx, inv.order_id, nowTs);
}

function computeCheckTotalsTx(tx, orderId, includeStaged, nowTs) {
  const opsMod = require('../ops.cjs');
  const ord = tx.prepare(
    'SELECT order_number, status, discount_minor, applied_charges, packing_waived, estimate_print_count, customer_id, table_id, table_code, order_channel_code FROM orders WHERE id = ?',
  ).get(orderId);
  if (!ord) throw new Error('Order not found');
  if (!['OPEN', 'HOLD'].includes(ord.status)) {
    throw new Error(`Order cannot be billed or estimated in status ${ord.status}.`);
  }

  const { gstType, pricingMode, roundMode } = resolveOutletTaxConfig(tx);
  const { slabs: taxSlabs, rules: platformRules } = loadSyncedTaxAndRules(tx);
  const { collectsTax: isGst } = resolveRegistrationRule(platformRules, gstType);
  const settings = opsMod.loadOutletSettingsJsonTx(tx);
  const tableSecRow = ord.table_id
    ? tx.prepare('SELECT section_id FROM dining_tables WHERE id = ?').get(ord.table_id)
    : null;
  const tableSectionId = tableSecRow ? tableSecRow.section_id : null;

  const itemsSql = includeStaged
    ? "SELECT id, menu_item_id, menu_item_variation_id, item_name, hsn_sac_code, variation_name, unit_price_minor, packing_charge_minor, packing_charge_mode, quantity_thousandths, tax_rate_bps, is_tax_inclusive, is_discountable, is_complimentary, selected_modifiers FROM order_items WHERE order_id = ? AND kitchen_status != 'VOID' AND quantity_thousandths > 0 ORDER BY created_at ASC"
    : "SELECT id, menu_item_id, menu_item_variation_id, item_name, hsn_sac_code, variation_name, unit_price_minor, packing_charge_minor, packing_charge_mode, quantity_thousandths, tax_rate_bps, is_tax_inclusive, is_discountable, is_complimentary, selected_modifiers FROM order_items WHERE order_id = ? AND kitchen_status NOT IN ('VOID', 'STAGED') AND quantity_thousandths > 0 ORDER BY created_at ASC";
  const chosen = tx.prepare(itemsSql).all(orderId);
  if (chosen.length === 0) throw new Error('Order has no active items to bill.');

  let subtotal = 0;
  let discountableSubtotal = 0;
  let packingTotal = 0;
  const lineItems = [];
  const taxableLines = [];
  const slabWeights = new Map();
  const slabInclusiveVotes = new Map();
  const seenFlatPacking = new Set();
  const chargePacking = String(ord.order_channel_code || '').toUpperCase() !== 'DINE_IN';

  for (const line of chosen) {
    if (line.unit_price_minor < 0) throw new Error(`Invalid negative unit price for ${line.item_name}`);
    const isComp = line.is_complimentary !== 0;
    const isDisc = line.is_discountable !== 0;
    const lineAmt = calcLineMinor(line.unit_price_minor, line.quantity_thousandths, isComp);
    subtotal += lineAmt;
    if (isDisc && !isComp) discountableSubtotal += lineAmt;

    if (chargePacking && !isComp && line.packing_charge_minor > 0) {
      if (String(line.packing_charge_mode || '').toUpperCase() === 'FLAT') {
        const key = `${line.menu_item_id || line.id}::${line.menu_item_variation_id || ''}`;
        if (!seenFlatPacking.has(key)) {
          seenFlatPacking.add(key);
          packingTotal += line.packing_charge_minor;
        }
      } else {
        packingTotal += calcLineMinor(line.packing_charge_minor, line.quantity_thousandths, false);
      }
    }

    const bps = isGst ? Number(line.tax_rate_bps) || 0 : 0;
    const displayName = line.variation_name ? `${line.item_name} (${line.variation_name})` : line.item_name;
    const lineInclusive = line.is_tax_inclusive === null || line.is_tax_inclusive === undefined
      ? pricingMode === 'INCLUSIVE'
      : line.is_tax_inclusive !== 0;
    lineItems.push({
      order_item_id: line.id,
      item_name: displayName,
      hsn_sac_code: line.hsn_sac_code,
      variation_name: line.variation_name,
      unit_price_minor: line.unit_price_minor,
      quantity_thousandths: line.quantity_thousandths,
      amount_minor: lineAmt,
      is_complimentary: isComp,
      tax_rate_bps: bps,
      selected_modifiers: parseJsonSafe(line.selected_modifiers, []),
    });
    if (!isComp && lineAmt > 0) {
      taxableLines.push({ lineInclusive, isDisc, lineAmt, bps });
      if (isGst && bps > 0) {
        slabWeights.set(bps, (slabWeights.get(bps) || 0) + lineAmt);
        const vote = slabInclusiveVotes.get(bps) || [0, 0];
        if (lineInclusive) vote[0] += lineAmt;
        else vote[1] += lineAmt;
        slabInclusiveVotes.set(bps, vote);
      }
    }
  }

  let principalBps = 0;
  let maxWt = -1;
  for (const [bps, wt] of slabWeights.entries()) {
    if (wt > maxWt) {
      maxWt = wt;
      principalBps = bps;
    }
  }
  const pVote = slabInclusiveVotes.get(principalBps);
  const principalInclusive = pVote ? pVote[0] >= pVote[1] : pricingMode === 'INCLUSIVE';

  const appliedDiscount = Math.max(0, Math.min(Number(ord.discount_minor) || 0, discountableSubtotal));
  const afterDisc = Math.max(0, subtotal - appliedDiscount);
  const packingWaived = ord.packing_waived !== 0;
  const appliedEntries = parseJsonSafe(ord.applied_charges, []);

  const chargesBreakdown = [];
  const availableCharges = [];
  let chargesMinor = 0;
  const taxableChargeIdxs = [];

  if (packingTotal > 0) {
    const idx = chargesBreakdown.length;
    chargesBreakdown.push({
      charge_id: 'chg_packing',
      kind: 'PACKING',
      label: 'Packing Charge',
      rate_type: 'FLAT_MINOR',
      rate_value: packingTotal,
      amount_minor: packingTotal,
      is_taxable: true,
      is_voluntary: false,
      tax_minor: 0,
      waived: packingWaived,
      waived_reason: packingWaived ? 'Waived' : null,
    });
    if (!packingWaived) {
      chargesMinor += packingTotal;
      if (isGst && principalBps > 0) taxableChargeIdxs.push([idx, packingTotal]);
    }
  }

  if (Array.isArray(settings?.custom_charges)) {
    for (const tpl of settings.custom_charges) {
      if (tpl?.is_active === false) continue;
      const id = String(tpl?.id || '');
      const label = String(tpl?.label || '').trim();
      if (!id || !label) continue;
      const channels = jsonStrVec(tpl.channels);
      if (channels.length > 0 && !channels.some((c) => c.toUpperCase() === String(ord.order_channel_code).toUpperCase())) continue;
      const sectionIds = jsonStrVec(tpl.section_ids);
      if (sectionIds.length > 0 && (!tableSectionId || !sectionIds.includes(tableSectionId))) continue;

      const rateType = String(tpl.rate_type || 'FLAT_MINOR').toUpperCase();
      const rateValue = Math.max(0, Math.trunc(Number(tpl.rate_value) || 0));
      const isVoluntary = Boolean(tpl.is_voluntary) || isServiceChargeLabel(label);
      const isTaxable = !isVoluntary && Boolean(tpl.is_taxable);
      const defaultApplied = !isVoluntary && Boolean(tpl.default_applied);

      const amount = rateType === 'PERCENT_BPS' ? mulDivRound(afterDisc, rateValue, 10000) : rateValue;
      const stateEntry = Array.isArray(appliedEntries) ? appliedEntries.find((e) => e?.charge_id === id) : null;
      const explicitApplied = Boolean(stateEntry?.applied);
      const explicitWaived = Boolean(stateEntry?.waived);
      const waivedReason = typeof stateEntry?.waived_reason === 'string' ? stateEntry.waived_reason : null;
      const active = isVoluntary ? (explicitApplied && !explicitWaived) : ((defaultApplied && !explicitWaived) || explicitApplied);

      availableCharges.push({
        id, label, rate_type: rateType, rate_value: rateValue,
        computed_amount_minor: amount, is_voluntary: isVoluntary,
        is_taxable: isTaxable, default_applied: defaultApplied,
        applied: active, waived: explicitWaived,
      });

      if ((active || explicitWaived) && amount > 0) {
        const idx = chargesBreakdown.length;
        chargesBreakdown.push({
          charge_id: id, kind: 'OUTLET_CHARGE', label, rate_type: rateType,
          rate_value: rateValue, amount_minor: amount, is_taxable: isTaxable,
          is_voluntary: isVoluntary, tax_minor: 0, waived: !active && explicitWaived,
          waived_reason: waivedReason,
        });
        if (active) {
          chargesMinor += amount;
          if (isTaxable && isGst && principalBps > 0) taxableChargeIdxs.push([idx, amount]);
        }
      }
    }
  }

  for (const entry of Array.isArray(appliedEntries) ? appliedEntries : []) {
    if (entry?.kind !== 'MANUAL') continue;
    const label = String(entry?.label || '').trim();
    const amount = Math.max(0, Math.trunc(Number(entry?.rate_value) || 0));
    if (!label || amount <= 0) continue;
    const isVoluntary = Boolean(entry.is_voluntary) || isServiceChargeLabel(label);
    const isTaxable = !isVoluntary && Boolean(entry.is_taxable);
    const waived = Boolean(entry.waived);
    const idx = chargesBreakdown.length;
    chargesBreakdown.push({
      charge_id: entry.charge_id ?? null, kind: 'MANUAL', label,
      rate_type: 'FLAT_MINOR', rate_value: amount, amount_minor: amount,
      is_taxable: isTaxable, is_voluntary: isVoluntary, tax_minor: 0,
      waived, waived_reason: entry.waived_reason ?? null,
    });
    if (!waived) {
      chargesMinor += amount;
      if (isTaxable && isGst && principalBps > 0) taxableChargeIdxs.push([idx, amount]);
    }
  }

  const billDateIst = istDateString(nowTs);
  let taxRegime = 'GST';
  const taxBuckets = new Map();
  let exclTaxTotal = 0;
  let taxMinor = 0;
  let lastDiscIdx = -1;
  for (let i = 0; i < taxableLines.length; i += 1) {
    if (taxableLines[i].isDisc) lastDiscIdx = i;
  }
  let discAllocated = 0;

  for (let idx = 0; idx < taxableLines.length; idx += 1) {
    const { lineInclusive, isDisc, lineAmt, bps } = taxableLines[idx];
    let taxableBase = lineAmt;
    if (isDisc && appliedDiscount > 0 && discountableSubtotal > 0) {
      let lineDisc;
      if (idx === lastDiscIdx) {
        lineDisc = clamp(appliedDiscount - discAllocated, 0, lineAmt);
      } else {
        const d = mulDivRound(appliedDiscount, lineAmt, discountableSubtotal);
        lineDisc = clamp(d, 0, Math.max(0, appliedDiscount - discAllocated));
      }
      discAllocated += lineDisc;
      taxableBase = Math.max(0, lineAmt - lineDisc);
    }
    if (taxableBase <= 0 || bps <= 0) continue;
    let lineTax;
    if (lineInclusive) {
      const net = mulDivRound(taxableBase, 10000, 10000 + bps);
      lineTax = Math.max(0, taxableBase - net);
    } else {
      lineTax = mulDivRound(taxableBase, bps, 10000);
      exclTaxTotal += lineTax;
    }
    const netTaxable = lineInclusive ? Math.max(0, taxableBase - lineTax) : taxableBase;
    taxMinor += lineTax;
    const { regime, splits } = splitTaxWithSlabs(taxSlabs, bps, lineTax, billDateIst);
    taxRegime = regime;
    for (const [code, cname, cbps, share] of splits) {
      const key = `${code}\0${cname}\0${cbps}`;
      const prev = taxBuckets.get(key) || { code, name: cname, rate_bps: cbps, amount_minor: 0, taxable_minor: 0 };
      prev.amount_minor += share;
      prev.taxable_minor += netTaxable;
      taxBuckets.set(key, prev);
    }
  }

  for (const [idx, amt] of taxableChargeIdxs) {
    if (amt <= 0 || principalBps <= 0) continue;
    let cTax;
    if (principalInclusive) {
      cTax = amt - Math.trunc((amt * 10000) / (10000 + principalBps));
    } else {
      cTax = mulDivRound(amt, principalBps, 10000);
      exclTaxTotal += cTax;
    }
    const netChargeTaxable = principalInclusive ? Math.max(0, amt - cTax) : amt;
    taxMinor += cTax;
    if (chargesBreakdown[idx]) chargesBreakdown[idx].tax_minor = cTax;
    const { regime, splits } = splitTaxWithSlabs(taxSlabs, principalBps, cTax, billDateIst);
    taxRegime = regime;
    for (const [code, cname, cbps, share] of splits) {
      const key = `${code}\0${cname}\0${cbps}`;
      const prev = taxBuckets.get(key) || { code, name: cname, rate_bps: cbps, amount_minor: 0, taxable_minor: 0 };
      prev.amount_minor += share;
      prev.taxable_minor += netChargeTaxable;
      taxBuckets.set(key, prev);
    }
  }

  const preRound = afterDisc + chargesMinor + exclTaxTotal;
  const roundStep = resolveRoundingStepMinor(platformRules, roundMode);
  const grandTotal = roundGrandTotalStep(preRound, roundStep);
  const roundOff = grandTotal - preRound;
  const taxBreakdown = Array.from(taxBuckets.values()).sort((a, b) =>
    a.code.localeCompare(b.code) || a.name.localeCompare(b.name) || a.rate_bps - b.rate_bps,
  );

  return {
    order_number: ord.order_number,
    order_channel_code: ord.order_channel_code,
    table_code: ord.table_code,
    customer_id: ord.customer_id,
    estimate_print_count: Number(ord.estimate_print_count) || 0,
    subtotal_minor: subtotal,
    discount_minor: appliedDiscount,
    charges_minor: chargesMinor,
    charges_breakdown: chargesBreakdown,
    available_charges: availableCharges,
    tax_minor: taxMinor,
    round_off_minor: roundOff,
    grand_total_minor: grandTotal,
    tax_breakdown: taxBreakdown,
    line_items: lineItems,
    tax_regime: taxRegime,
    gst_type: gstType,
  };
}

function estimateToJson(totals, orderId, nowTs) {
  return {
    is_estimate: true,
    order_id: orderId,
    order_number: totals.order_number,
    order_channel_code: totals.order_channel_code,
    table_code: totals.table_code,
    estimate_print_count: totals.estimate_print_count,
    subtotal_minor: totals.subtotal_minor,
    discount_minor: totals.discount_minor,
    charges_minor: totals.charges_minor,
    charges_breakdown: totals.charges_breakdown,
    available_charges: totals.available_charges,
    tax_minor: totals.tax_minor,
    round_off_minor: totals.round_off_minor,
    grand_total_minor: totals.grand_total_minor,
    tax_breakdown: totals.tax_breakdown,
    line_items: totals.line_items,
    generated_at: nowTs,
  };
}

function enqueueReceiptPrintTx(conn, invoiceId, openDrawer, nowTs) {
  const opsMod = require('../ops.cjs');
  const inv = loadInvoiceSnapshotTx(conn, invoiceId);
  const ord = conn.prepare('SELECT table_code, order_channel_code FROM orders WHERE id = ?').get(inv.order_id);
  const enriched = {
    ...inv,
    table_code: ord ? ord.table_code : null,
    order_channel_code: ord ? ord.order_channel_code : 'DINE_IN',
  };
  const outlet = conn.prepare(
    'SELECT trade_name, legal_name, address_line1, city, gstin, fssai_number, phone FROM outlet_snapshot LIMIT 1',
  ).get() || { trade_name: 'Rasava Outlet', legal_name: '', address_line1: '', city: '', gstin: null, fssai_number: null, phone: '' };
  const settings = opsMod.loadOutletSettingsJsonTx(conn);
  const showHsn = Boolean(settings?.receipt_show_hsn);
  const showBreakup = settings?.receipt_show_breakup !== false;
  const billCopies = clamp(Number(settings?.bill_copies) || 1, 1, 3);

  if (showHsn && Array.isArray(enriched.line_items)) {
    for (const ln of enriched.line_items) {
      if (ln.hsn_sac_code && String(ln.hsn_sac_code).trim()) continue;
      if (ln.order_item_id) {
        const h = conn.prepare(
          'SELECT COALESCE(NULLIF(TRIM(oi.hsn_sac_code), \'\'), m.hsn_sac_code) AS code FROM order_items oi LEFT JOIN menu_items m ON m.id = oi.menu_item_id WHERE oi.id = ?',
        ).get(ln.order_item_id);
        if (h && h.code && String(h.code).trim()) ln.hsn_sac_code = h.code;
      }
    }
  }

  const printers = opsMod.resolvePrintersForRoleTx(conn, 'RECEIPT');
  if (printers.length === 0) throw new Error('No active receipt printer configured in Settings.');
  const jobs = [];
  for (const pr of printers) {
    const { text, bytes } = formatInvoiceEscpos({
      invoice: enriched,
      tradeName: outlet.trade_name,
      legalName: outlet.legal_name,
      addressLine1: outlet.address_line1,
      city: outlet.city,
      gstin: outlet.gstin,
      fssai: outlet.fssai_number,
      phone: outlet.phone,
      header: settings?.receipt_header || '',
      footer: settings?.receipt_footer || 'Thank you! Visit again.',
      upiVpa: settings?.upi_vpa || null,
      upiPayeeName: settings?.upi_payee_name || null,
      printUpiQr: settings?.print_upi_qr !== false,
      showHsn,
      showBreakup,
      paperWidthMm: pr.paper_width_mm,
      openDrawer,
    });
    const b64 = bytes.toString('base64');
    for (let i = 0; i < billCopies; i += 1) {
      jobs.push(opsMod.enqueuePrintJobRawTx(conn, 'RECEIPT', pr.id, invoiceId, text, b64, nowTs));
    }
  }
  return { ok: true, jobs };
}

function generateBillTx(tx, orderId, actorName, nowTs) {
  const { enqueueOutboxTx } = require('../index.cjs');
  const activeInv = Number(tx.prepare("SELECT COUNT(*) AS c FROM invoices WHERE order_id = ? AND status != 'CANCELLED' AND invoice_type != 'CREDIT_NOTE'").get(orderId)?.c) || 0;
  if (activeInv > 0) throw new Error('An active bill already exists for this order. Cancel it before regenerating.');

  const staged = Number(tx.prepare("SELECT COUNT(*) AS c FROM order_items WHERE order_id = ? AND kitchen_status = 'STAGED' AND quantity_thousandths > 0").get(orderId)?.c) || 0;
  if (staged > 0) throw new Error('Fire all staged items to the kitchen (or remove them) before generating a bill.');

  const totals = computeCheckTotalsTx(tx, orderId, false, nowTs);
  const { rules: platformRules } = loadSyncedTaxAndRules(tx);
  const { docType: invType, prefix } = resolveRegistrationRule(platformRules, totals.gst_type);
  const fy = indiaFyCode(nowTs);
  const seq = nextSeq(tx, `inv:${prefix}:${fy}`);
  const invNumber = `${prefix}-${fy}-${String(seq).padStart(4, '0')}`;
  const maxLen = Number(platformRules['billing.invoice_rule46_max_length']) || 16;
  if (invNumber.length > maxLen) {
    throw new Error(`Generated invoice number '${invNumber}' (${invNumber.length} chars) exceeds the CGST Rule 46(b) limit of ${maxLen} characters. Shorten the invoice prefix.`);
  }
  const invId = newUuid();
  const sellerSnap = buildSellerTaxSnapshotTx(tx, totals.tax_regime, totals.gst_type);

  tx.prepare(
    "INSERT INTO invoices (id, order_id, invoice_number, invoice_type, subtotal_minor, discount_minor, charges_minor, charges_breakdown, tax_minor, round_off_minor, grand_total_minor, paid_minor, refunded_minor, tax_breakdown, line_items, status, tax_regime, seller_tax_snapshot, supply_type, customer_id, reprint_count, original_printed_at, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 'UNPAID', ?, ?, 'B2C', ?, 0, NULL, ?, ?)",
  ).run(
    invId, orderId, invNumber, invType, totals.subtotal_minor, totals.discount_minor,
    totals.charges_minor, JSON.stringify(totals.charges_breakdown), totals.tax_minor,
    totals.round_off_minor, totals.grand_total_minor, JSON.stringify(totals.tax_breakdown),
    JSON.stringify(totals.line_items), totals.tax_regime, JSON.stringify(sellerSnap),
    totals.customer_id, actorName, nowTs,
  );
  tx.prepare("UPDATE orders SET status = 'BILLED', charges_minor = ?, updated_at = ? WHERE id = ?").run(
    totals.charges_minor, nowTs, orderId,
  );
  enqueueOutboxTx(tx, 'INVOICE_RECORD', loadInvoiceSnapshotTx(tx, invId), nowTs);
  snapshotOrderToOutbox(tx, orderId, nowTs);
  return { invId, invNumber };
}

function settleInvoiceTx(tx, input) {
  const { enqueueOutboxTx } = require('../index.cjs');
  const opsMod = require('../ops.cjs');
  const invMod = require('../inventory.cjs');

  const inv = tx.prepare(
    'SELECT order_id, grand_total_minor, paid_minor, status, invoice_type, tax_breakdown FROM invoices WHERE id = ?',
  ).get(input.invoice_id);
  if (!inv) throw new Error('Invoice not found');

  const supplyType = String(input.supply_type || 'B2C');
  const validatedGstin = input.buyer_gstin && String(input.buyer_gstin).trim()
    ? validateIndianGstin(input.buyer_gstin)
    : null;
  if (supplyType.toUpperCase() === 'B2B' && !validatedGstin) {
    throw new Error('Buyer GSTIN is required for B2B tax invoices.');
  }
  const sellerStateRow = tx.prepare('SELECT gst_state_code FROM outlet_snapshot LIMIT 1').get();
  const finalTaxBreakdown = reclassifyTaxBreakdownForSupply(
    inv.tax_breakdown,
    sellerStateRow ? sellerStateRow.gst_state_code : null,
    validatedGstin,
    supplyType,
  );

  if (inv.status === 'CANCELLED') throw new Error('Cannot settle a cancelled invoice');
  if (inv.status === 'PAID') throw new Error('Invoice is already fully settled');
  if (inv.invoice_type === 'CREDIT_NOTE') throw new Error('Cannot settle a credit note');

  const remainingDue = Math.max(0, inv.grand_total_minor - inv.paid_minor);
  const tenders = Array.isArray(input.tenders) ? input.tenders : [];
  const requestedTotal = tenders.filter((t) => t.amount_minor > 0).reduce((s, t) => s + t.amount_minor, 0);
  if (requestedTotal <= 0) throw new Error('Enter a payment amount greater than zero');
  if (requestedTotal > remainingDue) throw new Error('Total tender amount exceeds remaining balance due');

  for (const t of tenders) {
    if (t.amount_minor < 0) throw new Error('Tender amount cannot be negative');
    if (t.amount_minor > 0 && !String(t.tender_type || '').trim()) throw new Error('Select a valid payment mode');
    if (t.amount_minor > 0 && String(t.tender_type).toUpperCase() === 'CASH' && t.tendered_minor !== null && t.tendered_minor !== undefined && t.tendered_minor < t.amount_minor) {
      throw new Error('Cash tendered cannot be less than cash amount due');
    }
  }

  let addedPaid = 0;
  for (const t of tenders) {
    if (t.amount_minor <= 0) continue;
    const effectiveCust = t.customer_id || input.customer_id || null;
    const tenderUp = String(t.tender_type).toUpperCase();
    if (tenderUp === 'CREDIT') {
      if (!effectiveCust) throw new Error('Customer account is required for Credit / Khata payment');
      const cust = tx.prepare('SELECT credit_limit_minor, credit_balance_minor, is_credit_allowed, is_blocked FROM customers WHERE id = ?').get(effectiveCust);
      if (!cust) throw new Error('Customer not found');
      if (cust.is_blocked !== 0) throw new Error('Customer is blocked from credit');
      if (cust.is_credit_allowed === 0) throw new Error('Credit is not enabled for this customer');
      if (cust.credit_limit_minor > 0 && cust.credit_balance_minor + t.amount_minor > cust.credit_limit_minor) {
        throw new Error('Payment exceeds customer credit limit');
      }
      tx.prepare('UPDATE customers SET credit_balance_minor = ?, updated_at = ? WHERE id = ?').run(
        cust.credit_balance_minor + t.amount_minor, input.now_ts, effectiveCust,
      );
      const ledgerId = newUuid();
      tx.prepare(
        "INSERT INTO customer_ledger_entries (id, customer_id, entry_type, amount_minor, reference_id, notes, created_by_name, created_at) VALUES (?, ?, 'DEBIT_SALE', ?, ?, ?, ?, ?)",
      ).run(ledgerId, effectiveCust, t.amount_minor, input.invoice_id, 'Credit bill sale', input.actor_name, input.now_ts);
      enqueueOutboxTx(tx, 'CUSTOMER_UPSERT', loadCustomerSnapshotTx(tx, effectiveCust), input.now_ts);
      enqueueOutboxTx(tx, 'CUSTOMER_LEDGER_ENTRY', {
        id: ledgerId, customer_id: effectiveCust, entry_type: 'DEBIT_SALE',
        amount_minor: t.amount_minor, reference_id: input.invoice_id,
        notes: 'Credit bill sale', created_by_name: input.actor_name, created_at: input.now_ts,
      }, input.now_ts);
    }

    const payId = newUuid();
    tx.prepare(
      "INSERT INTO payments (id, invoice_id, order_id, payment_type, tender_type, amount_minor, tendered_minor, tip_minor, psp_ref, customer_id, created_by_name, created_at) VALUES (?, ?, ?, 'PAYMENT', ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      payId, input.invoice_id, inv.order_id, tenderUp, t.amount_minor,
      t.tendered_minor ?? null, Math.max(0, Number(t.tip_minor) || 0),
      t.psp_ref ?? null, effectiveCust, input.actor_name, input.now_ts,
    );
    enqueueOutboxTx(tx, 'PAYMENT_RECORD', {
      id: payId, invoice_id: input.invoice_id, order_id: inv.order_id, payment_type: 'PAYMENT',
      tender_type: tenderUp, amount_minor: t.amount_minor, tendered_minor: t.tendered_minor ?? null,
      tip_minor: Math.max(0, Number(t.tip_minor) || 0), psp_ref: t.psp_ref ?? null,
      customer_id: effectiveCust, created_by_name: input.actor_name, created_at: input.now_ts,
    }, input.now_ts);
    addedPaid += t.amount_minor;
  }

  const newPaid = inv.paid_minor + addedPaid;
  const nextStatus = newPaid >= inv.grand_total_minor ? 'PAID' : (newPaid > 0 ? 'PARTIAL' : 'UNPAID');
  tx.prepare(
    'UPDATE invoices SET paid_minor = ?, status = ?, supply_type = ?, buyer_gstin = COALESCE(?, buyer_gstin), customer_id = COALESCE(?, customer_id), tax_breakdown = ? WHERE id = ?',
  ).run(newPaid, nextStatus, supplyType, validatedGstin, input.customer_id ?? null, finalTaxBreakdown, input.invoice_id);

  if (nextStatus === 'PAID') {
    try {
      invMod.onInvoiceSettledInventoryHook(tx, input.invoice_id, input.actor_name, input.now_ts, enqueueOutboxTx);
    } catch (err) {
      console.warn(`inventory deduction skipped for invoice ${input.invoice_id}:`, err.message);
    }
    tx.prepare("UPDATE orders SET status = 'CLOSED', updated_at = ? WHERE id = ?").run(input.now_ts, inv.order_id);
    const ordRow = tx.prepare('SELECT table_id FROM orders WHERE id = ?').get(inv.order_id);
    if (ordRow && ordRow.table_id) {
      const rem = Number(tx.prepare("SELECT COUNT(*) AS c FROM orders WHERE table_id = ? AND status IN ('HOLD', 'OPEN', 'BILLED')").get(ordRow.table_id)?.c) || 0;
      if (rem === 0) tx.prepare('DELETE FROM table_sessions WHERE table_id = ?').run(ordRow.table_id);
    } else {
      tx.prepare('DELETE FROM table_sessions WHERE active_order_id = ?').run(inv.order_id);
    }
  }

  enqueueOutboxTx(tx, 'INVOICE_RECORD', loadInvoiceSnapshotTx(tx, input.invoice_id), input.now_ts);
  snapshotOrderToOutbox(tx, inv.order_id, input.now_ts);
  const out = loadOrderDetailTx(tx, inv.order_id);

  const settings = opsMod.loadOutletSettingsJsonTx(tx);
  if (settings?.auto_print_bill && inv.status !== 'PAID' && newPaid >= inv.grand_total_minor) {
    try {
      enqueueReceiptPrintTx(tx, input.invoice_id, false, input.now_ts);
    } catch {
      // no receipt printer configured
    }
  }
  return out;
}

function attachBillingMethods(LocalDb) {
  const p = LocalDb.prototype;

  p.previewEstimate = function previewEstimate(orderId, nowTs) {
    const totals = computeCheckTotalsTx(this.conn, orderId, true, nowTs);
    return estimateToJson(totals, orderId, nowTs);
  };

  p.printEstimateThermal = function printEstimateThermal(orderId, actor, nowTs) {
    const opsMod = require('../ops.cjs');
    return this.withTx((tx) => {
      const activeInv = Number(tx.prepare("SELECT COUNT(*) AS c FROM invoices WHERE order_id = ? AND status != 'CANCELLED' AND invoice_type != 'CREDIT_NOTE'").get(orderId)?.c) || 0;
      if (activeInv > 0) throw new Error('A tax invoice already exists for this check. Print the invoice instead.');

      const totals = computeCheckTotalsTx(tx, orderId, true, nowTs);
      const nextCount = totals.estimate_print_count + 1;
      tx.prepare('UPDATE orders SET estimate_print_count = ?, updated_at = ? WHERE id = ?').run(nextCount, nowTs, orderId);
      totals.estimate_print_count = nextCount;
      if (nextCount > 1) {
        recordPosAuditTx(tx, {
          action: 'ESTIMATE_REPRINTED',
          entity_type: 'order',
          entity_id: orderId,
          actor_name: actor,
          approved_by_name: null,
          reason: 'Estimate copy reprinted',
          metadata: { order_number: totals.order_number, estimate_print_count: nextCount, estimated_total_minor: totals.grand_total_minor },
          now_ts: nowTs,
        });
      }
      snapshotOrderToOutbox(tx, orderId, nowTs);
      const est = estimateToJson(totals, orderId, nowTs);
      const outlet = tx.prepare('SELECT trade_name, legal_name, address_line1, city, gstin, fssai_number, phone FROM outlet_snapshot LIMIT 1').get() ||
        { trade_name: 'Rasava Outlet', legal_name: '', address_line1: '', city: '', gstin: null, fssai_number: null, phone: '' };
      const settings = opsMod.loadOutletSettingsJsonTx(tx);
      const showHsn = Boolean(settings?.receipt_show_hsn);
      const jobs = [];
      for (const pr of opsMod.resolvePrintersForRoleTx(tx, 'RECEIPT')) {
        const { text, bytes } = formatEstimateEscpos({
          estimate: est,
          tradeName: outlet.trade_name,
          legalName: outlet.legal_name,
          addressLine1: outlet.address_line1,
          city: outlet.city,
          gstin: outlet.gstin,
          fssai: outlet.fssai_number,
          phone: outlet.phone,
          header: settings?.receipt_header || '',
          footer: settings?.receipt_footer || '',
          showHsn,
          paperWidthMm: pr.paper_width_mm,
        });
        jobs.push(opsMod.enqueuePrintJobRawTx(tx, 'RECEIPT', pr.id, null, text, bytes.toString('base64'), nowTs));
      }
      return { ok: true, estimate: est, jobs };
    });
  };

  p.updateCheckCharges = function updateCheckCharges(orderId, mutation, actor, approver, nowTs) {
    const opsMod = require('../ops.cjs');
    return this.withTx((tx) => {
      const activeInv = Number(tx.prepare("SELECT COUNT(*) AS c FROM invoices WHERE order_id = ? AND status != 'CANCELLED' AND invoice_type != 'CREDIT_NOTE'").get(orderId)?.c) || 0;
      if (activeInv > 0) throw new Error('Cancel and reopen the unpaid invoice before changing charges.');
      const ord = tx.prepare('SELECT status, applied_charges FROM orders WHERE id = ?').get(orderId);
      if (!ord) throw new Error('Order not found');
      if (!['OPEN', 'HOLD'].includes(ord.status)) throw new Error(`Charges cannot be changed in status ${ord.status}.`);

      let appliedEntries = parseJsonSafe(ord.applied_charges, []);
      if (!Array.isArray(appliedEntries)) appliedEntries = [];

      if (mutation.action === 'toggle_outlet_charge') {
        const settings = opsMod.loadOutletSettingsJsonTx(tx);
        const tpl = (Array.isArray(settings?.custom_charges) ? settings.custom_charges : []).find((t) => t?.id === mutation.charge_id);
        if (!tpl) throw new Error('Charge template not found.');
        const label = tpl.label || 'Charge';
        const prevTotals = computeCheckTotalsTx(tx, orderId, true, nowTs);
        const origAmt = prevTotals.available_charges.find((c) => c.id === mutation.charge_id)?.computed_amount_minor || 0;
        appliedEntries = appliedEntries.filter((e) => e?.charge_id !== mutation.charge_id);
        if (mutation.applied) {
          appliedEntries.push({ charge_id: mutation.charge_id, kind: 'OUTLET_CHARGE', applied: true, waived: false });
        } else {
          const trimmed = String(mutation.reason || '').trim();
          if (trimmed.length < 2) throw new Error(`Enter a reason before removing or waiving ${label}.`);
          appliedEntries.push({ charge_id: mutation.charge_id, kind: 'OUTLET_CHARGE', applied: false, waived: true, waived_reason: trimmed });
          recordPosAuditTx(tx, {
            action: 'CHARGE_WAIVED', entity_type: 'order', entity_id: orderId,
            actor_name: actor, approved_by_name: approver, reason: trimmed,
            metadata: { charge_id: mutation.charge_id, charge_label: label, kind: 'OUTLET_CHARGE', original_amount_minor: origAmt },
            now_ts: nowTs,
          });
        }
        tx.prepare('UPDATE orders SET applied_charges = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(appliedEntries), nowTs, orderId);
      } else if (mutation.action === 'set_packing_waived') {
        const prevTotals = computeCheckTotalsTx(tx, orderId, true, nowTs);
        const origAmt = prevTotals.charges_breakdown.find((c) => c.kind === 'PACKING')?.amount_minor || 0;
        if (mutation.waived) {
          const trimmed = String(mutation.reason || '').trim();
          if (trimmed.length < 2) throw new Error('Enter a reason before waiving packing charge.');
          recordPosAuditTx(tx, {
            action: 'CHARGE_WAIVED', entity_type: 'order', entity_id: orderId,
            actor_name: actor, approved_by_name: approver, reason: trimmed,
            metadata: { charge_id: 'chg_packing', charge_label: 'Packing Charge', kind: 'PACKING', original_amount_minor: origAmt },
            now_ts: nowTs,
          });
        }
        tx.prepare('UPDATE orders SET packing_waived = ?, updated_at = ? WHERE id = ?').run(mutation.waived ? 1 : 0, nowTs, orderId);
      } else if (mutation.action === 'add_manual_charge') {
        const clean = String(mutation.label || '').trim();
        if (!clean || clean.length > 48) throw new Error('Charge label must be 1–48 characters.');
        const amt = Math.trunc(Number(mutation.amount_minor) || 0);
        if (amt <= 0) throw new Error('Charge amount must be greater than zero.');
        const isVol = Boolean(mutation.is_voluntary);
        appliedEntries.push({
          charge_id: newUuid(), kind: 'MANUAL', label: clean, rate_type: 'FLAT_MINOR',
          rate_value: amt, is_taxable: !isVol && Boolean(mutation.is_taxable), is_voluntary: isVol, waived: false,
        });
        tx.prepare('UPDATE orders SET applied_charges = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(appliedEntries), nowTs, orderId);
      } else if (mutation.action === 'remove_manual_charge') {
        const trimmed = String(mutation.reason || '').trim();
        if (trimmed.length < 2) throw new Error('Enter a reason before removing this charge.');
        let found = null;
        appliedEntries = appliedEntries.filter((e) => {
          if (e?.kind === 'MANUAL' && e?.charge_id === mutation.charge_id) {
            found = { label: e.label || 'Manual Charge', amount: Number(e.rate_value) || 0 };
            return false;
          }
          return true;
        });
        if (!found) throw new Error('Manual charge not found.');
        recordPosAuditTx(tx, {
          action: 'CHARGE_WAIVED', entity_type: 'order', entity_id: orderId,
          actor_name: actor, approved_by_name: approver, reason: trimmed,
          metadata: { charge_id: mutation.charge_id, charge_label: found.label, kind: 'MANUAL', original_amount_minor: found.amount },
          now_ts: nowTs,
        });
        tx.prepare('UPDATE orders SET applied_charges = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(appliedEntries), nowTs, orderId);
      } else {
        throw new Error('Unknown charge action.');
      }

      const updatedTotals = computeCheckTotalsTx(tx, orderId, true, nowTs);
      tx.prepare('UPDATE orders SET charges_minor = ?, updated_at = ? WHERE id = ?').run(updatedTotals.charges_minor, nowTs, orderId);
      snapshotOrderToOutbox(tx, orderId, nowTs);
      return {
        order: loadOrderDetailTx(tx, orderId),
        estimate: estimateToJson(updatedTotals, orderId, nowTs),
      };
    });
  };

  p.generateBill = function generateBill(orderId, actorName, nowTs) {
    return this.withTx((tx) => {
      const { invId, invNumber } = generateBillTx(tx, orderId, actorName, nowTs);
      return { invoice_id: invId, invoice_number: invNumber, order: loadOrderDetailTx(tx, orderId) };
    });
  };

  p.billAndSettleOrder = function billAndSettleOrder(orderId, customerId, supplyType, buyerGstin, tenders, actorName, nowTs) {
    return this.withTx((tx) => {
      const { invId, invNumber } = generateBillTx(tx, orderId, actorName, nowTs);
      const orderOut = settleInvoiceTx(tx, {
        invoice_id: invId, customer_id: customerId, supply_type: supplyType,
        buyer_gstin: buyerGstin, tenders, actor_name: actorName, now_ts: nowTs,
      });
      return { invoice_id: invId, invoice_number: invNumber, order: orderOut };
    });
  };

  p.settleInvoice = function settleInvoice(input) {
    return this.withTx((tx) => settleInvoiceTx(tx, input));
  };

  p.incrementInvoiceReprint = function incrementInvoiceReprint(invoiceId, actor, approver, nowTs) {
    const { enqueueOutboxTx } = require('../index.cjs');
    return this.withTx((tx) => {
      const row = tx.prepare('SELECT invoice_number, original_printed_at, reprint_count FROM invoices WHERE id = ?').get(invoiceId);
      if (!row) throw new Error('Invoice not found.');
      let isReprint, nextCount, nextPrintedAt;
      if (row.original_printed_at === null || row.original_printed_at === undefined) {
        tx.prepare('UPDATE invoices SET original_printed_at = ? WHERE id = ?').run(nowTs, invoiceId);
        isReprint = false;
        nextCount = Number(row.reprint_count) || 0;
        nextPrintedAt = nowTs;
      } else {
        const bumped = (Number(row.reprint_count) || 0) + 1;
        tx.prepare('UPDATE invoices SET reprint_count = ? WHERE id = ?').run(bumped, invoiceId);
        recordPosAuditTx(tx, {
          action: 'REPRINT', entity_type: 'invoice', entity_id: invoiceId,
          actor_name: actor, approved_by_name: approver,
          reason: `Duplicate bill reprint #${bumped}`,
          metadata: { invoice_number: row.invoice_number, reprint_count: bumped },
          now_ts: nowTs,
        });
        isReprint = true;
        nextCount = bumped;
        nextPrintedAt = row.original_printed_at;
      }
      enqueueOutboxTx(tx, 'INVOICE_RECORD', loadInvoiceSnapshotTx(tx, invoiceId), nowTs);
      return { invoice_id: invoiceId, is_reprint: isReprint, reprint_count: nextCount, original_printed_at: nextPrintedAt };
    });
  };

  p.cancelInvoice = function cancelInvoice(invoiceId, reason, actor, approver, nowTs) {
    return this.withTx((tx) => {
      const row = tx.prepare('SELECT order_id FROM invoices WHERE id = ?').get(invoiceId);
      if (!row) throw new Error('Invoice not found');
      voidUnpaidInvoiceAndReopenTx(tx, invoiceId, reason, actor, approver, 'CANCEL_INVOICE', nowTs);
      return loadOrderDetailTx(tx, row.order_id);
    });
  };

  p.changeInvoiceTender = function changeInvoiceTender(invoiceId, paymentId, newTenderType, pspRef, reason, actor, approver, nowTs) {
    const { enqueueOutboxTx } = require('../index.cjs');
    const newTender = String(newTenderType || '').trim().toUpperCase();
    if (!newTender) throw new Error('Select a new payment mode.');
    if (newTender === 'CREDIT') throw new Error('Cannot switch a settled payment to Credit / Khata.');
    const trimmedReason = String(reason || '').trim();
    if (trimmedReason.length < 2) throw new Error('Enter a reason for changing the payment mode.');

    return this.withTx((tx) => {
      const inv = tx.prepare('SELECT order_id, invoice_number, z_report_id, created_at, status, refunded_minor FROM invoices WHERE id = ?').get(invoiceId);
      if (!inv) throw new Error('Invoice not found.');
      if (inv.status === 'CANCELLED') throw new Error('Cannot change payment mode on a cancelled invoice.');
      if (inv.refunded_minor > 0) throw new Error('Cannot change payment mode after a refund / credit note has been issued.');
      if (isInvoiceZSealedTx(tx, inv.z_report_id, inv.created_at)) {
        throw new Error('This tax invoice belongs to a sealed Fiscal Day-Close (Z-Close) and cannot be modified.');
      }
      const pay = tx.prepare(
        'SELECT tender_type, amount_minor, tendered_minor, tip_minor, customer_id, created_by_name, created_at, payment_type FROM payments WHERE id = ? AND invoice_id = ?',
      ).get(paymentId, invoiceId);
      if (!pay) throw new Error('Payment entry not found on this invoice.');
      if (pay.payment_type !== 'PAYMENT') throw new Error('Only regular payments can have their mode changed.');
      if (pay.tender_type === 'CREDIT') throw new Error('Credit / Khata payments cannot be changed via mode correction.');
      if (pay.tender_type === newTender) throw new Error(`New payment mode is the same as the current mode (${pay.tender_type}).`);

      const nextRef = pspRef && String(pspRef).trim() ? String(pspRef).trim() : null;
      tx.prepare('UPDATE payments SET tender_type = ?, psp_ref = COALESCE(?, psp_ref) WHERE id = ?').run(newTender, nextRef, paymentId);
      recordPosAuditTx(tx, {
        action: 'CHANGE_TENDER', entity_type: 'invoice', entity_id: invoiceId,
        actor_name: actor, approved_by_name: approver, reason: trimmedReason,
        metadata: { invoice_number: inv.invoice_number, payment_id: paymentId, old_tender: pay.tender_type, new_tender: newTender, amount_minor: pay.amount_minor },
        now_ts: nowTs,
      });
      enqueueOutboxTx(tx, 'PAYMENT_RECORD', {
        id: paymentId, invoice_id: invoiceId, order_id: inv.order_id, payment_type: 'PAYMENT',
        tender_type: newTender, amount_minor: pay.amount_minor, tendered_minor: pay.tendered_minor,
        tip_minor: pay.tip_minor, psp_ref: nextRef, customer_id: pay.customer_id,
        created_by_name: pay.created_by_name, created_at: pay.created_at,
      }, nowTs);
      return loadOrderDetailTx(tx, inv.order_id);
    });
  };

  p.issueCreditNoteRefund = function issueCreditNoteRefund(
    invoiceId, refundAmountMinor, refundItems, tenderType, reason, actor, approver, restockIds, wasteIds, isTaxReversal, nowTs,
  ) {
    const { enqueueOutboxTx } = require('../index.cjs');
    const invMod = require('../inventory.cjs');
    const refundAmt = Math.trunc(Number(refundAmountMinor) || 0);
    if (refundAmt <= 0) throw new Error('Refund amount must be greater than zero.');
    const trimmedReason = String(reason || '').trim();
    if (!trimmedReason) throw new Error('Refund reason is required.');

    return this.withTx((tx) => {
      const inv = tx.prepare(
        'SELECT order_id, invoice_number, invoice_type, grand_total_minor, paid_minor, refunded_minor, tax_minor, tax_breakdown, tax_regime, seller_tax_snapshot, supply_type, buyer_gstin, customer_id, status FROM invoices WHERE id = ?',
      ).get(invoiceId);
      if (!inv) throw new Error('Invoice not found.');
      if (inv.invoice_type === 'CREDIT_NOTE') throw new Error('Cannot issue a credit note against another credit note.');
      if (inv.status === 'CANCELLED') throw new Error('Invoice is already cancelled.');
      const refundable = Math.max(0, inv.paid_minor - inv.refunded_minor);
      if (refundAmt > refundable) throw new Error('Refund exceeds remaining paid balance.');

      let cnTaxMinor = 0;
      let cnSubtotal = refundAmt;
      let cnTbs = [];
      if (isTaxReversal) {
        cnTaxMinor = inv.grand_total_minor > 0 ? mulDivRound(inv.tax_minor, refundAmt, inv.grand_total_minor) : 0;
        cnSubtotal = Math.max(0, refundAmt - cnTaxMinor);
        const origTbs = parseJsonSafe(inv.tax_breakdown, []);
        cnTbs = (Array.isArray(origTbs) ? origTbs : []).map((tb) => {
          const amt = Number(tb.amount_minor) || 0;
          const tbase = Number(tb.taxable_minor) || 0;
          return {
            code: tb.code || 'GST',
            name: tb.name || 'GST',
            rate_bps: tb.rate_bps || 0,
            taxable_minor: inv.grand_total_minor > 0 ? mulDivRound(tbase, refundAmt, inv.grand_total_minor) : 0,
            amount_minor: inv.grand_total_minor > 0 ? mulDivRound(amt, refundAmt, inv.grand_total_minor) : 0,
          };
        });
      }

      const { rules: platformRules } = loadSyncedTaxAndRules(tx);
      const maxLen = Number(platformRules['billing.invoice_rule46_max_length']) || 16;
      const fy = indiaFyCode(nowTs);
      const cnSeq = nextSeq(tx, `cn_${fy}`);
      const cnId = newUuid();
      const cnNumber = `CN/${fy}/${String(cnSeq).padStart(5, '0')}`;
      if (cnNumber.length > maxLen) {
        throw new Error(`Credit note number '${cnNumber}' (${cnNumber.length} chars) exceeds the CGST Rule 46(b) limit of ${maxLen} characters.`);
      }
      const tenderUp = String(tenderType || 'CASH').trim().toUpperCase();
      if (tenderUp === 'CREDIT' && !inv.customer_id) {
        throw new Error('Cannot issue a Khata CREDIT refund on an invoice with no customer linked.');
      }
      const defaultLabel = isTaxReversal
        ? `Refund against ${inv.invoice_number}`
        : `Non-tax adjustment / refund against ${inv.invoice_number}`;
      const lineItemsVal = Array.isArray(refundItems)
        ? refundItems
        : [{ item_name: defaultLabel, quantity_thousandths: 1000, amount_minor: refundAmt }];

      tx.prepare(`
        INSERT INTO invoices (
          id, order_id, invoice_number, invoice_type, subtotal_minor, discount_minor, charges_minor,
          tax_minor, round_off_minor, grand_total_minor, paid_minor, refunded_minor,
          tax_breakdown, line_items, status, tax_regime, seller_tax_snapshot, supply_type, buyer_gstin, customer_id,
          original_invoice_id, refund_reason, created_by_name, created_at
        ) VALUES (?, ?, ?, 'CREDIT_NOTE', ?, 0, 0, ?, 0, ?, ?, 0, ?, ?, 'PAID', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        cnId, inv.order_id, cnNumber, cnSubtotal, cnTaxMinor, refundAmt, refundAmt,
        JSON.stringify(cnTbs), JSON.stringify(lineItemsVal), inv.tax_regime, inv.seller_tax_snapshot,
        inv.supply_type, inv.buyer_gstin, inv.customer_id, invoiceId, trimmedReason, actor, nowTs,
      );

      const newRefunded = inv.refunded_minor + refundAmt;
      const nextInvStatus = newRefunded >= inv.grand_total_minor ? 'REFUNDED' : 'PARTIAL';
      tx.prepare("UPDATE invoices SET refunded_minor = ?, status = CASE WHEN status = 'PAID' THEN ? ELSE status END WHERE id = ?").run(
        newRefunded, nextInvStatus, invoiceId,
      );

      const payId = newUuid();
      tx.prepare(
        "INSERT INTO payments (id, invoice_id, order_id, payment_type, tender_type, amount_minor, tendered_minor, tip_minor, psp_ref, customer_id, created_by_name, created_at) VALUES (?, ?, ?, 'REFUND', ?, ?, NULL, 0, ?, ?, ?, ?)",
      ).run(payId, invoiceId, inv.order_id, tenderUp, refundAmt, cnNumber, inv.customer_id, actor, nowTs);

      if (tenderUp === 'CREDIT' && inv.customer_id) {
        tx.prepare('UPDATE customers SET credit_balance_minor = credit_balance_minor - ?, updated_at = ? WHERE id = ?').run(
          refundAmt, nowTs, inv.customer_id,
        );
        const ledgerId = newUuid();
        const note = `Credit note ${cnNumber} for ${inv.invoice_number}: ${trimmedReason}`;
        tx.prepare(
          "INSERT INTO customer_ledger_entries (id, customer_id, entry_type, amount_minor, reference_id, notes, created_by_name, created_at) VALUES (?, ?, 'CREDIT_PAYMENT', ?, ?, ?, ?, ?)",
        ).run(ledgerId, inv.customer_id, refundAmt, cnId, note, actor, nowTs);
        enqueueOutboxTx(tx, 'CUSTOMER_UPSERT', loadCustomerSnapshotTx(tx, inv.customer_id), nowTs);
        enqueueOutboxTx(tx, 'CUSTOMER_LEDGER_ENTRY', {
          id: ledgerId, customer_id: inv.customer_id, entry_type: 'CREDIT_PAYMENT',
          amount_minor: refundAmt, reference_id: cnId, notes: note, created_by_name: actor, created_at: nowTs,
        }, nowTs);
      }

      recordPosAuditTx(tx, {
        action: 'INVOICE_REFUNDED', entity_type: 'invoice', entity_id: invoiceId,
        actor_name: actor, approved_by_name: approver, reason: trimmedReason,
        metadata: {
          original_invoice_number: inv.invoice_number, credit_note_number: cnNumber,
          refund_amount_minor: refundAmt, tender_type: tenderUp,
          is_tax_reversal: Boolean(isTaxReversal), tax_reversed_minor: cnTaxMinor,
        },
        now_ts: nowTs,
      });

      invMod.onCreditNoteInventoryHook(tx, cnId, cnNumber, restockIds || [], wasteIds || [], trimmedReason, actor, nowTs, enqueueOutboxTx);
      const origSnap = loadInvoiceSnapshotTx(tx, invoiceId);
      const cnSnap = loadInvoiceSnapshotTx(tx, cnId);
      enqueueOutboxTx(tx, 'INVOICE_RECORD', origSnap, nowTs);
      enqueueOutboxTx(tx, 'INVOICE_RECORD', cnSnap, nowTs);
      enqueueOutboxTx(tx, 'PAYMENT_RECORD', {
        id: payId, invoice_id: invoiceId, order_id: inv.order_id, payment_type: 'REFUND',
        tender_type: tenderUp, amount_minor: refundAmt, tendered_minor: null, tip_minor: 0,
        psp_ref: cnNumber, customer_id: inv.customer_id, created_by_name: actor, created_at: nowTs,
      }, nowTs);
      return cnSnap;
    });
  };

  p.printInvoiceThermal = function printInvoiceThermal(invoiceId, openDrawer, nowTs) {
    return enqueueReceiptPrintTx(this.conn, invoiceId, Boolean(openDrawer), nowTs);
  };

  p.listInvoices = function listInvoices() {
    return this.conn.prepare(
      'SELECT i.id, i.order_id, o.order_number, o.table_code, o.order_channel_code, i.invoice_number, i.invoice_type, i.subtotal_minor, i.discount_minor, i.charges_minor, i.charges_breakdown, i.tax_minor, i.round_off_minor, i.grand_total_minor, i.paid_minor, i.refunded_minor, i.tax_breakdown, i.line_items, i.status, i.supply_type, i.buyer_gstin, i.original_invoice_id, i.refund_reason, i.reprint_count, i.original_printed_at, i.created_by_name, i.created_at, i.customer_id FROM invoices i JOIN orders o ON o.id = i.order_id ORDER BY i.created_at DESC LIMIT 200',
    ).all().map((r) => ({
      ...r,
      charges_breakdown: parseJsonSafe(r.charges_breakdown, []),
      tax_breakdown: parseJsonSafe(r.tax_breakdown, []),
      line_items: parseJsonSafe(r.line_items, []),
    }));
  };
}

attachBillingMethods.voidUnpaidInvoiceAndReopenTx = voidUnpaidInvoiceAndReopenTx;
attachBillingMethods.computeCheckTotalsTx = computeCheckTotalsTx;
attachBillingMethods.enqueueReceiptPrintTx = enqueueReceiptPrintTx;

module.exports = attachBillingMethods;
