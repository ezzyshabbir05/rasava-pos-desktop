'use strict';

const { jsonErr, mapDomainErr } = require('../error.cjs');
const { unixNow } = require('../utils.cjs');

function requireStaffSession(headers, state, nowTs = unixNow()) {
  const raw = headers['x-staff-token'] ? String(headers['x-staff-token']) : '';
  const actor = state.db.authenticateStaffToken(raw, nowTs);
  if (!actor) {
    return {
      error: jsonErr(401, 'STAFF_SESSION_REQUIRED', 'Sign in with a crew member account to continue.'),
    };
  }
  return { actor };
}

function requirePerm(actor, perm) {
  if (actor.hasPermission(perm)) return null;
  return jsonErr(403, 'PERMISSION_DENIED', `Your role does not have permission (${perm}) for this action.`);
}

function requireAnyPerm(actor, perms) {
  if (actor.hasAnyPermission(perms)) return null;
  return jsonErr(403, 'PERMISSION_DENIED', `Your role does not have permission (${perms.join(' or ')}) for this action.`);
}

function requirePermOrCap(actor, perm, amountMinor, bps) {
  if (!actor.hasPermission(perm)) {
    return jsonErr(
      403,
      'PERMISSION_DENIED',
      `Your role does not have permission (${perm}). Ask a manager to switch operator and perform this action.`,
    );
  }
  if (!actor.is_owner_role) {
    if (amountMinor !== null && amountMinor !== undefined && amountMinor > actor.max_void_minor) {
      return jsonErr(
        403,
        'LIMIT_EXCEEDED',
        'This amount exceeds your void limit. Ask a manager to switch operator and perform this action.',
      );
    }
    if (bps !== null && bps !== undefined && bps > actor.max_discount_bps) {
      return jsonErr(
        403,
        'LIMIT_EXCEEDED',
        'This discount exceeds your limit. Ask a manager to switch operator and perform this action.',
      );
    }
  }
  return null;
}

function badReq(err) {
  return mapDomainErr('POS_ACTION_FAILED', err);
}

function runAction(fn, emitEvent = null, state = null) {
  try {
    const data = fn();
    if (emitEvent && state) state.emitLocal(emitEvent);
    return { status: 200, body: data };
  } catch (err) {
    return badReq(err);
  }
}

function normalizeTenders(list) {
  return (Array.isArray(list) ? list : []).map((t) => ({
    tender_type: String(t?.tender_type || ''),
    amount_minor: Math.trunc(Number(t?.amount_minor) || 0),
    tendered_minor: t?.tendered_minor !== undefined && t?.tendered_minor !== null ? Math.trunc(Number(t.tendered_minor)) : null,
    tip_minor: Math.trunc(Number(t?.tip_minor) || 0),
    psp_ref: t?.psp_ref ?? null,
    customer_id: t?.customer_id ?? null,
  }));
}

function localPosState(state, headers) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  return { status: 200, body: state.db.posOverviewState() };
}

function localSeatTable(state, headers, tableId, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'pos.order');
  if (perm) return perm;
  const waiter = req?.waiter_name && String(req.waiter_name).trim() ? String(req.waiter_name).trim() : auth.actor.name;
  return runAction(() => state.db.seatTable({
    table_id: tableId,
    customer_id: req?.customer_id ?? null,
    guest_name: req?.guest_name || '',
    guest_phone: req?.guest_phone || '',
    party_size: req?.party_size ?? 2,
    waiter_name: waiter,
    notes: req?.notes || '',
    now_ts: nowTs,
  }), 'POS_UPDATED', state);
}

function localReleaseTable(state, headers, tableId) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'pos.order');
  if (perm) return perm;
  return runAction(() => {
    state.db.releaseTable(tableId);
    return { ok: true };
  }, 'POS_UPDATED', state);
}

function localMoveTableSession(state, headers, tableId, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'pos.order');
  if (perm) return perm;
  return runAction(() => {
    state.db.moveTableSession(tableId, req?.target_table_id, nowTs);
    return { ok: true };
  }, 'POS_UPDATED', state);
}

