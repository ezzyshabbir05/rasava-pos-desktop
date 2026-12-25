use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signature, SigningKey, Verifier, VerifyingKey};
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use thiserror::Error;
use uuid::Uuid;

/// Live Rasava Cloud Ed25519 public key (safe to embed in client binary).
/// Supports adding future `kid` entries for zero-downtime key rotation.
pub const PINNED_SERVER_KID: &str = "rasava-ed25519-v1";
pub const PINNED_SERVER_PUBKEY_B64: &str = "FlM8PRjWUuxbEDX1zg-0Zj0vU2mqb1VS-v25vG21io8";
pub const DEFAULT_API_BASE_URL: &str = "https://api.rasava.in";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeaseHeader {
    pub alg: String,
    pub typ: String,
    pub kid: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DeviceRole {
    MasterPc,
    SecondaryPc,
    Captain,
    Kds,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum LicenseStatus {
    PendingActivation,
    Active,
    GracePeriod,
    Expired,
    Suspended,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LicenseLeaseClaims {
    pub iss: String,
    pub device_id: Uuid,
    pub tenant_id: Uuid,
    pub outlet_id: Uuid,
    pub device_role: DeviceRole,
    pub status: LicenseStatus,
    pub plan_code: Option<String>,
    pub plan_name: Option<String>,
    pub valid_until_utc: i64,
    pub grace_until_utc: i64,
    pub license_version: i64,
    pub issued_at_utc: i64,
    pub refresh_after_utc: i64,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum LeaseError {
    #[error("Malformed license lease token")]
    Malformed,
    #[error("Unsupported lease algorithm or type")]
    UnsupportedAlg,
    #[error("Unknown signing key ID: {0}")]
    UnknownKid(String),
    #[error("Invalid Ed25519 signature (possible local tampering)")]
    InvalidSignature,
    #[error("Key decoding error: {0}")]
    KeyError(String),
}

pub fn generate_device_keypair_b64() -> (String, String) {
    let sk = SigningKey::generate(&mut OsRng);
    let vk = sk.verifying_key();
    (
        URL_SAFE_NO_PAD.encode(sk.to_bytes()),
        URL_SAFE_NO_PAD.encode(vk.to_bytes()),
    )
}

pub fn verifying_key_from_b64(b64: &str) -> Result<VerifyingKey, LeaseError> {
    let raw = URL_SAFE_NO_PAD
        .decode(b64.trim())
        .map_err(|e| LeaseError::KeyError(e.to_string()))?;
    let bytes: [u8; 32] = raw
        .try_into()
        .map_err(|_| LeaseError::KeyError("Ed25519 public key must be 32 bytes".into()))?;
    VerifyingKey::from_bytes(&bytes).map_err(|e| LeaseError::KeyError(e.to_string()))
}

pub fn default_trusted_keys(extra_kid: Option<&str>, extra_pub: Option<&str>) -> HashMap<String, VerifyingKey> {
    let mut keys = HashMap::new();
    if let Ok(vk) = verifying_key_from_b64(PINNED_SERVER_PUBKEY_B64) {
        keys.insert(PINNED_SERVER_KID.to_string(), vk);
    }
    if let (Some(kid), Some(pub_b64)) = (extra_kid, extra_pub) {
        if let Ok(vk) = verifying_key_from_b64(pub_b64) {
            keys.insert(kid.to_string(), vk);
        }
    }
    keys
}

pub fn verify_license_lease(
    token: &str,
    trusted_keys: &HashMap<String, VerifyingKey>,
) -> Result<(LeaseHeader, LicenseLeaseClaims), LeaseError> {
    let mut parts = token.split('.');
    let (Some(h_b64), Some(p_b64), Some(s_b64), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(LeaseError::Malformed);
    };

    let h_bytes = URL_SAFE_NO_PAD
        .decode(h_b64)
        .map_err(|_| LeaseError::Malformed)?;
    let header: LeaseHeader =
        serde_json::from_slice(&h_bytes).map_err(|_| LeaseError::Malformed)?;
    if header.alg != "EdDSA" || header.typ != "RASAVA-LEASE" {
        return Err(LeaseError::UnsupportedAlg);
    }

    let key = trusted_keys
        .get(&header.kid)
        .ok_or_else(|| LeaseError::UnknownKid(header.kid.clone()))?;

    let sig_bytes = URL_SAFE_NO_PAD
        .decode(s_b64)
        .map_err(|_| LeaseError::Malformed)?;
    let sig_arr: [u8; 64] = sig_bytes
        .try_into()
        .map_err(|_| LeaseError::InvalidSignature)?;
    let sig = Signature::from_bytes(&sig_arr);

    let signing_input = format!("{h_b64}.{p_b64}");
    key.verify(signing_input.as_bytes(), &sig)
        .map_err(|_| LeaseError::InvalidSignature)?;

    let p_bytes = URL_SAFE_NO_PAD
        .decode(p_b64)
        .map_err(|_| LeaseError::Malformed)?;
    let claims: LicenseLeaseClaims =
        serde_json::from_slice(&p_bytes).map_err(|_| LeaseError::Malformed)?;

    Ok((header, claims))
}

/// Evaluates offline license state with tamper + monotonic clock-rollback detection.
pub fn evaluate_offline_state(
    lease_jwt: &str,
    device_status: &str,
    last_seen_wall_utc: i64,
    now_utc: i64,
    trusted_keys: &HashMap<String, VerifyingKey>,
) -> (&'static str, Option<LeaseHeader>, Option<LicenseLeaseClaims>, i64) {
    if device_status == "REVOKED" {
        return ("REVOKED", None, None, 0);
    }
    if device_status == "UNLINKED" {
        return ("UNPAIRED", None, None, 0);
    }

    let Ok((hdr, claims)) = verify_license_lease(lease_jwt, trusted_keys) else {
        return ("TAMPERED_LOCK", None, None, 0);
    };

    if now_utc + 600 < last_seen_wall_utc {
        return ("CLOCK_TAMPER_LOCK", Some(hdr), Some(claims), 0);
    }

    let days_left = if claims.valid_until_utc > now_utc {
        ((claims.valid_until_utc - now_utc) + 86_399) / 86_400
    } else {
        0
    };

    let state = match claims.status {
        LicenseStatus::Suspended => "SUSPENDED",
        LicenseStatus::Cancelled => "CANCELLED",
        LicenseStatus::PendingActivation => "PENDING_ACTIVATION",
        LicenseStatus::Active | LicenseStatus::GracePeriod | LicenseStatus::Expired => {
            if now_utc <= claims.valid_until_utc {
                "ACTIVE"
            } else if now_utc <= claims.grace_until_utc {
                "GRACE_PERIOD"
            } else {
                "EXPIRED_LOCK"
            }
        }
    };

    (state, Some(hdr), Some(claims), days_left)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::Signer;

    fn sign_test_lease(sk: &SigningKey, kid: &str, claims: &LicenseLeaseClaims) -> String {
        let header = LeaseHeader {
            alg: "EdDSA".into(),
            typ: "RASAVA-LEASE".into(),
            kid: kid.into(),
        };
        let h_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header).unwrap());
        let p_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).unwrap());
        let input = format!("{h_b64}.{p_b64}");
        let sig = sk.sign(input.as_bytes());
        format!("{input}.{}", URL_SAFE_NO_PAD.encode(sig.to_bytes()))
    }

    #[test]
    fn verifies_active_grace_expired_tampered_and_clock_rollback() {
        let sk = SigningKey::generate(&mut OsRng);
        let pub_b64 = URL_SAFE_NO_PAD.encode(sk.verifying_key().to_bytes());
        let mut keys = HashMap::new();
        keys.insert("k1".into(), verifying_key_from_b64(&pub_b64).unwrap());

        let now = 1_800_000_000;
        let claims = LicenseLeaseClaims {
            iss: DEFAULT_API_BASE_URL.into(),
            device_id: Uuid::now_v7(),
            tenant_id: Uuid::now_v7(),
            outlet_id: Uuid::now_v7(),
            device_role: DeviceRole::MasterPc,
            status: LicenseStatus::Active,
            plan_code: Some("YEARLY".into()),
            plan_name: Some("Yearly Plan (1 Month Free)".into()),
            valid_until_utc: now + 86_400 * 30,
            grace_until_utc: now + 86_400 * 37,
            license_version: 1,
            issued_at_utc: now,
            refresh_after_utc: now + 21_600,
        };
        let jwt = sign_test_lease(&sk, "k1", &claims);

        assert_eq!(evaluate_offline_state(&jwt, "ACTIVE", now, now + 60, &keys).0, "ACTIVE");
        assert_eq!(evaluate_offline_state(&jwt, "ACTIVE", now, now + 86_400 * 32, &keys).0, "GRACE_PERIOD");
        assert_eq!(evaluate_offline_state(&jwt, "ACTIVE", now, now + 86_400 * 40, &keys).0, "EXPIRED_LOCK");
        assert_eq!(evaluate_offline_state(&jwt, "ACTIVE", now, now - 3600, &keys).0, "CLOCK_TAMPER_LOCK");
        assert_eq!(evaluate_offline_state(&jwt, "REVOKED", now, now, &keys).0, "REVOKED");

        let mut bad = claims.clone();
        bad.valid_until_utc += 86_400 * 365;
        let mut parts: Vec<&str> = jwt.split('.').collect();
        let bad_p = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&bad).unwrap());
        parts[1] = &bad_p;
        assert_eq!(evaluate_offline_state(&parts.join("."), "ACTIVE", now, now, &keys).0, "TAMPERED_LOCK");
    }
}
