'use strict';

const { formatIstShort } = require('./utils.cjs');

/**
 * Replaces Unicode symbols unsupported by standard Codepage 437 thermal printers.
 */
function sanitizeThermal(raw) {
  let out = '';
  for (const ch of String(raw || '')) {
    switch (ch) {
      case '₹': out += 'Rs.'; break;
      case '—':
      case '–': out += '-'; break;
      case '×': out += 'x'; break;
      case '·':
      case '•': out += '|'; break;
      case '→': out += '->'; break;
      case '“':
      case '”': out += '"'; break;
      case '‘':
      case '’': out += "'"; break;
      case '…': out += '...'; break;
      default: {
        const code = ch.charCodeAt(0);
        out += code < 128 ? ch : ' ';
      }
    }
  }
  return out;
}

function formatRs(minor) {
  const n = Math.trunc(Number(minor) || 0);
  const neg = n < 0;
  const abs = Math.abs(n);
  const rs = Math.floor(abs / 100);
  const p = String(abs % 100).padStart(2, '0');
  return neg ? `-${rs}.${p}` : `${rs}.${p}`;
}

function formatQtyPlain(thousandths) {
  const n = Math.trunc(Number(thousandths) || 0);
  if (n % 1000 === 0) return String(n / 1000);
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  const whole = Math.floor(abs / 1000);
  const frac = String(abs % 1000).padStart(3, '0').replace(/0+$/, '');
  return `${sign}${whole}.${frac}`;
}

function urlEncodeSimple(raw) {
  const bytes = Buffer.from(String(raw || ''), 'utf8');
  let out = '';
  for (const b of bytes) {
    if (
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a) ||
      (b >= 0x30 && b <= 0x39) ||
      b === 0x2d || b === 0x5f || b === 0x2e || b === 0x40
    ) {
      out += String.fromCharCode(b);
    } else if (b === 0x20) {
      out += '%20';
    } else {
      out += `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
}

function buildUpiIntentUri(vpa, payeeName, amountMinor, note) {
  const pa = urlEncodeSimple(String(vpa || '').trim());
  const pn = urlEncodeSimple(String(payeeName || '').trim());
  const tn = urlEncodeSimple(String(note || '').trim());
  if (amountMinor > 0) {
    return `upi://pay?pa=${pa}&pn=${pn}&am=${formatRs(amountMinor)}&tn=${tn}&cu=INR`;
  }
  return `upi://pay?pa=${pa}&pn=${pn}&tn=${tn}&cu=INR`;
}

class EscPosBuilder {
  constructor(paperWidthMm = 80) {
    this.width = Number(paperWidthMm) <= 58 ? 32 : 48;
    this.chunks = [Buffer.from([0x1b, 0x40])]; // ESC @ initialize
  }

  align(mode) {
    this.chunks.push(Buffer.from([0x1b, 0x61, Math.min(2, Math.max(0, mode))]));
    return this;
  }

  bold(on) {
    this.chunks.push(Buffer.from([0x1b, 0x45, on ? 1 : 0]));
    return this;
  }

  size(widthMul, heightMul) {
    const w = Math.min(2, Math.max(1, widthMul)) - 1;
    const h = Math.min(2, Math.max(1, heightMul)) - 1;
    this.chunks.push(Buffer.from([0x1d, 0x21, (w << 4) | h]));
    return this;
  }

  resetStyle() {
    return this.bold(false).size(1, 1).align(0);
  }

  line(text) {
    this.chunks.push(Buffer.from(sanitizeThermal(text) + '\n', 'ascii'));
    return this;
  }

  feed(lines = 1) {
    this.chunks.push(Buffer.from('\n'.repeat(Math.max(0, lines)), 'ascii'));
    return this;
  }

  divider(ch = '-') {
    return this.line(ch.repeat(this.width));
  }

