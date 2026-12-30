/// Shared wire protocol constants for Rasava Cloud <-> Main Terminal <-> Secondary Terminal.
/// Bump `PROTOCOL_VERSION` only for breaking wire changes; additive fields stay compatible.
pub const PROTOCOL_VERSION: u32 = 1;
pub const MIN_LAN_PROTOCOL_VERSION: u32 = 1;
pub const MIN_CLOUD_PROTOCOL_VERSION: u32 = 1;
pub const LATEST_SCHEMA_VERSION: i64 = 2;

pub const PROTOCOL_HEADER: &str = "x-rasava-protocol";
pub const MIN_PROTOCOL_HEADER: &str = "x-rasava-min-protocol";
pub const APP_VERSION_HEADER: &str = "x-rasava-app-version";
pub const CLIENT_KIND_HEADER: &str = "x-rasava-client-kind";
pub const REQUEST_ID_HEADER: &str = "x-request-id";
pub const IDEMPOTENCY_KEY_HEADER: &str = "idempotency-key";

pub const TERMINAL_CAPABILITIES: &[&str] = &[
    "delta_sync_v1",
    "outbox_idempotent_v1",
    "sync_deferred_v1",
    "sse_push_v1",
    "lan_idempotency_v1",
    "lan_event_seq_v1",
    "menu_2tier_v1",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompatVerdict {
    Compatible,
    SoftUpdate,
    UpgradeRequired,
    PeerTooOld,
}

/// Server-side check for incoming Secondary -> Master LAN protocol headers.
pub fn check_lan_protocol_compat(client_proto: Option<u32>) -> Result<u32, &'static str> {
    let ver = client_proto.unwrap_or(1);
    if ver < MIN_LAN_PROTOCOL_VERSION {
        return Err("This Node Terminal is too old for the Host Terminal. Update both apps.");
    }
    Ok(ver)
}

/// Symmetric negotiation helper used for both Cloud <-> Master and Master <-> Secondary checks.
#[allow(dead_code)]
pub fn negotiate_protocol(
    local_proto: u32,
    local_min_peer: u32,
    peer_proto: u32,
    peer_min_client: u32,
) -> CompatVerdict {
    if local_proto < peer_min_client {
        CompatVerdict::UpgradeRequired
    } else if peer_proto < local_min_peer {
        CompatVerdict::PeerTooOld
    } else if local_proto < peer_proto {
        CompatVerdict::SoftUpdate
    } else {
        CompatVerdict::Compatible
    }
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

    #[test]
    fn negotiates_all_skew_directions() {
        assert_eq!(negotiate_protocol(1, 1, 1, 1), CompatVerdict::Compatible);
        assert_eq!(negotiate_protocol(1, 1, 2, 1), CompatVerdict::SoftUpdate);
        assert_eq!(negotiate_protocol(1, 1, 3, 2), CompatVerdict::UpgradeRequired);
        assert_eq!(negotiate_protocol(3, 2, 1, 1), CompatVerdict::PeerTooOld);
    }
}
