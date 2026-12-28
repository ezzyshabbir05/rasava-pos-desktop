/// Shared wire protocol constants for Rasava Cloud <-> Main Terminal <-> Secondary Terminal.
/// Bump `PROTOCOL_VERSION` only for breaking wire changes; additive fields stay compatible.
pub const PROTOCOL_VERSION: u32 = 1;
pub const MIN_LAN_PROTOCOL_VERSION: u32 = 1;

pub const PROTOCOL_HEADER: &str = "x-rasava-protocol";
pub const APP_VERSION_HEADER: &str = "x-rasava-app-version";
pub const REQUEST_ID_HEADER: &str = "x-request-id";
pub const IDEMPOTENCY_KEY_HEADER: &str = "idempotency-key";

pub const TERMINAL_CAPABILITIES: &[&str] = &[
    "delta_sync_v1",
    "outbox_idempotent_v1",
    "sse_push_v1",
    "lan_idempotency_v1",
    "lan_event_seq_v1",
    "menu_2tier_v1",
];

pub fn check_lan_protocol_compat(client_proto: Option<u32>) -> Result<u32, &'static str> {
    let ver = client_proto.unwrap_or(1);
    if ver < MIN_LAN_PROTOCOL_VERSION {
        return Err("This secondary terminal is too old for the main terminal. Update both apps.");
    }
    Ok(ver)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_lan_protocol_version() {
        assert_eq!(check_lan_protocol_compat(None).unwrap(), 1);
        assert_eq!(check_lan_protocol_compat(Some(1)).unwrap(), 1);
        assert_eq!(check_lan_protocol_compat(Some(2)).unwrap(), 2);
        assert!(check_lan_protocol_compat(Some(0)).is_err());
    }
}