  pair(left, right) {
    const l = sanitizeThermal(left);
    const r = sanitizeThermal(right);
    if (l.length + r.length + 1 <= this.width) {
      const gap = this.width - l.length - r.length;
      this.chunks.push(Buffer.from(`${l}${' '.repeat(gap)}${r}\n`, 'ascii'));
    } else {
      const maxLeft = Math.max(4, this.width - r.length - 1);
      const truncated = l.slice(0, maxLeft);
      const gap = Math.max(1, this.width - truncated.length - r.length);
      this.chunks.push(Buffer.from(`${truncated}${' '.repeat(gap)}${r}\n`, 'ascii'));
    }
    return this;
  }

  qrCode(data, moduleSize = 5) {
    const bytes = Buffer.from(String(data || ''), 'utf8');
    if (bytes.length === 0 || bytes.length > 700) return this;
    this.align(1);
    this.chunks.push(Buffer.from([0x1d, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00]));
    this.chunks.push(Buffer.from([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, Math.min(8, Math.max(3, moduleSize))]));
    this.chunks.push(Buffer.from([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31]));
    const storeLen = bytes.length + 3;
    this.chunks.push(Buffer.from([0x1d, 0x28, 0x6b, storeLen & 0xff, (storeLen >> 8) & 0xff, 0x31, 0x50, 0x30]));
    this.chunks.push(bytes);
    this.chunks.push(Buffer.from([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30]));
    this.feed(1);
    return this.align(0);
  }

  cut() {
    this.feed(3);
    this.chunks.push(Buffer.from([0x1d, 0x56, 0x00]));
    return this;
  }

  drawerPulse() {
    this.chunks.push(Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xfa]));
    return this;
  }

  finish() {
    return Buffer.concat(this.chunks);
  }
}

function formatKotEscpos({
  kotNumber,
  kotType,
  stationCode,
  orderNumber,
  channelCode,
  tableCode,
  guestName,
  actorName,
  items,
  createdAt,
  paperWidthMm,
}) {
  const isVoid = String(kotType || '').toUpperCase() === 'VOID';
  const b = new EscPosBuilder(paperWidthMm);
  let txt = '';

  b.align(1).bold(true).size(1, 2);
  const banner = isVoid
    ? '*** VOID KOT ***'
    : String(kotType || '').toUpperCase() === 'ADDON'
      ? 'ADD-ON KOT'
      : 'KITCHEN TICKET';
  b.line(banner);
  txt += `${banner}\n`;

  b.size(1, 1);
  const stationLine = `[${stationCode}]`;
  b.line(stationLine);
  txt += `${stationLine}\n`;

  b.resetStyle().divider('-');
  const target = tableCode ? `TABLE: ${tableCode}` : String(channelCode || 'DINE_IN').replace(/_/g, ' ');
  b.bold(true).size(1, 2).line(target).resetStyle();
  txt += `${target}\n`;
  b.pair(`KOT: ${kotNumber}`, `ORD: ${orderNumber}`);
  txt += `KOT: ${kotNumber}  ORD: ${orderNumber}\n`;
  const tsStr = formatIstShort(createdAt);
  b.pair(tsStr, actorName || '');
  txt += `${tsStr}  ${actorName || ''}\n`;
  if (guestName && String(guestName).trim()) {
    const g = String(guestName).trim();
    b.line(`Guest: ${g}`);
    txt += `Guest: ${g}\n`;
  }
  b.divider('=');

  for (const it of items || []) {
    const name = it.item_name || 'Item';
    const v = it.variation_name ? String(it.variation_name) : '';
    const qtyTh = it.qty_delta_th !== undefined ? it.qty_delta_th : (it.quantity_thousandths ?? 1000);
    const qtyStr = isVoid ? `-${formatQtyPlain(Math.abs(qtyTh))}` : `${formatQtyPlain(qtyTh)}x`;
    const label = v && !name.endsWith(`(${v})`) ? `${name} (${v})` : name;
    b.bold(true).size(1, 2).pair(label, qtyStr).resetStyle();
    txt += `${qtyStr}  ${label}\n`;
    const mods = Array.isArray(it.selected_modifiers)
      ? it.selected_modifiers
      : Array.isArray(it.modifiers)
        ? it.modifiers
        : [];
    for (const m of mods) {
      if (m && m.name) {
        const mqty = Math.max(1, Number(m.qty) || 1);
        const line = mqty > 1 ? `  + ${mqty}x ${m.name}` : `  + ${m.name}`;
        b.line(line);
        txt += `${line}\n`;
      }
    }
    if (it.note && String(it.note).trim()) {
      const note = String(it.note).trim();
      b.bold(true).line(`  NOTE: ${note}`).bold(false);
      txt += `  NOTE: ${note}\n`;
    }
    if (it.reason && String(it.reason).trim()) {
      const reason = String(it.reason).trim();
      b.line(`  REASON: ${reason}`);
      txt += `  REASON: ${reason}\n`;
    }
  }

  b.divider('-').cut();
  return { text: txt, bytes: b.finish() };
}

