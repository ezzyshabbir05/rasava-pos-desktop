/// Canonical POS permission codes — must stay aligned with `backend/src/auth/permissions.rs`
/// and `pos-desktop/src/lib/permissions.ts`.
pub const ALL_PERMISSION_CODES: &[&str] = &[
    "pos.order",
    "pos.settle",
    "pos.reprint",
    "pos.reopen",
    "pos.discount",
    "pos.waive_charge",
    "pos.comp",
    "pos.void_item",
    "pos.cancel_bill",
    "pos.refund",
    "kds.manage",
    "customers.manage",
    "reservations.manage",
    "menu.manage",
    "inventory.manage",
    "reports.view",
    "settings.manage",
];

pub fn is_valid_permission(code: &str) -> bool {
    ALL_PERMISSION_CODES.contains(&code)
}