function localCreateOrder(state, headers, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'pos.order');
  if (perm) return perm;
  return runAction(() => state.db.createOrGetOrder({
    order_channel_code: req?.order_channel_code || 'DINE_IN',
    table_id: req?.table_id ?? null,
    customer_id: req?.customer_id ?? null,
    guest_name: req?.guest_name || '',
    guest_phone: req?.guest_phone || '',
    delivery_address: req?.delivery_address || '',
    hold: Boolean(req?.hold),
    actor_name: auth.actor.displayLabel(),
    now_ts: nowTs,
  }), 'POS_UPDATED', state);
}

function localGetOrder(state, headers, id) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  return runAction(() => state.db.getOrderDetail(id));
}

function localAddOrderItem(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'pos.order');
  if (perm) return perm;
  return runAction(() => state.db.addOrderItem({
    order_id: id,
    item_id: req?.item_id,
    variation_id: req?.variation_id ?? null,
    open_price_minor: req?.open_price_minor ?? null,
    quantity_thousandths: req?.quantity_thousandths ?? 1000,
    modifiers: Array.isArray(req?.modifiers) ? req.modifiers : [],
    note: req?.note || '',
    now_ts: nowTs,
  }), 'POS_UPDATED', state);
}

function localUpdateStagedItem(state, headers, orderId, itemId, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'pos.order');
  if (perm) return perm;
  return runAction(
    () => state.db.updateStagedItem(orderId, itemId, Number(req?.quantity_thousandths) || 0, req?.note, nowTs),
    'POS_UPDATED',
    state,
  );
}

function localFireKot(state, headers, id) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'pos.order');
  if (perm) return perm;
  return runAction(() => state.db.fireKot(id, auth.actor.displayLabel(), nowTs), 'POS_UPDATED', state);
}

function localVoidItem(state, headers, orderId, itemId, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const cancelQty = Math.trunc(Number(req?.cancel_qty_th) || 0);
  if (cancelQty <= 0) return jsonErr(400, 'INVALID_QUANTITY', 'Void quantity must be greater than zero.');
  if (!req?.reason || !String(req.reason).trim()) {
    return jsonErr(400, 'REASON_REQUIRED', 'Enter a reason before voiding this item.');
  }
  const voidAmountMinor = state.db.orderItemVoidAmountMinor(orderId, itemId, cancelQty);
  if (voidAmountMinor === null) return jsonErr(404, 'ITEM_NOT_FOUND', 'Order item not found.');
  const denied = requirePermOrCap(auth.actor, 'pos.void_item', voidAmountMinor, null);
  if (denied) return denied;
  return runAction(() => state.db.voidFiredItem({
    order_id: orderId,
    order_item_id: itemId,
    cancel_qty_th: cancelQty,
    reason: String(req.reason),
    actor_name: auth.actor.displayLabel(),
    approved_by_name: null,
    now_ts: nowTs,
  }), 'POS_UPDATED', state);
}

function localCompItem(state, headers, orderId, itemId, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const denied = requirePermOrCap(auth.actor, 'pos.comp', null, null);
  if (denied) return denied;
  return runAction(() => state.db.toggleItemComp({
    order_id: orderId,
    order_item_id: itemId,
    is_complimentary: Boolean(req?.is_complimentary),
    reason: req?.reason || '',
    actor_name: auth.actor.displayLabel(),
    approved_by_name: null,
    now_ts: nowTs,
  }), 'POS_UPDATED', state);
}

function localDiscount(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const discountMinor = Math.trunc(Number(req?.discount_minor) || 0);
  const subtotal = state.db.orderSubtotalMinor(id);
  if (discountMinor < 0 || (subtotal > 0 && discountMinor > subtotal) || (subtotal === 0 && discountMinor > 0)) {
    return jsonErr(400, 'INVALID_DISCOUNT', 'Discount must be between ₹0 and the order subtotal.');
  }
  if (discountMinor === 0) {
    const p = requireAnyPerm(auth.actor, ['pos.discount', 'pos.settle']);
    if (p) return p;
  } else {
    const requestedBps = Math.min(10000, Math.trunc((discountMinor * 10000) / subtotal));
    const denied = requirePermOrCap(auth.actor, 'pos.discount', null, requestedBps);
    if (denied) return denied;
  }
  return runAction(
    () => state.db.applyOrderDiscount(id, discountMinor, auth.actor.displayLabel(), null, nowTs),
    'POS_UPDATED',
    state,
  );
}

