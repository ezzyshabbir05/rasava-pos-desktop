use serde_json::Value;

/// Pure-Rust ESC/POS binary builder for 58mm (32-col) and 80mm (48-col) thermal printers.
/// Uses native `GS ( k` QR commands for crisp, fast UPI payment QR printing.
pub struct EscPosBuilder {
    buf: Vec<u8>,
    pub width: usize,
}

impl EscPosBuilder {
    pub fn new(paper_width_mm: i64) -> Self {
        let width = if paper_width_mm <= 58 { 32 } else { 48 };
        let mut buf = Vec::with_capacity(1024);
        buf.extend_from_slice(&[0x1B, 0x40]); // ESC @ initialize
        Self { buf, width }
    }

    pub fn align(&mut self, mode: u8) -> &mut Self {
        // 0 = left, 1 = center, 2 = right
        self.buf.extend_from_slice(&[0x1B, 0x61, mode.min(2)]);
        self
    }

    pub fn bold(&mut self, on: bool) -> &mut Self {
        self.buf.extend_from_slice(&[0x1B, 0x45, u8::from(on)]);
        self
    }

    pub fn size(&mut self, width_mul: u8, height_mul: u8) -> &mut Self {
        let w = width_mul.clamp(1, 2) - 1;
        let h = height_mul.clamp(1, 2) - 1;
        self.buf.extend_from_slice(&[0x1D, 0x21, (w << 4) | h]);
        self
    }

    pub fn reset_style(&mut self) -> &mut Self {
        self.bold(false).size(1, 1).align(0)
    }

    pub fn line(&mut self, text: &str) -> &mut Self {
        self.buf.extend_from_slice(sanitize_thermal(text).as_bytes());
        self.buf.push(b'\n');
        self
    }

    pub fn feed(&mut self, lines: u8) -> &mut Self {
        for _ in 0..lines {
            self.buf.push(b'\n');
        }
        self
    }

    pub fn divider(&mut self, ch: char) -> &mut Self {
        let s: String = std::iter::repeat_n(ch, self.width).collect();
        self.line(&s)
    }

    pub fn pair(&mut self, left: &str, right: &str) -> &mut Self {
        let l = sanitize_thermal(left);
        let r = sanitize_thermal(right);
        let l_len = l.chars().count();
        let r_len = r.chars().count();
        if l_len + r_len + 1 <= self.width {
            let gap = self.width - l_len - r_len;
            self.buf.extend_from_slice(l.as_bytes());
            for _ in 0..gap {
                self.buf.push(b' ');
            }
            self.buf.extend_from_slice(r.as_bytes());
            self.buf.push(b'\n');
        } else {
            let max_left = self.width.saturating_sub(r_len + 1).max(4);
            let truncated: String = l.chars().take(max_left).collect();
            let gap = self.width.saturating_sub(truncated.chars().count() + r_len).max(1);
            self.buf.extend_from_slice(truncated.as_bytes());
            for _ in 0..gap {
                self.buf.push(b' ');
            }
            self.buf.extend_from_slice(r.as_bytes());
            self.buf.push(b'\n');
        }
        self
    }

    /// Emits a native ESC/POS QR code (`GS ( k`, Model 2, ECC Level M).
    pub fn qr_code(&mut self, data: &str, module_size: u8) -> &mut Self {
        let bytes = data.as_bytes();
        if bytes.is_empty() || bytes.len() > 700 {
            return self;
        }
        self.align(1);
        // Select Model 2
        self.buf.extend_from_slice(&[0x1D, 0x28, 0x6B, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00]);
        // Module size (1..16)
        self.buf.extend_from_slice(&[0x1D, 0x28, 0x6B, 0x03, 0x00, 0x31, 0x43, module_size.clamp(3, 8)]);
        // Error correction level M (49)
        self.buf.extend_from_slice(&[0x1D, 0x28, 0x6B, 0x03, 0x00, 0x31, 0x45, 0x31]);
        // Store data in symbol storage area
        let store_len = bytes.len() + 3;
        let pl = (store_len & 0xFF) as u8;
        let ph = ((store_len >> 8) & 0xFF) as u8;
        self.buf.extend_from_slice(&[0x1D, 0x28, 0x6B, pl, ph, 0x31, 0x50, 0x30]);
        self.buf.extend_from_slice(bytes);
        // Print the symbol
        self.buf.extend_from_slice(&[0x1D, 0x28, 0x6B, 0x03, 0x00, 0x31, 0x51, 0x30]);
        self.feed(1);
        self.align(0)
    }

