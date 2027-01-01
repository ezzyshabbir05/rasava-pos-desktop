'use strict';

const attachOutboxMethods = require('./outbox.cjs');
const attachCrmMethods = require('./crm.cjs');
const attachOrderMethods = require('./orders.cjs');
const attachBillingMethods = require('./billing.cjs');

module.exports = function attachPosMethods(LocalDb) {
  attachOutboxMethods(LocalDb);
  attachCrmMethods(LocalDb);
  attachOrderMethods(LocalDb);
  attachBillingMethods(LocalDb);

  LocalDb.prototype.posOverviewState = function posOverviewState() {
    let orders = [];
    try {
      orders = this.conn.prepare(`
        SELECT o.id, o.order_number, o.order_channel_code, o.table_id, o.table_code, o.customer_id,
               o.guest_name, o.guest_phone, o.status, o.parent_order_id, o.discount_minor, o.created_at, o.updated_at,
               COALESCE((SELECT SUM(CASE WHEN oi.is_complimentary = 0 AND oi.kitchen_status != 'VOID'
                           THEN (oi.unit_price_minor * oi.quantity_thousandths + 500) / 1000 ELSE 0 END)
                         FROM order_items oi WHERE oi.order_id = o.id), 0) AS subtotal_minor,
               (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id AND oi.kitchen_status = 'STAGED') AS staged_count,
               (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id AND oi.kitchen_status IN ('PENDING', 'PREPARING')) AS cooking_count,
               (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id AND oi.kitchen_status = 'READY') AS ready_count,
               (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id AND oi.kitchen_status = 'SERVED') AS served_count
        FROM orders o
        ORDER BY o.updated_at DESC
        LIMIT 200
      `).all();
    } catch {
      return { orders: [], table_sessions: [], running_kots_count: 0, outbox: attachOutboxMethods.outboxStatsInner(this.conn) };
    }

    const kotRow = this.conn.prepare(
      "SELECT COUNT(*) AS c FROM kitchen_order_tickets WHERE kot_type != 'VOID' AND kitchen_status IN ('PENDING', 'PREPARING', 'READY')",
    ).get();
    const table_sessions = attachOrderMethods.listTableSessionsTx(this.conn);

    return {
      orders,
      table_sessions,
      running_kots_count: kotRow ? Number(kotRow.c) || 0 : 0,
      outbox: attachOutboxMethods.outboxStatsInner(this.conn),
    };
  };
};