function localGuest(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'pos.order');
  if (perm) return perm;
  return runAction(() => state.db.updateOrderGuest({
    order_id: id,
    customer_id: req?.customer_id ?? null,
    guest_name: req?.guest_name || '',
    guest_phone: req?.guest_phone || '',
    delivery_address: req?.delivery_address || '',
    notes: req?.notes || '',
    now_ts: nowTs,
  }), 'POS_UPDATED', state);
}

function localHold(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'pos.order');
  if (perm) return perm;
  return runAction(() => state.db.setOrderHold(id, Boolean(req?.hold), nowTs), 'POS_UPDATED', state);
}

function localMoveTable(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'pos.order');
  if (perm) return perm;
  return runAction(
    () => state.db.moveOrderTable(id, req?.target_table_id, auth.actor.displayLabel(), nowTs),
    'POS_UPDATED',
    state,
  );
}

function localReopenOrder(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const denied = requirePermOrCap(auth.actor, 'pos.reopen', null, null);
  if (denied) return denied;
  const reason = req?.reason && String(req.reason).trim() ? String(req.reason).trim() : 'Reopened order';
  return runAction(
    () => state.db.reopenOrder(id, reason, auth.actor.displayLabel(), null, nowTs),
    'POS_UPDATED',
    state,
  );
}

function localSplitOrderItems(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'pos.order');
  if (perm) return perm;
  return runAction(
    () => state.db.splitOrderItems(id, Array.isArray(req?.items) ? req.items : [], auth.actor.displayLabel(), nowTs),
    'POS_UPDATED',
    state,
  );
}

function localPreviewEstimate(state, headers, id) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requireAnyPerm(auth.actor, ['pos.order', 'pos.settle']);
  if (perm) return perm;
  return runAction(() => state.db.previewEstimate(id, nowTs));
}

function localPrintEstimate(state, headers, id) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requireAnyPerm(auth.actor, ['pos.order', 'pos.settle']);
  if (perm) return perm;
  return runAction(() => state.db.printEstimateThermal(id, auth.actor.displayLabel(), nowTs), 'POS_UPDATED', state);
}

function localUpdateCheckCharges(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  if (req?.action === 'toggle_outlet_charge') {
    if (!req.applied) {
      const denied = requirePermOrCap(auth.actor, 'pos.waive_charge', null, null);
      if (denied) return denied;
    } else {
      const p = requireAnyPerm(auth.actor, ['pos.order', 'pos.settle']);
      if (p) return p;
    }
  } else if (req?.action === 'set_packing_waived') {
    if (req.waived) {
      const denied = requirePermOrCap(auth.actor, 'pos.waive_charge', null, null);
      if (denied) return denied;
    } else {
      const p = requireAnyPerm(auth.actor, ['pos.order', 'pos.settle']);
      if (p) return p;
    }
  } else if (req?.action === 'add_manual_charge') {
    const p = requireAnyPerm(auth.actor, ['pos.order', 'pos.settle']);
    if (p) return p;
  } else if (req?.action === 'remove_manual_charge') {
    const denied = requirePermOrCap(auth.actor, 'pos.waive_charge', null, null);
    if (denied) return denied;
  } else {
    return jsonErr(400, 'INVALID_ACTION', 'Unknown check charge action.');
  }
  return runAction(
    () => state.db.updateCheckCharges(id, req, auth.actor.displayLabel(), null, nowTs),
    'POS_UPDATED',
    state,
  );
}

function localGenerateBill(state, headers, id) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'pos.settle');
  if (perm) return perm;
  return runAction(() => state.db.generateBill(id, auth.actor.displayLabel(), nowTs), 'POS_UPDATED', state);
}

function localBillAndSettleOrder(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'pos.settle');
  if (perm) return perm;
  return runAction(() => state.db.billAndSettleOrder(
    id,
    req?.customer_id ?? null,
    req?.supply_type || 'B2C',
    req?.buyer_gstin ?? null,
    normalizeTenders(req?.tenders),
    auth.actor.displayLabel(),
    nowTs,
  ), 'POS_UPDATED', state);
}

function localListKots(state, headers, query) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  return { status: 200, body: { kitchen_order_tickets: state.db.listKots(query?.station || null) } };
}

function localReprintKot(state, headers, id) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'kds.manage');
  if (perm) return perm;
  return runAction(() => state.db.reprintKot(id, auth.actor.displayLabel(), nowTs), 'PRINT_QUEUE_UPDATED', state);
}

function localUpdateKotStatus(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'kds.manage');
  if (perm) return perm;
  return runAction(() => state.db.updateKotStatus(id, req?.status, nowTs), 'POS_UPDATED', state);
}