    pub fn cut(&mut self) -> &mut Self {
        self.feed(3);
        self.buf.extend_from_slice(&[0x1D, 0x56, 0x00]);
        self
    }

    pub fn drawer_pulse(&mut self) -> &mut Self {
        self.buf.extend_from_slice(&[0x1B, 0x70, 0x00, 0x19, 0xFA]);
        self
    }

    pub fn finish(self) -> Vec<u8> {
        self.buf
    }
}

/// Replaces Unicode symbols unsupported by standard Codepage 437 thermal printers.
pub(crate) fn sanitize_thermal(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '₹' => out.push_str("Rs."),
            '—' | '–' => out.push('-'),
            '×' => out.push('x'),
            '·' | '•' => out.push('|'),
            '→' => out.push_str("->"),
            '“' | '”' => out.push('"'),
            '‘' | '’' => out.push('\''),
            '…' => out.push_str("..."),
            c if c.is_ascii() => out.push(c),
            _ => out.push(' '),
        }
    }
    out
}

pub(crate) fn format_rs(minor: i64) -> String {
    let neg = minor < 0;
    let abs = minor.unsigned_abs();
    let rs = abs / 100;
    let p = abs % 100;
    if neg {
        format!("-{rs}.{p:02}")
    } else {
        format!("{rs}.{p:02}")
    }
}

pub(crate) fn format_qty_plain(thousandths: i64) -> String {
    if thousandths % 1000 == 0 {
        format!("{}", thousandths / 1000)
    } else {
        let whole = thousandths / 1000;
        let frac = (thousandths.abs() % 1000) / 10;
        if frac % 10 == 0 {
            format!("{whole}.{}", frac / 10)
        } else {
            format!("{whole}.{frac:02}")
        }
    }
}

pub(crate) fn build_upi_intent_uri(vpa: &str, payee_name: &str, amount_minor: i64, note: &str) -> String {
    let pa = url_encode_simple(vpa.trim());
    let pn = url_encode_simple(payee_name.trim());
    let tn = url_encode_simple(note.trim());
    if amount_minor > 0 {
        format!("upi://pay?pa={pa}&pn={pn}&am={}&tn={tn}&cu=INR", format_rs(amount_minor))
    } else {
        format!("upi://pay?pa={pa}&pn={pn}&tn={tn}&cu=INR")
    }
}