function formatInvoiceEscpos(ctx) {
  const inv = ctx.invoice || {};
  const invNum = inv.invoice_number || '-';
  const invType = inv.invoice_type || 'TAX_INVOICE';
  const reprintCount = Number(inv.reprint_count) || 0;
  const createdAt = Number(inv.created_at) || 0;
  const tableCode = inv.table_code || null;
  const channel = inv.order_channel_code || 'DINE_IN';
  const subtotal = Number(inv.subtotal_minor) || 0;
  const discount = Number(inv.discount_minor) || 0;
  const charges = Number(inv.charges_minor) || 0;
  const roundOff = Number(inv.round_off_minor) || 0;
  const grand = Number(inv.grand_total_minor) || 0;
  const paid = Number(inv.paid_minor) || 0;
  const due = Math.max(0, grand - paid);
  const buyerGstin = inv.buyer_gstin || null;

  const snap = inv.seller_tax_snapshot && typeof inv.seller_tax_snapshot === 'object' ? inv.seller_tax_snapshot : {};
  const tradeName = snap.trade_name || ctx.tradeName || 'Rasava Outlet';
  const legalName = snap.legal_name || ctx.legalName || '';
  const gstin = snap.gstin || ctx.gstin || null;
  const fssai = snap.fssai_number || ctx.fssai || null;

  const b = new EscPosBuilder(ctx.paperWidthMm);
  let txt = '';

  b.align(1).bold(true).size(1, 2).line(tradeName).resetStyle().align(1);
  txt += `${tradeName}\n`;
  if (legalName && legalName !== tradeName) b.line(legalName);
  if (ctx.addressLine1) b.line(`${ctx.addressLine1}, ${ctx.city || ''}`);
  if (ctx.phone) b.line(`Ph: ${ctx.phone}`);
  if (gstin) b.line(`GSTIN: ${gstin}`);
  if (fssai) b.line(`FSSAI: ${fssai}`);
  if (ctx.header && ctx.header.trim()) b.line(ctx.header.trim());
  b.divider('-');

  const title = invType.replace(/_/g, ' ');
  b.bold(true).line(title).bold(false);
  txt += `${title} — ${invNum}\n`;
  if (reprintCount > 0) b.bold(true).line('** DUPLICATE COPY **').bold(false);
  if (inv.refund_reason) b.line(`Refund Reason: ${inv.refund_reason}`);

  b.align(0);
  b.pair(`Bill: ${invNum}`, formatIstShort(createdAt));
  const srcLabel = tableCode ? `Table: ${tableCode}` : channel.replace(/_/g, ' ');
  b.pair(srcLabel, inv.created_by_name || '');
  if (buyerGstin) b.line(`Buyer GSTIN: ${buyerGstin}`);
  b.divider('-');
  b.bold(true).pair('ITEM  QTY', 'AMOUNT').bold(false);
  b.divider('-');

  for (const ln of Array.isArray(inv.line_items) ? inv.line_items : []) {
    const name = ln.item_name || 'Item';
    const qtyTh = Number(ln.quantity_thousandths) || 1000;
    const amt = Number(ln.amount_minor) || 0;
    const comp = Boolean(ln.is_complimentary);
    const left = `${formatQtyPlain(qtyTh)} x ${name}${comp ? ' (NC)' : ''}`;
    b.pair(left, formatRs(amt));
    txt += `${left}: Rs.${formatRs(amt)}\n`;
    if (ctx.showHsn && ln.hsn_sac_code && String(ln.hsn_sac_code).trim()) {
      const hsn = String(ln.hsn_sac_code).trim();
      b.line(`  HSN: ${hsn}`);
      txt += `  HSN: ${hsn}\n`;
    }
  }

  b.divider('-');
  b.pair('Subtotal', formatRs(subtotal));
  if (discount > 0) b.pair('Discount', `-${formatRs(discount)}`);
  const cbs = Array.isArray(inv.charges_breakdown) ? inv.charges_breakdown : [];
  if (cbs.length > 0) {
    for (const cb of cbs) {
      if (cb.waived) continue;
      const amt = Number(cb.amount_minor) || 0;
      if (amt <= 0) continue;
      const rawLabel = cb.label || 'Additional Charge';
      const label = cb.is_voluntary ? `${rawLabel} (Optional)` : rawLabel;
      b.pair(label, formatRs(amt));
      txt += `${label}: Rs.${formatRs(amt)}\n`;
    }
  } else if (charges > 0) {
    b.pair('Additional Charges', formatRs(charges));
  }

  const tbs = Array.isArray(inv.tax_breakdown) ? inv.tax_breakdown : [];
  if (tbs.length > 0) {
    if (ctx.showBreakup) {
      for (const tb of tbs) {
        const name = tb.name || 'Tax';
        const rate = (Number(tb.rate_bps) || 0) / 100;
        b.pair(`${name} (${rate.toFixed(2)}%)`, formatRs(tb.amount_minor || 0));
      }
    } else {
      const taxSum = tbs.reduce((s, tb) => s + (Number(tb.amount_minor) || 0), 0);
      if (taxSum > 0) b.pair('Taxes', formatRs(taxSum));
    }
  }
  if (roundOff !== 0) b.pair('Round Off', formatRs(roundOff));
  b.divider('=');
  b.bold(true).size(1, 2).pair('TOTAL Rs.', formatRs(grand)).resetStyle();
  txt += `TOTAL: Rs.${formatRs(grand)}\n`;
  if (paid > 0) b.pair('Paid', formatRs(paid));
  if (due > 0 && invType !== 'CREDIT_NOTE') b.bold(true).pair('Balance Due', formatRs(due)).bold(false);

  if (ctx.printUpiQr && invType !== 'CREDIT_NOTE' && ctx.upiVpa && String(ctx.upiVpa).trim()) {
    const vpa = String(ctx.upiVpa).trim();
    const qrAmount = due > 0 ? due : grand;
    const payee = ctx.upiPayeeName && String(ctx.upiPayeeName).trim() ? String(ctx.upiPayeeName).trim() : tradeName;
    const upiUri = buildUpiIntentUri(vpa, payee, qrAmount, invNum);
    b.divider('-').align(1).line('Scan & Pay via UPI');
    b.qrCode(upiUri, 5);
    b.align(1).line(vpa).align(0);
  }

  const hasVoluntary = cbs.some((c) => c.is_voluntary && !c.waived);
  if (hasVoluntary) {
    b.divider('-').align(1).line('Optional charges may be removed on request before final billing.');
  }
  b.divider('-').align(1);
  b.line(ctx.footer && ctx.footer.trim() ? ctx.footer.trim() : 'Thank you! Visit again.');
  b.align(0).cut();
  if (ctx.openDrawer) b.drawerPulse();
  return { text: txt, bytes: b.finish() };
}

