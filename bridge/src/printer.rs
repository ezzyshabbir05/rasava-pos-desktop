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
    out.extend_from_slice(text.as_bytes());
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

fn try_send(printer: &PrinterRecord, text: &str, is_drawer: bool) -> Result<(), String> {
    if printer.connection_type == "TCP_9100" {
        if printer.address.is_empty() {
            return Err("Printer IP/hostname is empty".into());
        }
        let bytes = build_escpos_bytes(text, is_drawer || printer.opens_cash_drawer);
        send_tcp_9100(&printer.address, printer.port, &bytes)
    } else {
        Ok(())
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

                // Offload blocking DNS + TCP socket I/O off the Tokio async executor.
                let result = tokio::task::spawn_blocking(move || match primary {
                    Some(p) => match try_send(&p, &payload, is_drawer) {
                        Ok(()) => Ok(()),
                        Err(primary_err) => {
                            if let Some(fb) = fallback {
                                tracing::warn!("primary printer failed ({primary_err}); trying fallback");
                                try_send(&fb, &payload, is_drawer)
                            } else {
                                Err(primary_err)
                            }
                        }
                    },
                    None => Err("No active printer configured".into()),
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