fn url_encode_simple(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'@' => out.push(b as char),
            b' ' => out.push_str("%20"),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

pub(crate) fn format_ist_short(unix_ts: i64) -> String {
    use chrono::FixedOffset;
    let ist = FixedOffset::east_opt(5 * 3600 + 1800).expect("valid IST offset");
    chrono::DateTime::from_timestamp(unix_ts, 0)
        .unwrap_or_else(chrono::Utc::now)
        .with_timezone(&ist)
        .format("%d-%m-%Y %H:%M")
        .to_string()
}

pub(crate) fn format_kot_escpos(
    kot_number: &str,
    kot_type: &str,
    station_code: &str,
    order_number: &str,
    channel_code: &str,
    table_code: Option<&str>,
    guest_name: Option<&str>,
    actor_name: &str,
    items: &[Value],
    created_at: i64,
    paper_width_mm: i64,
) -> (String, Vec<u8>) {
    let is_void = kot_type.eq_ignore_ascii_case("VOID");
    let mut b = EscPosBuilder::new(paper_width_mm);
    let mut txt = String::new();

    b.align(1).bold(true).size(1, 2);
    let banner = if is_void {
        format!("*** VOID KOT ***")
    } else if kot_type.eq_ignore_ascii_case("ADDON") {
        "ADD-ON KOT".to_string()
    } else {
        "KITCHEN TICKET".to_string()
    };
    b.line(&banner);
    txt.push_str(&format!("{banner}\n"));

    b.size(1, 1);
    let station_line = format!("[{station_code}]");
    b.line(&station_line);
    txt.push_str(&format!("{station_line}\n"));

    b.reset_style().divider('-');
    let target = match table_code {
        Some(t) if !t.is_empty() => format!("TABLE: {t}"),
        _ => channel_code.replace('_', " "),
    };
    b.bold(true).size(1, 2).line(&target).reset_style();
    txt.push_str(&format!("{target}\n"));
    b.pair(&format!("KOT: {kot_number}"), &format!("ORD: {order_number}"));
    txt.push_str(&format!("KOT: {kot_number}  ORD: {order_number}\n"));
    let ts_str = format_ist_short(created_at);
    b.pair(&ts_str, actor_name);
    txt.push_str(&format!("{ts_str}  {actor_name}\n"));
    if let Some(g) = guest_name.map(str::trim).filter(|s| !s.is_empty()) {
        b.line(&format!("Guest: {g}"));
        txt.push_str(&format!("Guest: {g}\n"));
    }
    b.divider('=');

    for it in items {
        let name = it.get("item_name").and_then(|v| v.as_str()).unwrap_or("Item");
        let var = it.get("variation_name").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
        let qty_th = it
            .get("qty_delta_th")
            .or_else(|| it.get("quantity_thousandths"))
            .and_then(|v| v.as_i64())
            .unwrap_or(1000);
        let qty_str = if is_void {
            format!("-{}", format_qty_plain(qty_th.abs()))
        } else {
            format!("{}x", format_qty_plain(qty_th))
        };
        let label = match var {
            Some(v) if !v.is_empty() && !name.ends_with(&format!("({v})")) => format!("{name} ({v})"),
            _ => name.to_string(),
        };
        b.bold(true).size(1, 2).pair(&label, &qty_str).reset_style();
        txt.push_str(&format!("{qty_str}  {label}\n"));
        if let Some(mods) = it
            .get("selected_modifiers")
            .or_else(|| it.get("modifiers"))
            .and_then(|v| v.as_array())
        {
            for m in mods {
                if let Some(mn) = m.get("name").and_then(|v| v.as_str()) {
                    let mqty = m.get("qty").and_then(|v| v.as_i64()).unwrap_or(1).max(1);
                    let line = if mqty > 1 {
                        format!("  + {mqty}x {mn}")
                    } else {
                        format!("  + {mn}")
                    };
                    b.line(&line);
                    txt.push_str(&format!("{line}\n"));
                }
            }
        }
        if let Some(note) = it.get("note").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
            b.bold(true).line(&format!("  NOTE: {}", note.trim())).bold(false);
            txt.push_str(&format!("  NOTE: {}\n", note.trim()));
        }
        if let Some(reason) = it.get("reason").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
            b.line(&format!("  REASON: {}", reason.trim()));
            txt.push_str(&format!("  REASON: {}\n", reason.trim()));
        }
    }

    b.divider('-').cut();
    (txt, b.finish())
}

pub struct InvoicePrintContext<'a> {
    pub invoice: &'a Value,
    pub trade_name: &'a str,
    pub legal_name: &'a str,
    pub address_line1: &'a str,
    pub city: &'a str,
    pub gstin: Option<&'a str>,
    pub fssai: Option<&'a str>,
    pub phone: &'a str,
    pub header: &'a str,
    pub footer: &'a str,
    pub upi_vpa: Option<&'a str>,
    pub upi_payee_name: Option<&'a str>,
    pub print_upi_qr: bool,
    pub show_hsn: bool,
    pub show_breakup: bool,
    pub paper_width_mm: i64,
    pub open_drawer: bool,
}

