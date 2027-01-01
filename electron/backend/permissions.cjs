'use strict';

/**
 * Canonical POS permission codes — must stay aligned with `backend/src/lib/permissions.ts`
 * and `pos-desktop/src/lib/permissions.ts`.
 */
const ALL_PERMISSION_CODES = [
  'pos.order',
  'pos.settle',
  'pos.reprint',
  'pos.reopen',
  'pos.discount',
  'pos.waive_charge',
  'pos.comp',
  'pos.void_item',
  'pos.cancel_bill',
  'pos.refund',
  'kds.manage',
  'customers.manage',
  'reservations.manage',
  'menu.manage',
  'inventory.manage',
  'reports.view',
  'settings.manage',
];

const PERMISSION_SET = new Set(ALL_PERMISSION_CODES);

function isValidPermission(code) {
  return PERMISSION_SET.has(String(code || ''));
}

module.exports = { ALL_PERMISSION_CODES, isValidPermission };