function localListInvoices(state, headers) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  return { status: 200, body: { invoices: state.db.listInvoices() } };
}

function localSettleInvoice(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'pos.settle');
  if (perm) return perm;
  return runAction(() => state.db.settleInvoice({
    invoice_id: id,
    customer_id: req?.customer_id ?? null,
    supply_type: req?.supply_type || 'B2C',
    buyer_gstin: req?.buyer_gstin ?? null,
    tenders: normalizeTenders(req?.tenders),
    actor_name: auth.actor.displayLabel(),
    now_ts: nowTs,
  }), 'POS_UPDATED', state);
}

function localChangeInvoiceTender(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const denied = requirePermOrCap(auth.actor, 'pos.reopen', null, null);
  if (denied) return denied;
  return runAction(() => state.db.changeInvoiceTender(
    id, req?.payment_id, req?.new_tender_type, req?.psp_ref ?? null,
    req?.reason || '', auth.actor.displayLabel(), null, nowTs,
  ), 'POS_UPDATED', state);
}

function localReprintInvoice(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const alreadyPrinted = state.db.invoiceHasBeenPrinted(id);
  if (alreadyPrinted === null) return jsonErr(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
  if (!(!alreadyPrinted && auth.actor.hasPermission('pos.settle'))) {
    const denied = requirePermOrCap(auth.actor, 'pos.reprint', null, null);
    if (denied) return denied;
  }
  return runAction(
    () => state.db.incrementInvoiceReprint(id, auth.actor.displayLabel(), null, nowTs),
    'POS_UPDATED',
    state,
  );
}

function localCancelInvoice(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  if (!req?.reason || String(req.reason).trim().length < 2) {
    return jsonErr(400, 'REASON_REQUIRED', 'Enter a reason before cancelling this invoice.');
  }
  const denied = requirePermOrCap(auth.actor, 'pos.cancel_bill', null, null);
  if (denied) return denied;
  return runAction(
    () => state.db.cancelInvoice(id, String(req.reason), auth.actor.displayLabel(), null, nowTs),
    'POS_UPDATED',
    state,
  );
}

function localMergeOrder(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'pos.order');
  if (perm) return perm;
  return runAction(
    () => state.db.mergeOrders(id, req?.target_order_id, auth.actor.displayLabel(), nowTs),
    'POS_UPDATED',
    state,
  );
}

function localTransferOrderItems(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'pos.order');
  if (perm) return perm;
  return runAction(() => state.db.transferOrderItems(
    id, req?.target_order_id ?? null, req?.target_table_id ?? null,
    Array.isArray(req?.items) ? req.items : [], auth.actor.displayLabel(), nowTs,
  ), 'POS_UPDATED', state);
}

function localRefundInvoice(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const amt = Math.trunc(Number(req?.refund_amount_minor) || 0);
  if (amt <= 0) return jsonErr(400, 'INVALID_AMOUNT', 'Refund amount must be greater than zero.');
  if (!req?.reason || String(req.reason).trim().length < 2) {
    return jsonErr(400, 'REASON_REQUIRED', 'Enter a reason before issuing a refund.');
  }
  const denied = requirePermOrCap(auth.actor, 'pos.refund', null, null);
  if (denied) return denied;
  return runAction(() => state.db.issueCreditNoteRefund(
    id, amt, req?.refund_items ?? null, req?.tender_type || 'CASH', String(req.reason),
    auth.actor.displayLabel(), null,
    Array.isArray(req?.restock_order_item_ids) ? req.restock_order_item_ids : [],
    Array.isArray(req?.waste_order_item_ids) ? req.waste_order_item_ids : [],
    req?.is_tax_reversal !== false,
    nowTs,
  ), 'POS_UPDATED', state);
}

function localPrintInvoiceThermal(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requireAnyPerm(auth.actor, ['pos.settle', 'pos.reprint']);
  if (perm) return perm;
  return runAction(() => state.db.printInvoiceThermal(id, Boolean(req?.open_drawer), nowTs), 'PRINT_QUEUE_UPDATED', state);
}

function localListCustomers(state, headers) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  return { status: 200, body: { customers: state.db.listCustomers() } };
}

function localUpsertCustomer(state, headers, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'customers.manage');
  if (perm) return perm;
  return runAction(() => state.db.upsertCustomer({ ...req, now_ts: nowTs }), 'POS_UPDATED', state);
}