pub(crate) fn format_invoice_escpos(ctx: &InvoicePrintContext<'_>) -> (String, Vec<u8>) {
    let inv = ctx.invoice;
    let inv_num = inv.get("invoice_number").and_then(|v| v.as_str()).unwrap_or("-");
    let inv_type = inv.get("invoice_type").and_then(|v| v.as_str()).unwrap_or("TAX_INVOICE");
    let reprint_count = inv.get("reprint_count").and_then(|v| v.as_i64()).unwrap_or(0);
    let created_at = inv.get("created_at").and_then(|v| v.as_i64()).unwrap_or(0);
    let table_code = inv.get("table_code").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
    let channel = inv.get("order_channel_code").and_then(|v| v.as_str()).unwrap_or("DINE_IN");
    let subtotal = inv.get("subtotal_minor").and_then(|v| v.as_i64()).unwrap_or(0);
    let discount = inv.get("discount_minor").and_then(|v| v.as_i64()).unwrap_or(0);
    let charges = inv.get("charges_minor").and_then(|v| v.as_i64()).unwrap_or(0);
    let round_off = inv.get("round_off_minor").and_then(|v| v.as_i64()).unwrap_or(0);
    let grand = inv.get("grand_total_minor").and_then(|v| v.as_i64()).unwrap_or(0);
    let paid = inv.get("paid_minor").and_then(|v| v.as_i64()).unwrap_or(0);
    let due = (grand - paid).max(0);
    let buyer_gstin = inv.get("buyer_gstin").and_then(|v| v.as_str()).filter(|s| !s.is_empty());

    // Prefer seller_tax_snapshot captured at bill time so historical reprints remain exact across regime/ID changes.
    let seller_snap = inv.get("seller_tax_snapshot").and_then(|v| v.as_object());
    let trade_name = seller_snap
        .and_then(|s| s.get("trade_name"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(ctx.trade_name);
    let legal_name = seller_snap
        .and_then(|s| s.get("legal_name"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(ctx.legal_name);
    let gstin = seller_snap
        .and_then(|s| s.get("gstin"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| ctx.gstin.filter(|s| !s.is_empty()));
    let fssai = seller_snap
        .and_then(|s| s.get("fssai_number"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| ctx.fssai.filter(|s| !s.is_empty()));

    let mut b = EscPosBuilder::new(ctx.paper_width_mm);
    let mut txt = String::new();

    b.align(1).bold(true).size(1, 2).line(trade_name).reset_style().align(1);
    txt.push_str(&format!("{trade_name}\n"));
    if !legal_name.is_empty() && legal_name != trade_name {
        b.line(legal_name);
    }
    if !ctx.address_line1.is_empty() {
        b.line(&format!("{}, {}", ctx.address_line1, ctx.city));
    }
    if !ctx.phone.is_empty() {
        b.line(&format!("Ph: {}", ctx.phone));
    }
    if let Some(g) = gstin {
        b.line(&format!("GSTIN: {g}"));
    }
    if let Some(f) = fssai {
        b.line(&format!("FSSAI: {f}"));
    }
    if !ctx.header.trim().is_empty() {
        b.line(ctx.header.trim());
    }
    b.divider('-');
    let title = inv_type.replace('_', " ");
    b.bold(true).line(&title).bold(false);
    txt.push_str(&format!("{title} — {inv_num}\n"));
    if reprint_count > 0 {
        b.bold(true).line(&format!("** DUPLICATE COPY #{reprint_count} **")).bold(false);
    }
    if let Some(reason) = inv.get("refund_reason").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        b.line(&format!("Refund Reason: {reason}"));
    }
    b.align(0);
    b.pair(&format!("Bill: {inv_num}"), &format_ist_short(created_at));
    let src_label = table_code.map(|t| format!("Table: {t}")).unwrap_or_else(|| channel.replace('_', " "));
    b.pair(&src_label, inv.get("created_by_name").and_then(|v| v.as_str()).unwrap_or(""));
    if let Some(bg) = buyer_gstin {
        b.line(&format!("Buyer GSTIN: {bg}"));
    }
    b.divider('-');
    b.bold(true).pair("ITEM  QTY", "AMOUNT").bold(false);
    b.divider('-');

    if let Some(lines) = inv.get("line_items").and_then(|v| v.as_array()) {
        for ln in lines {
            let name = ln.get("item_name").and_then(|v| v.as_str()).unwrap_or("Item");
            let qty_th = ln.get("quantity_thousandths").and_then(|v| v.as_i64()).unwrap_or(1000);
            let amt = ln.get("amount_minor").and_then(|v| v.as_i64()).unwrap_or(0);
            let comp = ln.get("is_complimentary").and_then(|v| v.as_bool()).unwrap_or(false);
            let left = format!("{} x {}{}", format_qty_plain(qty_th), name, if comp { " (NC)" } else { "" });
            b.pair(&left, &format_rs(amt));
            txt.push_str(&format!("{left}: Rs.{}\n", format_rs(amt)));
            if ctx.show_hsn
                && let Some(hsn) = ln.get("hsn_sac_code").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty())
            {
                b.line(&format!("  HSN: {hsn}"));
                txt.push_str(&format!("  HSN: {hsn}\n"));
            }
        }
    }

    b.divider('-');
    b.pair("Subtotal", &format_rs(subtotal));
    if discount > 0 {
        b.pair("Discount", &format!("-{}", format_rs(discount)));
    }
    if let Some(cbs) = inv.get("charges_breakdown").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
        for cb in cbs {
            if cb.get("waived").and_then(|v| v.as_bool()).unwrap_or(false) {
                continue;
            }
            let amt = cb.get("amount_minor").and_then(|v| v.as_i64()).unwrap_or(0);
            if amt <= 0 {
                continue;
            }
            let raw_label = cb.get("label").and_then(|v| v.as_str()).unwrap_or("Additional Charge");
            let is_vol = cb.get("is_voluntary").and_then(|v| v.as_bool()).unwrap_or(false);
            let label = if is_vol { format!("{raw_label} (Optional)") } else { raw_label.to_string() };
            b.pair(&label, &format_rs(amt));
            txt.push_str(&format!("{label}: Rs.{}\n", format_rs(amt)));
        }
    } else if charges > 0 {
        b.pair("Additional Charges", &format_rs(charges));
    }
    if let Some(tbs) = inv.get("tax_breakdown").and_then(|v| v.as_array()) {
        if ctx.show_breakup {
            for tb in tbs {
                let name = tb.get("name").and_then(|v| v.as_str()).unwrap_or("Tax");
                let rate = tb.get("rate_bps").and_then(|v| v.as_i64()).unwrap_or(0);
                let amt = tb.get("amount_minor").and_then(|v| v.as_i64()).unwrap_or(0);
                b.pair(&format!("{name} ({:.2}%)", rate as f64 / 100.0), &format_rs(amt));
            }
        } else {
            let tax_sum: i64 = tbs.iter().map(|tb| tb.get("amount_minor").and_then(|v| v.as_i64()).unwrap_or(0)).sum();
            if tax_sum > 0 {
                b.pair("Taxes", &format_rs(tax_sum));
            }
        }
    }
    if round_off != 0 {
        b.pair("Round Off", &format_rs(round_off));
    }
    b.divider('=');
    b.bold(true).size(1, 2).pair("TOTAL Rs.", &format_rs(grand)).reset_style();
    txt.push_str(&format!("TOTAL: Rs.{}\n", format_rs(grand)));
    if paid > 0 {
        b.pair("Paid", &format_rs(paid));
    }
    if due > 0 && inv_type != "CREDIT_NOTE" {
        b.bold(true).pair("Balance Due", &format_rs(due)).bold(false);
    }

    if ctx.print_upi_qr
        && inv_type != "CREDIT_NOTE"
        && let Some(vpa) = ctx.upi_vpa.filter(|s| !s.trim().is_empty())
    {
        let qr_amount = if due > 0 { due } else { grand };
        let payee = ctx.upi_payee_name.filter(|s| !s.trim().is_empty()).unwrap_or(ctx.trade_name);
        let upi_uri = build_upi_intent_uri(vpa, payee, qr_amount, inv_num);
        b.divider('-').align(1).line("Scan & Pay via UPI");
        b.qr_code(&upi_uri, 5);
        b.align(1).line(vpa).align(0);
    }

    let has_voluntary = inv
        .get("charges_breakdown")
        .and_then(|v| v.as_array())
        .is_some_and(|arr| {
            arr.iter().any(|c| {
                c.get("is_voluntary").and_then(|v| v.as_bool()).unwrap_or(false)
                    && !c.get("waived").and_then(|v| v.as_bool()).unwrap_or(false)
            })
        });
    if has_voluntary {
        b.divider('-').align(1).line("Optional charges may be removed on request before final billing.");
    }
    b.divider('-').align(1);
    if !ctx.footer.trim().is_empty() {
        b.line(ctx.footer.trim());
    } else {
        b.line("Thank you! Visit again.");
    }
    b.align(0).cut();
    if ctx.open_drawer {
        b.drawer_pulse();
    }
    (txt, b.finish())
}

pub struct EstimatePrintContext<'a> {
    pub estimate: &'a Value,
    pub trade_name: &'a str,
    pub legal_name: &'a str,
    pub address_line1: &'a str,
    pub city: &'a str,
    pub gstin: Option<&'a str>,
    pub fssai: Option<&'a str>,
    pub phone: &'a str,
    pub header: &'a str,
    pub footer: &'a str,
    pub show_hsn: bool,
    pub paper_width_mm: i64,
}

/// Formats a mutable Guest Check / Estimate slip (NO fiscal invoice number consumed).
pub(crate) fn format_estimate_escpos(ctx: &EstimatePrintContext<'_>) -> (String, Vec<u8>) {
    let est = ctx.estimate;
    let order_num = est.get("order_number").and_then(|v| v.as_str()).unwrap_or("");
    let copy_no = est.get("estimate_print_count").and_then(|v| v.as_i64()).unwrap_or(1);
    let table_code = est.get("table_code").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
    let channel = est.get("order_channel_code").and_then(|v| v.as_str()).unwrap_or("DINE_IN");
    let subtotal = est.get("subtotal_minor").and_then(|v| v.as_i64()).unwrap_or(0);
    let discount = est.get("discount_minor").and_then(|v| v.as_i64()).unwrap_or(0);
    let round_off = est.get("round_off_minor").and_then(|v| v.as_i64()).unwrap_or(0);
    let grand = est.get("grand_total_minor").and_then(|v| v.as_i64()).unwrap_or(0);
    let ts = est.get("generated_at").and_then(|v| v.as_i64()).unwrap_or(0);

    let mut b = EscPosBuilder::new(ctx.paper_width_mm);
    let mut txt = String::new();

    b.align(1).bold(true).size(1, 2).line(ctx.trade_name).reset_style().align(1);
    txt.push_str(&format!("{}\n", ctx.trade_name));
    if !ctx.legal_name.is_empty() && ctx.legal_name != ctx.trade_name {
        b.line(ctx.legal_name);
    }
    if !ctx.address_line1.is_empty() {
        b.line(&format!("{}, {}", ctx.address_line1, ctx.city));
    }
    if !ctx.phone.is_empty() {
        b.line(&format!("Ph: {}", ctx.phone));
    }
    if let Some(g) = ctx.gstin.filter(|s| !s.is_empty()) {
        b.line(&format!("GSTIN: {g}"));
    }
    if let Some(f) = ctx.fssai.filter(|s| !s.is_empty()) {
        b.line(&format!("FSSAI: {f}"));
    }
    if !ctx.header.trim().is_empty() {
        b.line(ctx.header.trim());
    }
    b.divider('-');
    b.bold(true).line("ESTIMATE / GUEST CHECK").bold(false);
    b.bold(true).line("NOT A TAX INVOICE").bold(false);
    txt.push_str("ESTIMATE / GUEST CHECK — NOT A TAX INVOICE\n");
    if copy_no > 1 {
        b.bold(true).line(&format!("** ESTIMATE COPY #{copy_no} **")).bold(false);
    }
    b.align(0);
    b.pair(&format!("Check: {order_num}"), &format_ist_short(ts));
    let src_label = table_code.map(|t| format!("Table: {t}")).unwrap_or_else(|| channel.replace('_', " "));
    b.line(&src_label);
    b.divider('-');
    b.bold(true).pair("ITEM  QTY", "AMOUNT").bold(false);
    b.divider('-');

    if let Some(lines) = est.get("line_items").and_then(|v| v.as_array()) {
        for ln in lines {
            let name = ln.get("item_name").and_then(|v| v.as_str()).unwrap_or("Item");
            let qty_th = ln.get("quantity_thousandths").and_then(|v| v.as_i64()).unwrap_or(1000);
            let amt = ln.get("amount_minor").and_then(|v| v.as_i64()).unwrap_or(0);
            let comp = ln.get("is_complimentary").and_then(|v| v.as_bool()).unwrap_or(false);
            let left = format!("{} x {}{}", format_qty_plain(qty_th), name, if comp { " (NC)" } else { "" });
            b.pair(&left, &format_rs(amt));
            txt.push_str(&format!("{left}: Rs.{}\n", format_rs(amt)));
            if ctx.show_hsn
                && let Some(hsn) = ln.get("hsn_sac_code").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty())
            {
                b.line(&format!("  HSN: {hsn}"));
                txt.push_str(&format!("  HSN: {hsn}\n"));
            }
        }
    }

    b.divider('-');
    b.pair("Subtotal", &format_rs(subtotal));
    if discount > 0 {
        b.pair("Discount", &format!("-{}", format_rs(discount)));
    }
    let mut has_voluntary = false;
    if let Some(cbs) = est.get("charges_breakdown").and_then(|v| v.as_array()) {
        for cb in cbs {
            if cb.get("waived").and_then(|v| v.as_bool()).unwrap_or(false) {
                continue;
            }
            let amt = cb.get("amount_minor").and_then(|v| v.as_i64()).unwrap_or(0);
            if amt <= 0 {
                continue;
            }
            let raw_label = cb.get("label").and_then(|v| v.as_str()).unwrap_or("Additional Charge");
            let is_vol = cb.get("is_voluntary").and_then(|v| v.as_bool()).unwrap_or(false);
            if is_vol {
                has_voluntary = true;
            }
            let label = if is_vol { format!("{raw_label} (Optional)") } else { raw_label.to_string() };
            b.pair(&label, &format_rs(amt));
            txt.push_str(&format!("{label}: Rs.{}\n", format_rs(amt)));
        }
    }
    if let Some(tbs) = est.get("tax_breakdown").and_then(|v| v.as_array()) {
        for tb in tbs {
            let name = tb.get("name").and_then(|v| v.as_str()).unwrap_or("Tax");
            let rate = tb.get("rate_bps").and_then(|v| v.as_i64()).unwrap_or(0);
            let amt = tb.get("amount_minor").and_then(|v| v.as_i64()).unwrap_or(0);
            b.pair(&format!("{name} ({:.2}%)", rate as f64 / 100.0), &format_rs(amt));
        }
    }
    if round_off != 0 {
        b.pair("Round Off", &format_rs(round_off));
    }
    b.divider('=');
    b.bold(true).size(1, 2).pair("EST. TOTAL", &format_rs(grand)).reset_style();
    txt.push_str(&format!("EST. TOTAL: Rs.{}\n", format_rs(grand)));
    b.divider('-').align(1);
    if has_voluntary {
        b.line("Optional charges may be removed on request before issuing the Tax Invoice.");
    }
    b.line("Please review. Final Tax Invoice issued on settlement.");
    if !ctx.footer.trim().is_empty() {
        b.line(ctx.footer.trim());
    }
    b.align(0).cut();
    (txt, b.finish())
}

pub(crate) fn format_z_report_escpos(report: &Value, outlet_name: &str, paper_width_mm: i64) -> (String, Vec<u8>) {
    let bdate = report.get("business_date").and_then(|v| v.as_str()).unwrap_or("-");
    let count = report.get("bill_count").and_then(|v| v.as_i64()).unwrap_or(0);
    let min_b = report.get("bill_seq_min").and_then(|v| v.as_str()).unwrap_or("-");
    let max_b = report.get("bill_seq_max").and_then(|v| v.as_str()).unwrap_or("-");
    let total = report.get("grand_total_sum_minor").and_then(|v| v.as_i64()).unwrap_or(0);
    let tax = report.get("tax_total_minor").and_then(|v| v.as_i64()).unwrap_or(0);
    let disc = report.get("discount_total_minor").and_then(|v| v.as_i64()).unwrap_or(0);
    let expected = report.get("expected_cash_minor").and_then(|v| v.as_i64()).unwrap_or(0);
    let counted = report.get("counted_cash_minor").and_then(|v| v.as_i64()).unwrap_or(0);
    let variance = report.get("variance_minor").and_then(|v| v.as_i64()).unwrap_or(0);
    let actor = report.get("closed_by_name").and_then(|v| v.as_str()).unwrap_or("-");

    let mut b = EscPosBuilder::new(paper_width_mm);
    b.align(1).bold(true).size(1, 2).line("FISCAL DAY-CLOSE (Z-CLOSE)").reset_style().align(1);
    b.line(outlet_name).line(&format!("Business Date: {bdate}")).align(0);
    b.divider('-');
    b.pair("Bills", &format!("{count}"));
    b.pair("Seq Range", &format!("{min_b}..{max_b}"));
    b.pair("Gross Sales", &format_rs(total));
    b.pair("Tax Total", &format_rs(tax));
    b.pair("Discounts", &format_rs(disc));
    if let Some(obj) = report.get("tender_breakdown").and_then(|v| v.as_object()) {
        b.divider('-').bold(true).line("TENDER BREAKDOWN").bold(false);
        for (k, v) in obj {
            b.pair(k, &format_rs(v.as_i64().unwrap_or(0)));
        }
    }
    b.divider('-');
    b.pair("Expected Cash", &format_rs(expected));
    b.pair("Counted Cash", &format_rs(counted));
    b.bold(true).pair("Variance", &format_rs(variance)).bold(false);
    b.divider('-').line(&format!("Closed By: {actor}")).cut();

    let txt = format!(
        "FISCAL DAY-CLOSE {bdate}\nInvoices: {count} ({min_b}..{max_b})\nTotal: Rs.{}\nExpected Cash: Rs.{}\nCounted: Rs.{}\nVariance: Rs.{}",
        format_rs(total),
        format_rs(expected),
        format_rs(counted),
        format_rs(variance)
    );
    (txt, b.finish())
}

pub(crate) fn format_test_slip(printer_name: &str, station_codes: &[String], paper_width_mm: i64, open_drawer: bool) -> (String, Vec<u8>) {
    let mut b = EscPosBuilder::new(paper_width_mm);
    b.align(1).bold(true).size(1, 2).line("RASAVA TEST PRINT").reset_style().align(1);
    b.line(printer_name);
    b.line(&format!("Width: {paper_width_mm}mm ({} cols)", b.width));
    if !station_codes.is_empty() {
        b.line(&format!("Stations: {}", station_codes.join(", ")));
    }
    b.divider('-').line("Printer communication OK!").cut();
    if open_drawer {
        b.drawer_pulse();
    }
    (format!("RASAVA TEST PRINT — {printer_name} ({paper_width_mm}mm)"), b.finish())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn builds_kot_and_invoice_with_upi_qr_and_ascii_safety() {
        let (kot_txt, kot_bytes) = format_kot_escpos(
            "K-001", "VOID", "TANDOOR", "ORD-12", "DINE_IN", Some("T4"), Some("Asha"), "Chef",
            &[json!({ "item_name": "Paneer Tikka", "qty_delta_th": 2000, "note": "Less spicy", "reason": "Wrong table" })],
            1_800_000_000, 58,
        );
        assert!(kot_txt.contains("VOID KOT"));
        assert!(kot_txt.contains("TANDOOR"));
        assert!(kot_txt.contains("Guest: Asha"));
        assert!(kot_bytes.windows(3).any(|w| w == [0x1D, 0x56, 0x00])); // cut cmd

        let inv = json!({
            "invoice_number": "INV/2627/00001",
            "invoice_type": "TAX_INVOICE",
            "subtotal_minor": 50_000,
            "discount_minor": 0,
            "charges_minor": 0,
            "round_off_minor": 0,
            "grand_total_minor": 52_500,
            "paid_minor": 0,
            "line_items": [{ "item_name": "Dal Makhani ₹ Special", "quantity_thousandths": 1000, "amount_minor": 50_000 }],
            "tax_breakdown": [{ "name": "CGST", "rate_bps": 250, "amount_minor": 1_250 }, { "name": "SGST", "rate_bps": 250, "amount_minor": 1_250 }],
            "created_at": 1_800_000_000,
        });
        let (_txt, bytes) = format_invoice_escpos(&InvoicePrintContext {
            invoice: &inv,
            trade_name: "Rasava Bistro",
            legal_name: "Rasava Foods Pvt Ltd",
            address_line1: "MG Road",
            city: "Bengaluru",
            gstin: Some("29ABCDE1234F1Z5"),
            fssai: Some("11223344556677"),
            phone: "9876543210",
            header: "Welcome!",
            footer: "Visit again!",
            upi_vpa: Some("rasava@okhdfcbank"),
            upi_payee_name: Some("Rasava Bistro"),
            print_upi_qr: true,
            show_hsn: false,
            show_breakup: true,
            paper_width_mm: 80,
            open_drawer: true,
        });
        // Native QR command bytes `GS ( k` + drawer pulse `ESC p` must be present
        assert!(bytes.windows(3).any(|w| w == [0x1D, 0x28, 0x6B]));
        assert!(bytes.windows(2).any(|w| w == [0x1B, 0x70]));
        assert!(String::from_utf8_lossy(&bytes).contains("upi://pay?pa=rasava@okhdfcbank"));
    }
}
