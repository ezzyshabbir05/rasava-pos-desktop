use anyhow::{anyhow, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::{enqueue_outbox_tx, ist_business_date, new_uuid, sha256_hex, LocalDb};

pub struct UpsertPrinterInput<'a> {
    pub id: Option<&'a str>,
    pub name: &'a str,
    pub connection_type: &'a str,
    pub address: &'a str,
    pub port: i64,
    pub paper_width_mm: i64,
    pub fallback_printer_id: Option<&'a str>,
    pub opens_cash_drawer: bool,
    pub print_roles: &'a [String],
    pub station_codes: &'a [String],
    pub copies: i64,
    pub is_active: bool,
}

#[derive(Debug, Clone)]
pub struct PrinterRecord {
    pub id: String,
    pub name: String,
    pub connection_type: String,
    pub address: String,
    pub port: u16,
    pub paper_width_mm: i64,
    pub fallback_printer_id: Option<String>,
    pub opens_cash_drawer: bool,
    pub print_roles: Vec<String>,
    pub station_codes: Vec<String>,
    pub copies: i64,
}

#[derive(Debug, Clone)]
pub struct PrintJobRecord {
    pub id: String,
    pub job_type: String,
    pub printer_id: Option<String>,
    pub payload_text: String,
    pub raw_bytes_b64: Option<String>,
}

fn sum_cash_events(events: &[Value]) -> i64 {
    events
        .iter()
        .map(|ev| {
            let amt = ev.get("amount_minor").and_then(|v| v.as_i64()).unwrap_or(0);
            if ev.get("kind").and_then(|v| v.as_str()) == Some("OUT") {
                -amt
            } else {
                amt
            }
        })
        .sum()
}

fn compute_tender_breakdown(conn: &Connection, since_ts: i64) -> (Value, i64) {
    let mut map = serde_json::Map::new();
    let mut cash_sales = 0i64;
    if let Ok(mut stmt) = conn.prepare(
        "SELECT tender_type, SUM(CASE WHEN payment_type = 'REFUND' THEN -amount_minor ELSE amount_minor END) FROM payments WHERE created_at >= ?1 GROUP BY tender_type",
    ) && let Ok(rows) = stmt.query_map(params![since_ts], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
    }) {
        for r in rows.filter_map(|x| x.ok()) {
            if r.0.eq_ignore_ascii_case("CASH") {
                cash_sales += r.1;
            }
            map.insert(r.0, json!(r.1));
        }
    }
    (Value::Object(map), cash_sales)
}

