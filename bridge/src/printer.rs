use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use chrono::Utc;
use std::io::Write;
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::time::Duration;

use crate::db::ops::PrinterRecord;
use crate::AppState;

/// Formats plain receipt/KOT text into basic ESC/POS bytes with optional cash-drawer pulse.
pub(crate) fn build_escpos_bytes(text: &str, open_drawer: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() + 32);
    out.extend_from_slice(&[0x1B, 0x40]); // ESC @ initialize
    out.extend_from_slice(crate::escpos::sanitize_thermal(text).as_bytes());
    out.extend_from_slice(b"\n\n\n");
    out.extend_from_slice(&[0x1D, 0x56, 0x00]); // GS V partial/full cut
    if open_drawer {
        out.extend_from_slice(&[0x1B, 0x70, 0x00, 0x19, 0xFA]); // ESC p drawer pulse
    }
    out
}

fn send_tcp_9100(host: &str, port: u16, bytes: &[u8]) -> Result<(), String> {
    let addr: SocketAddr = (host, port)
        .to_socket_addrs()
        .map_err(|e| format!("Invalid printer host {host}:{port}: {e}"))?
        .next()
        .ok_or_else(|| format!("Could not resolve printer {host}:{port}"))?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))
        .map_err(|e| format!("Printer {host}:{port} unreachable: {e}"))?;
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    stream
        .write_all(bytes)
        .map_err(|e| format!("Write failed to {host}:{port}: {e}"))?;
    Ok(())
}

/// Lists installed local/shared Windows printers via PowerShell `Get-Printer` (zero extra Rust crates).
pub(crate) fn list_windows_printers() -> Vec<String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let output = std::process::Command::new("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Get-Printer | Select-Object -ExpandProperty Name",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
        match output {
            Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout)
                .lines()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect(),
            _ => Vec::new(),
        }
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

/// Sends RAW ESC/POS bytes to any USB, Bluetooth, or shared thermal printer driver installed on Windows
/// using `winspool.drv` (zero Zadig/WinUSB driver swaps required).
#[cfg(windows)]
fn send_windows_raw(printer_name: &str, bytes: &[u8]) -> Result<(), String> {
    use std::ffi::c_void;
    use std::iter::once;

    #[repr(C)]
    struct DocInfo1W {
        doc_name: *const u16,
        output_file: *const u16,
        data_type: *const u16,
    }

    #[link(name = "winspool")]
    unsafe extern "system" {
        fn OpenPrinterW(printer_name: *const u16, ph_printer: *mut *mut c_void, defaults: *const c_void) -> i32;
        fn ClosePrinter(h_printer: *mut c_void) -> i32;
        fn StartDocPrinterW(h_printer: *mut c_void, level: u32, doc_info: *const DocInfo1W) -> u32;
        fn EndDocPrinter(h_printer: *mut c_void) -> i32;
        fn StartPagePrinter(h_printer: *mut c_void) -> i32;
        fn EndPagePrinter(h_printer: *mut c_void) -> i32;
        fn WritePrinter(h_printer: *mut c_void, buf: *const u8, cb_buf: u32, pc_written: *mut u32) -> i32;
    }

    let name_w: Vec<u16> = printer_name.encode_utf16().chain(once(0)).collect();
    let doc_name_w: Vec<u16> = "Rasava Orbit".encode_utf16().chain(once(0)).collect();
    let raw_w: Vec<u16> = "RAW".encode_utf16().chain(once(0)).collect();

    unsafe {
        let mut handle: *mut c_void = std::ptr::null_mut();
        if OpenPrinterW(name_w.as_ptr(), &mut handle, std::ptr::null()) == 0 || handle.is_null() {
            return Err(format!("Could not open Windows printer '{printer_name}'. Check exact printer name."));
        }
        let doc_info = DocInfo1W {
            doc_name: doc_name_w.as_ptr(),
            output_file: std::ptr::null(),
            data_type: raw_w.as_ptr(),
        };
        let doc_id = StartDocPrinterW(handle, 1, &doc_info);
        if doc_id == 0 {
            ClosePrinter(handle);
            return Err(format!("StartDocPrinterW failed for '{printer_name}'."));
        }
        let res = (|| {
            if StartPagePrinter(handle) == 0 {
                return Err(format!("StartPagePrinter failed for '{printer_name}'."));
            }
            let mut written: u32 = 0;
            let ok = WritePrinter(handle, bytes.as_ptr(), bytes.len() as u32, &mut written);
            EndPagePrinter(handle);
            if ok == 0 || (written as usize) < bytes.len() {
                return Err(format!(
                    "Incomplete RAW write to '{printer_name}' ({written}/{} bytes).",
                    bytes.len()
                ));
            }
            Ok(())
        })();
        EndDocPrinter(handle);
        ClosePrinter(handle);
        res
    }
}