function localCustomerLedger(state, headers, id) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  return { status: 200, body: { entries: state.db.getCustomerLedger(id) } };
}

function localCustomerPayment(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'customers.manage');
  if (perm) return perm;
  return runAction(
    () => state.db.addCustomerPayment(id, Math.trunc(Number(req?.amount_minor) || 0), req?.notes || '', auth.actor.displayLabel(), nowTs),
    'POS_UPDATED',
    state,
  );
}

function localListReservations(state, headers) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  return { status: 200, body: { reservations: state.db.listReservations() } };
}

function localUpsertReservation(state, headers, req) {
  const now = unixNow();
  const auth = requireStaffSession(headers, state, now);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'reservations.manage');
  if (perm) return perm;
  return runAction(() => state.db.upsertReservation({
    id: req?.id ?? null,
    guest_name: req?.guest_name || '',
    guest_phone: req?.guest_phone || '',
    party_size: req?.party_size ?? 2,
    reserved_for_or_wait: req?.reserved_for ?? (now + 1800),
    table_id: req?.table_id ?? null,
    status: req?.status ?? null,
    notes: req?.notes || '',
    now_ts: now,
  }), 'POS_UPDATED', state);
}

function localReservationStatus(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'reservations.manage');
  if (perm) return perm;
  return runAction(
    () => state.db.updateReservationStatus(id, req?.status, req?.table_id ?? null, nowTs),
    'POS_UPDATED',
    state,
  );
}

function localListWaitlist(state, headers) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  return { status: 200, body: { waitlist: state.db.listWaitlist() } };
}

function localUpsertWaitlist(state, headers, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'reservations.manage');
  if (perm) return perm;
  return runAction(() => state.db.upsertWaitlist({
    id: req?.id ?? null,
    guest_name: req?.guest_name || '',
    guest_phone: req?.guest_phone || '',
    party_size: req?.party_size ?? 2,
    reserved_for_or_wait: req?.quoted_wait_minutes ?? 15,
    table_id: req?.table_id ?? null,
    status: req?.status ?? null,
    notes: req?.notes || '',
    now_ts: nowTs,
  }), 'POS_UPDATED', state);
}

function localWaitlistStatus(state, headers, id, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'reservations.manage');
  if (perm) return perm;
  return runAction(
    () => state.db.updateWaitlistStatus(id, req?.status, req?.table_id ?? null, nowTs),
    'POS_UPDATED',
    state,
  );
}

function localOutbox(state, headers) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'settings.manage');
  if (perm) return perm;
  return {
    status: 200,
    body: { stats: state.db.outboxStats(), entries: state.db.listOutboxEntries(100) },
  };
}

async function localOutboxFlush(state, headers) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'settings.manage');
  if (perm) return perm;
  const { flushSyncOutbox } = require('./sync.cjs');
  await flushSyncOutbox(state);
  return {
    status: 200,
    body: { stats: state.db.outboxStats(), entries: state.db.listOutboxEntries(100) },
  };
}

module.exports = {
  requireStaffSession,
  requirePerm,
  requireAnyPerm,
  localPosState,
  localSeatTable,
  localReleaseTable,
  localMoveTableSession,
  localCreateOrder,
  localGetOrder,
  localAddOrderItem,
  localUpdateStagedItem,
  localFireKot,
  localVoidItem,
  localCompItem,
  localDiscount,
  localGuest,
  localHold,
  localMoveTable,
  localReopenOrder,
  localSplitOrderItems,
  localPreviewEstimate,
  localPrintEstimate,
  localUpdateCheckCharges,
  localGenerateBill,
  localBillAndSettleOrder,
  localListKots,
  localReprintKot,
  localUpdateKotStatus,
  localListInvoices,
  localSettleInvoice,
  localChangeInvoiceTender,
  localReprintInvoice,
  localCancelInvoice,
  localMergeOrder,
  localTransferOrderItems,
  localRefundInvoice,
  localPrintInvoiceThermal,
  localListCustomers,
  localUpsertCustomer,
  localCustomerLedger,
  localCustomerPayment,
  localListReservations,
  localUpsertReservation,
  localReservationStatus,
  localListWaitlist,
  localUpsertWaitlist,
  localWaitlistStatus,
  localOutbox,
  localOutboxFlush,
};