impl LocalDb {
    // =====================================================================
    // Cash Shifts (X-Report) & Day-End Z-Report
    // =====================================================================
    pub fn open_shift(&self, opening_cash_minor: i64, actor_name: &str, now_ts: i64) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let existing: Option<String> = tx
            .query_row("SELECT id FROM cash_shifts WHERE status = 'OPEN' LIMIT 1", [], |r| r.get(0))
            .optional()?;
        if existing.is_some() {
            return Err(anyhow!("A cash shift is already open. Close it before opening a new one."));
        }
        let id = new_uuid();
        let opening = opening_cash_minor.max(0);
        tx.execute(
            "INSERT INTO cash_shifts (id, opened_by_name, opening_cash_minor, cash_events, status, opened_at) VALUES (?1, ?2, ?3, '[]', 'OPEN', ?4)",
            params![id, actor_name, opening, now_ts],
        )?;
        let out = json!({
            "id": id,
            "opened_by_name": actor_name,
            "opening_cash_minor": opening,
            "cash_events": [],
            "status": "OPEN",
            "opened_at": now_ts,
        });
        enqueue_outbox_tx(&tx, "SHIFT_RECORD", &out, now_ts)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn add_cash_event(&self, kind: &str, amount_minor: i64, reason: &str, actor_name: &str, now_ts: i64) -> Result<Value> {
        if amount_minor <= 0 {
            return Err(anyhow!("Amount must be greater than zero."));
        }
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let (id, opened_by, opening_cash, raw_events, opened_at): (String, String, i64, String, i64) = tx
            .query_row(
                "SELECT id, opened_by_name, opening_cash_minor, cash_events, opened_at FROM cash_shifts WHERE status = 'OPEN' LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .map_err(|_| anyhow!("No open cash shift."))?;
        let mut events: Vec<Value> = serde_json::from_str(&raw_events).unwrap_or_default();
        events.push(json!({
            "id": new_uuid(),
            "kind": if kind.eq_ignore_ascii_case("OUT") { "OUT" } else { "IN" },
            "amount_minor": amount_minor,
            "reason": reason.trim(),
            "actor_name": actor_name,
            "created_at": now_ts,
        }));
        tx.execute(
            "UPDATE cash_shifts SET cash_events = ?2 WHERE id = ?1",
            params![id, Value::Array(events.clone()).to_string()],
        )?;
        enqueue_outbox_tx(
            &tx,
            "SHIFT_RECORD",
            &json!({
                "id": id,
                "opened_by_name": opened_by,
                "opening_cash_minor": opening_cash,
                "cash_events": events,
                "status": "OPEN",
                "opened_at": opened_at,
            }),
            now_ts,
        )?;
        tx.commit()?;
        drop(conn);
        Ok(self.current_shift_x_report())
    }

    pub fn current_shift_x_report(&self) -> Value {
        let conn = self.conn();
        let row: Option<(String, String, i64, String, i64)> = conn
            .query_row(
                "SELECT id, opened_by_name, opening_cash_minor, cash_events, opened_at FROM cash_shifts WHERE status = 'OPEN' ORDER BY opened_at DESC LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()
            .ok()
            .flatten();

        let Some((id, opened_by, opening_cash, raw_events, opened_at)) = row else {
            return json!({ "open_shift": null });
        };
        let events: Vec<Value> = serde_json::from_str(&raw_events).unwrap_or_default();
        let net_events = sum_cash_events(&events);
        let (tenders, cash_sales) = compute_tender_breakdown(&conn, opened_at);
        let (bill_count, total_sales, tax_total, disc_total): (i64, i64, i64, i64) = conn
            .query_row(
                r#"
                SELECT
                  COALESCE(SUM(CASE WHEN invoice_type != 'CREDIT_NOTE' THEN 1 ELSE 0 END), 0),
                  COALESCE(SUM(CASE WHEN invoice_type = 'CREDIT_NOTE' THEN -grand_total_minor ELSE grand_total_minor END), 0),
                  COALESCE(SUM(CASE WHEN invoice_type = 'CREDIT_NOTE' THEN -tax_minor ELSE tax_minor END), 0),
                  COALESCE(SUM(CASE WHEN invoice_type = 'CREDIT_NOTE' THEN -discount_minor ELSE discount_minor END), 0)
                FROM invoices
                WHERE status != 'CANCELLED' AND created_at >= ?1
                "#,
                params![opened_at],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap_or((0, 0, 0, 0));

        json!({
            "open_shift": {
                "id": id,
                "opened_by_name": opened_by,
                "opening_cash_minor": opening_cash,
                "cash_events": events,
                "net_cash_events_minor": net_events,
                "cash_sales_minor": cash_sales,
                "expected_cash_minor": opening_cash + cash_sales + net_events,
                "bill_count": bill_count,
                "total_sales_minor": total_sales,
                "tax_total_minor": tax_total,
                "discount_total_minor": disc_total,
                "tender_breakdown": tenders,
                "opened_at": opened_at,
                "status": "OPEN",
            }
        })
    }

    pub fn close_shift(&self, counted_cash_minor: i64, actor_name: &str, now_ts: i64) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let (id, opened_by, opening_cash, raw_events, opened_at): (String, String, i64, String, i64) = tx
            .query_row(
                "SELECT id, opened_by_name, opening_cash_minor, cash_events, opened_at FROM cash_shifts WHERE status = 'OPEN' LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .map_err(|_| anyhow!("No open cash shift to close."))?;
        let events: Vec<Value> = serde_json::from_str(&raw_events).unwrap_or_default();
        let net_events = sum_cash_events(&events);
        let (_, cash_sales) = compute_tender_breakdown(&tx, opened_at);
        let expected = opening_cash + cash_sales + net_events;
        let counted = counted_cash_minor.max(0);
        let variance = counted - expected;

        tx.execute(
            "UPDATE cash_shifts SET closed_by_name = ?2, expected_cash_minor = ?3, counted_cash_minor = ?4, variance_minor = ?5, status = 'CLOSED', closed_at = ?6 WHERE id = ?1",
            params![id, actor_name, expected, counted, variance, now_ts],
        )?;
        let out = json!({
            "id": id,
            "opened_by_name": opened_by,
            "closed_by_name": actor_name,
            "opening_cash_minor": opening_cash,
            "cash_events": events,
            "expected_cash_minor": expected,
            "counted_cash_minor": counted,
            "variance_minor": variance,
            "status": "CLOSED",
            "opened_at": opened_at,
            "closed_at": now_ts,
        });
        enqueue_outbox_tx(&tx, "SHIFT_RECORD", &out, now_ts)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn generate_day_end_z_report(
        &self,
        cash_denominations: &Value,
        counted_cash_minor: i64,
        actor_name: &str,
        now_ts: i64,
    ) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        let last_z_ts: i64 = tx
            .query_row("SELECT COALESCE(MAX(created_at), 0) FROM day_end_reports", [], |r| r.get(0))
            .unwrap_or(0);

        // Hard-block closing Day-End Z-Report while unpaid/partial invoices exist (they hold GST seq numbers).
        let unsettled_bills: i64 = tx.query_row(
            "SELECT COUNT(*) FROM invoices WHERE status IN ('UNPAID', 'PARTIAL') AND invoice_type != 'CREDIT_NOTE' AND created_at >= ?1",
            params![last_z_ts],
            |r| r.get(0),
        )?;
        if unsettled_bills > 0 {
            return Err(anyhow!(
                "Settle or cancel {unsettled_bills} unpaid tax invoice(s) before Fiscal Day-Close (Z-Close)."
            ));
        }

        let (bill_count, bill_min, bill_max, grand_sum, tax_sum, disc_sum): (
            i64,
            Option<String>,
            Option<String>,
            i64,
            i64,
            i64,
        ) = tx.query_row(
            r#"
            SELECT
              COALESCE(SUM(CASE WHEN invoice_type != 'CREDIT_NOTE' THEN 1 ELSE 0 END), 0),
              MIN(CASE WHEN invoice_type != 'CREDIT_NOTE' THEN invoice_number ELSE NULL END),
              MAX(CASE WHEN invoice_type != 'CREDIT_NOTE' THEN invoice_number ELSE NULL END),
              COALESCE(SUM(CASE WHEN invoice_type = 'CREDIT_NOTE' THEN -grand_total_minor ELSE grand_total_minor END), 0),
              COALESCE(SUM(CASE WHEN invoice_type = 'CREDIT_NOTE' THEN -tax_minor ELSE tax_minor END), 0),
              COALESCE(SUM(CASE WHEN invoice_type = 'CREDIT_NOTE' THEN -discount_minor ELSE discount_minor END), 0)
            FROM invoices
            WHERE status != 'CANCELLED' AND created_at >= ?1
            "#,
            params![last_z_ts],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )?;

        let (tenders, cash_sales) = compute_tender_breakdown(&tx, last_z_ts);
        // Include opening float + net petty cash events from shifts opened after the last Z-Report.
        let mut shift_float_and_events = 0i64;
        if let Ok(mut stmt) = tx.prepare(
            "SELECT opening_cash_minor, cash_events FROM cash_shifts WHERE opened_at > ?1",
        ) && let Ok(rows) = stmt.query_map(params![last_z_ts], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        }) {
            for (opening, raw) in rows.filter_map(|x| x.ok()) {
                let events: Vec<Value> = serde_json::from_str(&raw).unwrap_or_default();
                shift_float_and_events += opening + sum_cash_events(&events);
            }
        }
        let expected_cash = shift_float_and_events + cash_sales;
        let counted = counted_cash_minor.max(0);
        let variance = counted - expected_cash;
        let cutoff_hour: i64 = tx
            .query_row("SELECT day_cutoff_hour FROM outlet_snapshot LIMIT 1", [], |r| r.get(0))
            .unwrap_or(4);
        let business_date = ist_business_date(now_ts - cutoff_hour.clamp(0, 12) * 3600);
        let id = new_uuid();

        tx.execute(
            r#"
            INSERT INTO day_end_reports
              (id, business_date, bill_count, bill_seq_min, bill_seq_max, grand_total_sum_minor,
               tax_total_minor, discount_total_minor, tender_breakdown, cash_denominations,
               expected_cash_minor, counted_cash_minor, variance_minor, closed_by_name, created_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
            "#,
            params![
                id, business_date, bill_count, bill_min, bill_max, grand_sum, tax_sum, disc_sum,
                tenders.to_string(), cash_denominations.to_string(), expected_cash, counted,
                variance, actor_name, now_ts,
            ],
        )?;

        let out = json!({
            "id": id,
            "business_date": business_date,
            "bill_count": bill_count,
            "bill_seq_min": bill_min,
            "bill_seq_max": bill_max,
            "grand_total_sum_minor": grand_sum,
            "tax_total_minor": tax_sum,
            "discount_total_minor": disc_sum,
            "tender_breakdown": tenders,
            "cash_denominations": cash_denominations,
            "expected_cash_minor": expected_cash,
            "counted_cash_minor": counted,
            "variance_minor": variance,
            "closed_by_name": actor_name,
            "created_at": now_ts,
        });
        enqueue_outbox_tx(&tx, "DAY_END_REPORT", &out, now_ts)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn list_day_end_reports(&self) -> Vec<Value> {
        let conn = self.conn();
        conn.prepare(
            "SELECT id, business_date, bill_count, bill_seq_min, bill_seq_max, grand_total_sum_minor, tax_total_minor, discount_total_minor, tender_breakdown, cash_denominations, expected_cash_minor, counted_cash_minor, variance_minor, closed_by_name, created_at FROM day_end_reports ORDER BY created_at DESC LIMIT 60",
        )
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| {
                let tb: String = r.get(8)?;
                let dm: String = r.get(9)?;
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "business_date": r.get::<_, String>(1)?,
                    "bill_count": r.get::<_, i64>(2)?,
                    "bill_seq_min": r.get::<_, Option<String>>(3)?,
                    "bill_seq_max": r.get::<_, Option<String>>(4)?,
                    "grand_total_sum_minor": r.get::<_, i64>(5)?,
                    "tax_total_minor": r.get::<_, i64>(6)?,
                    "discount_total_minor": r.get::<_, i64>(7)?,
                    "tender_breakdown": serde_json::from_str::<Value>(&tb).unwrap_or_else(|_| json!({})),
                    "cash_denominations": serde_json::from_str::<Value>(&dm).unwrap_or_else(|_| json!({})),
                    "expected_cash_minor": r.get::<_, i64>(10)?,
                    "counted_cash_minor": r.get::<_, i64>(11)?,
                    "variance_minor": r.get::<_, i64>(12)?,
                    "closed_by_name": r.get::<_, String>(13)?,
                    "created_at": r.get::<_, i64>(14)?,
                }))
            })
            .ok()
            .map(|rows| rows.filter_map(|x| x.ok()).collect())
        })
        .unwrap_or_default()
    }

    // =====================================================================
    // Printers & Persistent print_jobs Queue (Role + Station Routing)
    // =====================================================================
    pub fn list_printers(&self) -> Vec<Value> {
        let conn = self.conn();
        conn.prepare(
            "SELECT id, name, connection_type, address, port, paper_width_mm, fallback_printer_id, opens_cash_drawer, print_roles, station_codes, copies, is_active FROM printers ORDER BY name ASC",
        )
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| {
                let roles_raw: String = r.get(8)?;
                let stations_raw: String = r.get(9)?;
                let roles: Vec<String> = serde_json::from_str(&roles_raw).unwrap_or_default();
                let stations: Vec<String> = serde_json::from_str(&stations_raw).unwrap_or_default();
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "name": r.get::<_, String>(1)?,
                    "connection_type": r.get::<_, String>(2)?,
                    "address": r.get::<_, String>(3)?,
                    "port": r.get::<_, i64>(4)?,
                    "paper_width_mm": r.get::<_, i64>(5)?,
                    "fallback_printer_id": r.get::<_, Option<String>>(6)?,
                    "opens_cash_drawer": r.get::<_, i64>(7)? != 0,
                    "print_roles": roles,
                    "station_codes": stations,
                    "copies": r.get::<_, i64>(10)?,
                    "is_active": r.get::<_, i64>(11)? != 0,
                }))
            })
            .ok()
            .map(|rows| rows.filter_map(|x| x.ok()).collect())
        })
        .unwrap_or_default()
    }

    pub fn upsert_printer(&self, input: &UpsertPrinterInput<'_>) -> Result<Value> {
        let conn = self.conn();
        let conn_type = input.connection_type.trim().to_ascii_uppercase();
        if !matches!(conn_type.as_str(), "TCP_9100" | "WINDOWS_RAW" | "VIRTUAL") {
            return Err(anyhow!("Unsupported connection_type '{conn_type}'."));
        }
        let id = input.id.map(str::to_string).unwrap_or_else(new_uuid);
        let roles: Vec<String> = if input.print_roles.is_empty() {
            vec!["RECEIPT".into(), "KOT".into(), "VOID_KOT".into(), "Z_REPORT".into()]
        } else {
            input.print_roles.iter().map(|s| s.trim().to_ascii_uppercase()).filter(|s| !s.is_empty()).collect()
        };
        let stations: Vec<String> = input
            .station_codes
            .iter()
            .map(|s| s.trim().to_ascii_uppercase())
            .filter(|s| !s.is_empty())
            .collect();
        let copies = input.copies.clamp(1, 5);
        let width = if input.paper_width_mm <= 58 { 58 } else { 80 };
        conn.execute(
            r#"
            INSERT INTO printers (id, name, connection_type, address, port, paper_width_mm, fallback_printer_id, opens_cash_drawer, print_roles, station_codes, copies, is_active)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
            ON CONFLICT(id) DO UPDATE SET
              name = excluded.name, connection_type = excluded.connection_type, address = excluded.address,
              port = excluded.port, paper_width_mm = excluded.paper_width_mm,
              fallback_printer_id = excluded.fallback_printer_id,
              opens_cash_drawer = excluded.opens_cash_drawer,
              print_roles = excluded.print_roles, station_codes = excluded.station_codes,
              copies = excluded.copies, is_active = excluded.is_active
            "#,
            params![
                id, input.name.trim(), conn_type, input.address.trim(),
                input.port.clamp(1, 65535), width, input.fallback_printer_id,
                i64::from(input.opens_cash_drawer),
                serde_json::to_string(&roles)?,
                serde_json::to_string(&stations)?,
                copies,
                i64::from(input.is_active),
            ],
        )?;
        Ok(json!({
            "id": id, "name": input.name.trim(), "connection_type": conn_type,
            "address": input.address.trim(), "port": input.port.clamp(1, 65535),
            "paper_width_mm": width, "fallback_printer_id": input.fallback_printer_id,
            "opens_cash_drawer": input.opens_cash_drawer,
            "print_roles": roles, "station_codes": stations,
            "copies": copies, "is_active": input.is_active,
        }))
    }

    pub fn delete_printer(&self, id: &str) {
        let conn = self.conn();
        let _ = conn.execute("DELETE FROM printers WHERE id = ?1", params![id]);
    }

    pub fn get_printer(&self, id: &str) -> Option<PrinterRecord> {
        let conn = self.conn();
        conn.query_row(
            "SELECT id, name, connection_type, address, port, paper_width_mm, fallback_printer_id, opens_cash_drawer, print_roles, station_codes, copies FROM printers WHERE id = ?1 AND is_active = 1",
            params![id],
            |r| {
                let roles_raw: String = r.get(8)?;
                let stations_raw: String = r.get(9)?;
                Ok(PrinterRecord {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    connection_type: r.get(2)?,
                    address: r.get(3)?,
                    port: r.get::<_, i64>(4)?.clamp(1, 65535) as u16,
                    paper_width_mm: r.get(5)?,
                    fallback_printer_id: r.get(6)?,
                    opens_cash_drawer: r.get::<_, i64>(7)? != 0,
                    print_roles: serde_json::from_str(&roles_raw).unwrap_or_default(),
                    station_codes: serde_json::from_str(&stations_raw).unwrap_or_default(),
                    copies: r.get::<_, i64>(10)?.clamp(1, 5),
                })
            },
        )
        .ok()
    }

    pub fn enqueue_print_job(&self, job_type: &str, printer_id: Option<&str>, reference_id: Option<&str>, payload_text: &str, now_ts: i64) -> Result<Value> {
        let conn = self.conn();
        enqueue_print_job_raw_tx(&conn, job_type, printer_id, reference_id, payload_text, None, now_ts)
    }

    pub fn enqueue_raw_print_job(
        &self,
        job_type: &str,
        printer_id: Option<&str>,
        reference_id: Option<&str>,
        payload_text: &str,
        raw_bytes: &[u8],
        now_ts: i64,
    ) -> Result<Value> {
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode(raw_bytes);
        let conn = self.conn();
        enqueue_print_job_raw_tx(&conn, job_type, printer_id, reference_id, payload_text, Some(&b64), now_ts)
    }

    pub fn claim_pending_print_jobs(&self, limit: i64) -> Vec<PrintJobRecord> {
        let conn = self.conn();
        let rows: Vec<PrintJobRecord> = conn
            .prepare("SELECT id, job_type, printer_id, payload_text, raw_bytes_b64 FROM print_jobs WHERE status = 'PENDING' ORDER BY created_at ASC LIMIT ?1")
            .ok()
            .and_then(|mut s| {
                s.query_map(params![limit], |r| {
                    Ok(PrintJobRecord {
                        id: r.get(0)?,
                        job_type: r.get(1)?,
                        printer_id: r.get(2)?,
                        payload_text: r.get(3)?,
                        raw_bytes_b64: r.get(4)?,
                    })
                })
                .ok()
                .map(|rs| rs.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();
        for job in &rows {
            let _ = conn.execute("UPDATE print_jobs SET status = 'PRINTING', attempts = attempts + 1 WHERE id = ?1", params![job.id]);
        }
        rows
    }

    pub fn mark_print_job_result(&self, job_id: &str, ok: bool, err: Option<&str>, now_ts: i64) {
        let conn = self.conn();
        if ok {
            let _ = conn.execute(
                "UPDATE print_jobs SET status = 'PRINTED', last_error = NULL, printed_at = ?2 WHERE id = ?1",
                params![job_id, now_ts],
            );
        } else {
            let _ = conn.execute(
                "UPDATE print_jobs SET status = 'FAILED', last_error = ?2 WHERE id = ?1",
                params![job_id, err.unwrap_or("Printer unreachable")],
            );
        }
    }

    pub fn list_print_jobs(&self, limit: i64) -> Vec<Value> {
        let conn = self.conn();
        conn.prepare(
            "SELECT id, job_type, printer_id, reference_id, status, attempts, last_error, created_at, printed_at FROM print_jobs ORDER BY created_at DESC LIMIT ?1",
        )
        .ok()
        .and_then(|mut s| {
            s.query_map(params![limit], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "job_type": r.get::<_, String>(1)?,
                    "printer_id": r.get::<_, Option<String>>(2)?,
                    "reference_id": r.get::<_, Option<String>>(3)?,
                    "status": r.get::<_, String>(4)?,
                    "attempts": r.get::<_, i64>(5)?,
                    "last_error": r.get::<_, Option<String>>(6)?,
                    "created_at": r.get::<_, i64>(7)?,
                    "printed_at": r.get::<_, Option<i64>>(8)?,
                }))
            })
            .ok()
            .map(|rows| rows.filter_map(|x| x.ok()).collect())
        })
        .unwrap_or_default()
    }

    pub fn failed_print_jobs_count(&self) -> i64 {
        let conn = self.conn();
        conn.query_row("SELECT COUNT(*) FROM print_jobs WHERE status = 'FAILED'", [], |r| r.get(0))
            .unwrap_or(0)
    }

    pub fn retry_all_failed_print_jobs(&self) -> usize {
        let conn = self.conn();
        conn.execute("UPDATE print_jobs SET status = 'PENDING', last_error = NULL WHERE status = 'FAILED'", [])
            .unwrap_or(0)
    }

    pub fn dismiss_failed_print_jobs(&self) -> usize {
        let conn = self.conn();
        conn.execute("DELETE FROM print_jobs WHERE status = 'FAILED'", [])
            .unwrap_or(0)
    }

    // =====================================================================
    // LAN Clients (Trusted Paired Terminals — Permissions Come From Staff RBAC)
    // =====================================================================
    pub fn create_lan_client(
        &self,
        device_name: &str,
        app_version: Option<&str>,
        protocol_version: Option<u32>,
        now_ts: i64,
    ) -> Result<Value> {
        let trimmed = device_name.trim();
        let name = if trimmed.is_empty() { "Node Terminal" } else { trimmed };
        let id = new_uuid();
        let token = format!("rlan_{}", uuid::Uuid::now_v7().simple());
        let token_hash = sha256_hex(&token);
        let compat = match protocol_version {
            Some(p) if p > crate::protocol::PROTOCOL_VERSION => "PEER_NEWER",
            Some(p) if p < crate::protocol::MIN_LAN_PROTOCOL_VERSION => "PEER_TOO_OLD",
            _ => "COMPATIBLE",
        };
        let conn = self.conn();
        conn.execute(
            "INSERT INTO lan_clients (id, device_name, token_hash, status, app_version, protocol_version, last_compat_status, paired_at, last_seen_at) VALUES (?1, ?2, ?3, 'ACTIVE', ?4, ?5, ?6, ?7, ?7)",
            params![id, name, token_hash, app_version, protocol_version.map(|v| v as i64), compat, now_ts],
        )?;
        Ok(json!({
            "client_id": id,
            "device_name": name,
            "lan_token": token,
            "master_app_version": env!("CARGO_PKG_VERSION"),
            "master_protocol_version": crate::protocol::PROTOCOL_VERSION,
        }))
    }

    pub fn verify_lan_token(&self, token: &str, now_ts: i64) -> Option<(String, String)> {
        self.verify_lan_token_with_meta(token, None, None, now_ts)
    }

    pub fn verify_lan_token_with_meta(
        &self,
        token: &str,
        app_version: Option<&str>,
        protocol_version: Option<u32>,
        now_ts: i64,
    ) -> Option<(String, String)> {
        let trimmed = token.trim();
        if trimmed.is_empty() {
            return None;
        }
        let conn = self.conn();
        let hash = sha256_hex(trimmed);
        let row: Option<(String, String)> = conn
            .query_row(
                "SELECT id, device_name FROM lan_clients WHERE token_hash = ?1 AND status = 'ACTIVE'",
                params![hash],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .ok()?;
        let (id, name) = row?;
        let compat = match protocol_version {
            Some(p) if p > crate::protocol::PROTOCOL_VERSION => Some("PEER_NEWER"),
            Some(p) if p < crate::protocol::MIN_LAN_PROTOCOL_VERSION => Some("PEER_TOO_OLD"),
            Some(_) => Some("COMPATIBLE"),
            None => None,
        };
        let _ = conn.execute(
            "UPDATE lan_clients SET last_seen_at = ?2, app_version = COALESCE(?3, app_version), protocol_version = COALESCE(?4, protocol_version), last_compat_status = COALESCE(?5, last_compat_status) WHERE id = ?1",
            params![id, now_ts, app_version, protocol_version.map(|v| v as i64), compat],
        );
        Some((id, name))
    }

    pub fn lookup_lan_idempotency(&self, client_id: &str, key: &str) -> Option<(u16, String)> {
        let conn = self.conn();
        conn.query_row(
            "SELECT status_code, response_body FROM lan_idempotency_keys WHERE lan_client_id = ?1 AND idempotency_key = ?2",
            params![client_id, key],
            |r| Ok((r.get::<_, i64>(0)? as u16, r.get::<_, String>(1)?)),
        )
        .optional()
        .ok()
        .flatten()
    }

    pub fn save_lan_idempotency(
        &self,
        client_id: &str,
        key: &str,
        method: &str,
        path: &str,
        status_code: u16,
        body: &str,
        now_ts: i64,
    ) {
        let conn = self.conn();
        let _ = conn.execute(
            "INSERT OR IGNORE INTO lan_idempotency_keys (idempotency_key, lan_client_id, method, path, status_code, response_body, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![key, client_id, method, path, status_code as i64, body, now_ts],
        );
    }

    pub fn list_lan_clients(&self) -> Vec<Value> {
        let conn = self.conn();
        conn.prepare("SELECT id, device_name, status, app_version, protocol_version, last_compat_status, paired_at, last_seen_at FROM lan_clients ORDER BY paired_at DESC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "device_name": r.get::<_, String>(1)?,
                        "status": r.get::<_, String>(2)?,
                        "app_version": r.get::<_, Option<String>>(3)?,
                        "protocol_version": r.get::<_, Option<i64>>(4)?,
                        "last_compat_status": r.get::<_, Option<String>>(5)?,
                        "paired_at": r.get::<_, i64>(6)?,
                        "last_seen_at": r.get::<_, i64>(7)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default()
    }

    pub fn revoke_lan_client(&self, id: &str) {
        let conn = self.conn();
        let _ = conn.execute("UPDATE lan_clients SET status = 'REVOKED' WHERE id = ?1", params![id]);
    }
}

pub(crate) fn enqueue_print_job_raw_tx(
    conn: &Connection,
    job_type: &str,
    printer_id: Option<&str>,
    reference_id: Option<&str>,
    payload_text: &str,
    raw_bytes_b64: Option<&str>,
    now_ts: i64,
) -> Result<Value> {
    let id = new_uuid();
    let resolved_printer: Option<String> = printer_id
        .map(str::to_string)
        .or_else(|| conn.query_row("SELECT id FROM printers WHERE is_active = 1 LIMIT 1", [], |r| r.get(0)).ok());
    conn.execute(
        "INSERT INTO print_jobs (id, job_type, printer_id, reference_id, payload_text, raw_bytes_b64, status, attempts, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'PENDING', 0, ?7)",
        params![
            id,
            job_type.to_ascii_uppercase(),
            resolved_printer,
            reference_id,
            payload_text,
            raw_bytes_b64,
            now_ts
        ],
    )?;
    Ok(json!({ "id": id, "status": "PENDING", "printer_id": resolved_printer }))
}

pub(crate) fn load_active_printers_tx(conn: &Connection) -> Vec<PrinterRecord> {
    conn.prepare(
        "SELECT id, name, connection_type, address, port, paper_width_mm, fallback_printer_id, opens_cash_drawer, print_roles, station_codes, copies FROM printers WHERE is_active = 1 ORDER BY name ASC",
    )
    .ok()
    .and_then(|mut s| {
        s.query_map([], |r| {
            let roles_raw: String = r.get(8)?;
            let stations_raw: String = r.get(9)?;
            Ok(PrinterRecord {
                id: r.get(0)?,
                name: r.get(1)?,
                connection_type: r.get(2)?,
                address: r.get(3)?,
                port: r.get::<_, i64>(4)?.clamp(1, 65535) as u16,
                paper_width_mm: r.get(5)?,
                fallback_printer_id: r.get(6)?,
                opens_cash_drawer: r.get::<_, i64>(7)? != 0,
                print_roles: serde_json::from_str(&roles_raw).unwrap_or_default(),
                station_codes: serde_json::from_str(&stations_raw).unwrap_or_default(),
                copies: r.get::<_, i64>(10)?.clamp(1, 5),
            })
        })
        .ok()
        .map(|rs| rs.filter_map(|x| x.ok()).collect())
    })
    .unwrap_or_default()
}

/// Resolves target printers for a KOT or VOID_KOT routed to `station_code`:
/// 1) Printers with matching role AND explicit station_code match.
/// 2) Fallback: Printers with matching role AND empty station_codes (catch-all).
pub(crate) fn resolve_printers_for_station_tx(
    conn: &Connection,
    role: &str,
    station_code: &str,
) -> Vec<PrinterRecord> {
    let all = load_active_printers_tx(conn);
    let role_up = role.to_ascii_uppercase();
    let station_up = station_code.to_ascii_uppercase();
    let exact: Vec<PrinterRecord> = all
        .iter()
        .filter(|p| {
            p.print_roles.iter().any(|r| r.eq_ignore_ascii_case(&role_up))
                && p.station_codes.iter().any(|s| s.eq_ignore_ascii_case(&station_up))
        })
        .cloned()
        .collect();
    if !exact.is_empty() {
        return exact;
    }
    all.into_iter()
        .filter(|p| {
            p.print_roles.iter().any(|r| r.eq_ignore_ascii_case(&role_up))
                && p.station_codes.is_empty()
        })
        .collect()
}

pub(crate) fn resolve_printers_for_role_tx(conn: &Connection, role: &str) -> Vec<PrinterRecord> {
    let all = load_active_printers_tx(conn);
    let role_up = role.to_ascii_uppercase();
    all.into_iter()
        .filter(|p| p.print_roles.iter().any(|r| r.eq_ignore_ascii_case(&role_up)))
        .collect()
}

pub(crate) fn load_outlet_settings_json_tx(conn: &Connection) -> Value {
    conn.query_row("SELECT payload FROM outlet_settings WHERE id = 1", [], |r| r.get::<_, String>(0))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .unwrap_or_else(|| json!({}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::pos::{AddOrderItemInput, CreateOrderInput, SettleInvoiceInput, TenderInput};

    #[test]
    fn shift_x_report_z_report_checksum_and_lan_pairing() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-2d-test-{}", uuid::Uuid::now_v7()));
        let db = LocalDb::open(&tmp_dir.join("local.sqlite")).unwrap();
        let now = 1_800_000_000;

        // Open shift with ₹1,000 float, petty cash out ₹100
        db.open_shift(100_000, "Manager", now).unwrap();
        let x = db.add_cash_event("OUT", 10_000, "Milk purchase", "Manager", now + 10).unwrap();
        assert_eq!(x["open_shift"]["expected_cash_minor"], 90_000);

        // Make a ₹200 cash sale
        db.save_catalog_bundle(&json!({
            "categories": [{ "id": "c1", "name": "Tea", "display_order": 1, "is_active": true, "version": 1 }],
            "items": [{ "id": "i1", "category_id": "c1", "category_name": "Tea", "name": "Chai", "dietary_type": "VEG", "base_price_minor": 20_000, "kitchen_station": "BAR", "is_available": true, "is_active": true, "version": 1 }],
            "price_overrides": []
        })).unwrap();
        let ord = db.create_or_get_order(&CreateOrderInput {
            order_channel_code: "TAKEAWAY", table_id: None, customer_id: None, guest_name: "", guest_phone: "",
            delivery_address: "", hold: false, actor_name: "Manager", now_ts: now + 20,
        }).unwrap();
        let oid = ord["id"].as_str().unwrap();
        db.add_order_item(&AddOrderItemInput { order_id: oid, item_id: "i1", variation_id: None, open_price_minor: None, quantity_thousandths: 1000, modifiers: &json!([]), note: "", now_ts: now + 20 }).unwrap();
        db.fire_kot(oid, "Manager", now + 20).unwrap();
        let bill = db.generate_bill(oid, "Manager", now + 20).unwrap();
        let inv_id = bill["invoice_id"].as_str().unwrap();
        db.settle_invoice(&SettleInvoiceInput {
            invoice_id: inv_id, customer_id: None, supply_type: "B2C", buyer_gstin: None,
            tenders: &[TenderInput { tender_type: "CASH".into(), amount_minor: 20_000, tendered_minor: Some(20_000), tip_minor: 0, psp_ref: None, customer_id: None }],
            actor_name: "Manager", now_ts: now + 30,
        }).unwrap();

        // Expected drawer cash = 1000 float - 100 petty cash + 200 cash sale = 1100
        let closed = db.close_shift(110_000, "Manager", now + 60).unwrap();
        assert_eq!(closed["variance_minor"], 0);

        let z = db.generate_day_end_z_report(&json!({ "500": 2, "100": 1 }), 110_000, "Manager", now + 70).unwrap();
        assert_eq!(z["bill_count"], 1);
        assert_eq!(z["grand_total_sum_minor"], 20_000);
        assert_eq!(z["expected_cash_minor"], 110_000);
        assert_eq!(z["variance_minor"], 0);

        // LAN Client tokens verify cleanly and revoke immediately
        let paired = db.create_lan_client("Counter 2", Some("0.1.0"), Some(crate::protocol::PROTOCOL_VERSION), now + 5).unwrap();
        let tok = paired["lan_token"].as_str().unwrap();
        let cid = paired["client_id"].as_str().unwrap();
        let (got_id, got_name) = db.verify_lan_token(tok, now + 10).unwrap();
        assert_eq!(got_id, cid);
        assert_eq!(got_name, "Counter 2");
        db.revoke_lan_client(cid);
        assert!(db.verify_lan_token(tok, now + 15).is_none());

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn track1_station_routing_merge_transfer_and_credit_note_refund() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-track1-test-{}", uuid::Uuid::now_v7()));
        let db = LocalDb::open(&tmp_dir.join("local.sqlite")).unwrap();
        let now = 1_800_000_000;

        // Configure dedicated TANDOOR printer & catch-all RECEIPT printer
        let tandoor_pr = db
            .upsert_printer(&UpsertPrinterInput {
                id: None,
                name: "Tandoor Printer",
                connection_type: "VIRTUAL",
                address: "virtual",
                port: 9100,
                paper_width_mm: 58,
                fallback_printer_id: None,
                opens_cash_drawer: false,
                print_roles: &["KOT".into(), "VOID_KOT".into()],
                station_codes: &["TANDOOR".into()],
                copies: 1,
                is_active: true,
            })
            .unwrap();
        let receipt_pr = db
            .upsert_printer(&UpsertPrinterInput {
                id: None,
                name: "Counter Receipt",
                connection_type: "VIRTUAL",
                address: "virtual",
                port: 9100,
                paper_width_mm: 80,
                fallback_printer_id: None,
                opens_cash_drawer: true,
                print_roles: &["RECEIPT".into(), "KOT".into(), "Z_REPORT".into()],
                station_codes: &[],
                copies: 1,
                is_active: true,
            })
            .unwrap();

        db.save_tables_bundle(&json!({
            "sections": [{ "id": "s1", "outlet_id": "o1", "name": "Main", "display_order": 1, "is_active": true, "version": 1 }],
            "tables": [
                { "id": "t1", "outlet_id": "o1", "section_id": "s1", "table_code": "T1", "seat_capacity": 4, "display_order": 1, "is_active": true, "version": 1 },
                { "id": "t2", "outlet_id": "o1", "section_id": "s1", "table_code": "T2", "seat_capacity": 4, "display_order": 2, "is_active": true, "version": 1 },
                { "id": "t3", "outlet_id": "o1", "section_id": "s1", "table_code": "T3", "seat_capacity": 4, "display_order": 3, "is_active": true, "version": 1 }
            ]
        })).unwrap();
        db.save_catalog_bundle(&json!({
            "categories": [{ "id": "c1", "name": "Main", "display_order": 1, "is_active": true, "version": 1 }],
            "items": [
                { "id": "i_tan", "category_id": "c1", "category_name": "Main", "name": "Paneer Tikka", "dietary_type": "VEG", "base_price_minor": 30_000, "kitchen_station": "TANDOOR", "is_available": true, "is_active": true, "version": 1 },
                { "id": "i_bar", "category_id": "c1", "category_name": "Main", "name": "Masala Chaas", "dietary_type": "VEG", "base_price_minor": 10_000, "kitchen_station": "BAR", "is_available": true, "is_active": true, "version": 1 }
            ],
            "price_overrides": []
        })).unwrap();

        let o1 = db.create_or_get_order(&CreateOrderInput {
            order_channel_code: "DINE_IN", table_id: Some("t1"), customer_id: None, guest_name: "", guest_phone: "",
            delivery_address: "", hold: false, actor_name: "Staff", now_ts: now,
        }).unwrap();
        let o1_id = o1["id"].as_str().unwrap();
        db.add_order_item(&AddOrderItemInput { order_id: o1_id, item_id: "i_tan", variation_id: None, open_price_minor: None, quantity_thousandths: 2000, modifiers: &json!([]), note: "Extra charred", now_ts: now }).unwrap();
        db.add_order_item(&AddOrderItemInput { order_id: o1_id, item_id: "i_bar", variation_id: None, open_price_minor: None, quantity_thousandths: 1000, modifiers: &json!([]), note: "", now_ts: now }).unwrap();
        let fired = db.fire_kot(o1_id, "Staff", now + 1).unwrap();

        // TANDOOR item routes to Tandoor Printer, BAR falls back to catch-all Counter Receipt
        let jobs = db.list_print_jobs(10);
        assert_eq!(jobs.len(), 2);
        assert!(jobs.iter().any(|j| j["printer_id"] == tandoor_pr["id"]));
        assert!(jobs.iter().any(|j| j["printer_id"] == receipt_pr["id"]));

        // Transfer 1 of 2 Paneer Tikka to empty T3
        let tan_item_id = fired["items"].as_array().unwrap().iter().find(|i| i["menu_item_id"] == "i_tan").unwrap()["id"].as_str().unwrap().to_string();
        let xfer = db.transfer_order_items(o1_id, None, Some("t3"), &[(tan_item_id, 1000)], "Manager", now + 2).unwrap();
        assert_eq!(xfer["target"]["table_code"], "T3");
        assert_eq!(xfer["target"]["items"].as_array().unwrap().len(), 1);

        // Open T2 and merge T3 into T2
        let o2 = db.create_or_get_order(&CreateOrderInput {
            order_channel_code: "DINE_IN", table_id: Some("t2"), customer_id: None, guest_name: "", guest_phone: "",
            delivery_address: "", hold: false, actor_name: "Staff", now_ts: now + 3,
        }).unwrap();
        let o2_id = o2["id"].as_str().unwrap();
        let o3_id = xfer["target"]["id"].as_str().unwrap();
        let merged = db.merge_orders(o3_id, o2_id, "Manager", now + 4).unwrap();
        assert_eq!(merged["items"].as_array().unwrap().len(), 1);

        // Settle T2 (₹300) and issue partial Credit Note refund (₹100)
        let bill = db.generate_bill(o2_id, "Manager", now + 5).unwrap();
        let inv_id = bill["invoice_id"].as_str().unwrap();
        db.settle_invoice(&SettleInvoiceInput {
            invoice_id: inv_id, customer_id: None, supply_type: "B2C", buyer_gstin: None,
            tenders: &[TenderInput { tender_type: "CASH".into(), amount_minor: 30_000, tendered_minor: Some(30_000), tip_minor: 0, psp_ref: None, customer_id: None }],
            actor_name: "Manager", now_ts: now + 6,
        }).unwrap();
        let cn = db.issue_credit_note_refund(inv_id, 10_000, None, "CASH", "Cold dish", "Manager", None, &[], &[], now + 7).unwrap();
        assert_eq!(cn["invoice_type"], "CREDIT_NOTE");
        assert_eq!(cn["original_invoice_id"], inv_id);
        assert_eq!(cn["grand_total_minor"], 10_000);
        // Exceeding remaining refundable balance (₹200) must fail
        assert!(db.issue_credit_note_refund(inv_id, 25_000, None, "CASH", "Too much", "Manager", None, &[], &[], now + 8).is_err());

        // Print thermal invoice with UPI QR enqueues raw job
        let pr_res = db.print_invoice_thermal(inv_id, false, now + 9).unwrap();
        assert_eq!(pr_res["jobs"].as_array().unwrap().len(), 1);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