#[cfg(not(windows))]
fn send_windows_raw(_printer_name: &str, _bytes: &[u8]) -> Result<(), String> {
    Err("WINDOWS_RAW printing is only supported on Windows.".into())
}

fn try_send(
    printer: &PrinterRecord,
    text: &str,
    raw_bytes_b64: Option<&str>,
    is_drawer: bool,
) -> Result<(), String> {
    let resolved_bytes = || -> Vec<u8> {
        if let Some(b64) = raw_bytes_b64
            && let Ok(mut raw) = B64.decode(b64)
        {
            if is_drawer && !raw.windows(2).any(|w| w == [0x1B, 0x70]) {
                raw.extend_from_slice(&[0x1B, 0x70, 0x00, 0x19, 0xFA]);
            }
            return raw;
        }
        build_escpos_bytes(text, is_drawer || printer.opens_cash_drawer)
    };

    match printer.connection_type.as_str() {
        "TCP_9100" => {
            if printer.address.trim().is_empty() {
                return Err("Printer IP/hostname is empty.".into());
            }
            let bytes = resolved_bytes();
            send_tcp_9100(printer.address.trim(), printer.port, &bytes)
        }
        "WINDOWS_RAW" => {
            if printer.address.trim().is_empty() {
                return Err("Windows printer name is empty.".into());
            }
            let bytes = resolved_bytes();
            send_windows_raw(printer.address.trim(), &bytes)
        }
        "VIRTUAL" => {
            tracing::info!(printer_len = text.len(), "VIRTUAL printer accepted job");
            Ok(())
        }
        other => Err(format!("Unsupported printer connection type '{other}'.")),
    }
}

pub(crate) fn spawn_print_worker(state: AppState) {
    tokio::spawn(async move {
        loop {
            let jobs = state.db.claim_pending_print_jobs(10);
            for job in jobs {
                let is_drawer = job.job_type == "DRAWER";
                let primary = job.printer_id.as_deref().and_then(|id| state.db.get_printer(id));
                let fallback = primary
                    .as_ref()
                    .and_then(|p| p.fallback_printer_id.as_deref())
                    .and_then(|id| state.db.get_printer(id));
                let payload = job.payload_text.clone();
                let raw_b64 = job.raw_bytes_b64.clone();

                // Offload blocking DNS / TCP / Windows spooler I/O off the Tokio executor.
                let result = tokio::task::spawn_blocking(move || match primary {
                    Some(p) => match try_send(&p, &payload, raw_b64.as_deref(), is_drawer) {
                        Ok(()) => Ok(()),
                        Err(primary_err) => {
                            if let Some(fb) = fallback {
                                tracing::warn!("primary printer failed ({primary_err}); trying fallback");
                                try_send(&fb, &payload, raw_b64.as_deref(), is_drawer)
                            } else {
                                Err(primary_err)
                            }
                        }
                    },
                    None => Err("No active printer configured for this job type.".into()),
                })
                .await
                .unwrap_or_else(|e| Err(format!("Print worker task error: {e}")));

                let now = Utc::now().timestamp();
                match result {
                    Ok(()) => state.db.mark_print_job_result(&job.id, true, None, now),
                    Err(err) => state.db.mark_print_job_result(&job.id, false, Some(&err), now),
                }
                state.emit_local("PRINT_QUEUE_UPDATED");
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });
}