function formatEstimateEscpos(ctx) {
  const est = ctx.estimate || {};
  const orderNum = est.order_number || '';
  const copyNo = Number(est.estimate_print_count) || 1;
  const tableCode = est.table_code || null;
  const channel = est.order_channel_code || 'DINE_IN';
  const subtotal = Number(est.subtotal_minor) || 0;
  const discount = Number(est.discount_minor) || 0;
  const roundOff = Number(est.round_off_minor) || 0;
  const grand = Number(est.grand_total_minor) || 0;
  const ts = Number(est.generated_at) || 0;

  const b = new EscPosBuilder(ctx.paperWidthMm);
  let txt = '';
  const tradeName = ctx.tradeName || 'Rasava Outlet';

  b.align(1).bold(true).size(1, 2).line(tradeName).resetStyle().align(1);
  txt += `${tradeName}\n`;
  if (ctx.legalName && ctx.legalName !== tradeName) b.line(ctx.legalName);
  if (ctx.addressLine1) b.line(`${ctx.addressLine1}, ${ctx.city || ''}`);
  if (ctx.phone) b.line(`Ph: ${ctx.phone}`);
  if (ctx.gstin) b.line(`GSTIN: ${ctx.gstin}`);
  if (ctx.fssai) b.line(`FSSAI: ${ctx.fssai}`);
  if (ctx.header && ctx.header.trim()) b.line(ctx.header.trim());
  b.divider('-');
  b.bold(true).line('ESTIMATE / GUEST CHECK').bold(false);
  b.bold(true).line('NOT A TAX INVOICE').bold(false);
  txt += 'ESTIMATE / GUEST CHECK — NOT A TAX INVOICE\n';
  if (copyNo > 1) b.bold(true).line('** ESTIMATE COPY **').bold(false);

  b.align(0);
  b.pair(`Check: ${orderNum}`, formatIstShort(ts));
  b.line(tableCode ? `Table: ${tableCode}` : channel.replace(/_/g, ' '));
  b.divider('-');
  b.bold(true).pair('ITEM  QTY', 'AMOUNT').bold(false);
  b.divider('-');

  for (const ln of Array.isArray(est.line_items) ? est.line_items : []) {
    const name = ln.item_name || 'Item';
    const qtyTh = Number(ln.quantity_thousandths) || 1000;
    const amt = Number(ln.amount_minor) || 0;
    const left = `${formatQtyPlain(qtyTh)} x ${name}${ln.is_complimentary ? ' (NC)' : ''}`;
    b.pair(left, formatRs(amt));
    txt += `${left}: Rs.${formatRs(amt)}\n`;
    if (ctx.showHsn && ln.hsn_sac_code && String(ln.hsn_sac_code).trim()) {
      const hsn = String(ln.hsn_sac_code).trim();
      b.line(`  HSN: ${hsn}`);
      txt += `  HSN: ${hsn}\n`;
    }
  }

  b.divider('-');
  b.pair('Subtotal', formatRs(subtotal));
  if (discount > 0) b.pair('Discount', `-${formatRs(discount)}`);
  let hasVoluntary = false;
  for (const cb of Array.isArray(est.charges_breakdown) ? est.charges_breakdown : []) {
    if (cb.waived) continue;
    const amt = Number(cb.amount_minor) || 0;
    if (amt <= 0) continue;
    if (cb.is_voluntary) hasVoluntary = true;
    const rawLabel = cb.label || 'Additional Charge';
    const label = cb.is_voluntary ? `${rawLabel} (Optional)` : rawLabel;
    b.pair(label, formatRs(amt));
    txt += `${label}: Rs.${formatRs(amt)}\n`;
  }
  for (const tb of Array.isArray(est.tax_breakdown) ? est.tax_breakdown : []) {
    const name = tb.name || 'Tax';
    const rate = (Number(tb.rate_bps) || 0) / 100;
    b.pair(`${name} (${rate.toFixed(2)}%)`, formatRs(tb.amount_minor || 0));
  }
  if (roundOff !== 0) b.pair('Round Off', formatRs(roundOff));
  b.divider('=');
  b.bold(true).size(1, 2).pair('EST. TOTAL', formatRs(grand)).resetStyle();
  txt += `EST. TOTAL: Rs.${formatRs(grand)}\n`;
  b.divider('-').align(1);
  if (hasVoluntary) b.line('Optional charges may be removed on request before issuing the Tax Invoice.');
  b.line('Please review. Final Tax Invoice issued on settlement.');
  if (ctx.footer && ctx.footer.trim()) b.line(ctx.footer.trim());
  b.align(0).cut();
  return { text: txt, bytes: b.finish() };
}

function formatZReportEscpos(report, outletName, paperWidthMm) {
  const bdate = report.business_date || '-';
  const count = Number(report.bill_count) || 0;
  const minB = report.bill_seq_min || '-';
  const maxB = report.bill_seq_max || '-';
  const total = Number(report.grand_total_sum_minor) || 0;
  const tax = Number(report.tax_total_minor) || 0;
  const disc = Number(report.discount_total_minor) || 0;
  const expected = Number(report.expected_cash_minor) || 0;
  const counted = Number(report.counted_cash_minor) || 0;
  const variance = Number(report.variance_minor) || 0;
  const actor = report.closed_by_name || '-';

  const b = new EscPosBuilder(paperWidthMm);
  b.align(1).bold(true).size(1, 2).line('FISCAL DAY-CLOSE (Z-CLOSE)').resetStyle().align(1);
  b.line(outletName || 'Rasava Outlet').line(`Business Date: ${bdate}`).align(0);
  b.divider('-');
  b.pair('Bills', String(count));
  b.pair('Seq Range', `${minB}..${maxB}`);
  b.pair('Gross Sales', formatRs(total));
  b.pair('Tax Total', formatRs(tax));
  b.pair('Discounts', formatRs(disc));
  if (report.tender_breakdown && typeof report.tender_breakdown === 'object') {
    b.divider('-').bold(true).line('TENDER BREAKDOWN').bold(false);
    for (const [k, v] of Object.entries(report.tender_breakdown)) {
      b.pair(k, formatRs(v));
    }
  }
  b.divider('-');
  b.pair('Expected Cash', formatRs(expected));
  b.pair('Counted Cash', formatRs(counted));
  b.bold(true).pair('Variance', formatRs(variance)).bold(false);
  b.divider('-').line(`Closed By: ${actor}`).cut();

  const text = `FISCAL DAY-CLOSE ${bdate}\nInvoices: ${count} (${minB}..${maxB})\nTotal: Rs.${formatRs(total)}\nExpected Cash: Rs.${formatRs(expected)}\nCounted: Rs.${formatRs(counted)}\nVariance: Rs.${formatRs(variance)}`;
  return { text, bytes: b.finish() };
}

function formatTestSlip(printerName, stationCodes, paperWidthMm, openDrawer) {
  const b = new EscPosBuilder(paperWidthMm);
  b.align(1).bold(true).size(1, 2).line('RASAVA TEST PRINT').resetStyle().align(1);
  b.line(printerName);
  b.line(`Width: ${paperWidthMm}mm (${b.width} cols)`);
  if (Array.isArray(stationCodes) && stationCodes.length > 0) {
    b.line(`Stations: ${stationCodes.join(', ')}`);
  }
  b.divider('-').line('Printer communication OK!').cut();
  if (openDrawer) b.drawerPulse();
  return { text: `RASAVA TEST PRINT — ${printerName} (${paperWidthMm}mm)`, bytes: b.finish() };
}

module.exports = {
  EscPosBuilder,
  sanitizeThermal,
  formatRs,
  formatQtyPlain,
  buildUpiIntentUri,
  formatKotEscpos,
  formatInvoiceEscpos,
  formatEstimateEscpos,
  formatZReportEscpos,
  formatTestSlip,
};
