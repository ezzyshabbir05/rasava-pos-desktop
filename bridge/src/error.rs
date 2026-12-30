use axum::http::StatusCode;
use axum::Json;

use crate::{BridgeError, BridgeErrorPayload};

pub(crate) fn json_err(
    status: StatusCode,
    code: &str,
    message: impl Into<String>,
) -> (StatusCode, Json<BridgeError>) {
    (
        status,
        Json(BridgeError {
            error: BridgeErrorPayload {
                code: code.to_string(),
                message: message.into(),
            },
        }),
    )
}

pub(crate) fn db_err(context: &str, err: impl std::fmt::Display) -> (StatusCode, Json<BridgeError>) {
    tracing::error!("local db error ({context}): {err}");
    json_err(
        StatusCode::INTERNAL_SERVER_ERROR,
        "STORAGE_ERROR",
        "Unable to save data locally. Please try again.",
    )
}

pub(crate) fn bad_cloud_response(
    context: &str,
    err: impl std::fmt::Display,
) -> (StatusCode, Json<BridgeError>) {
    tracing::warn!("invalid cloud response ({context}): {err}");
    json_err(
        StatusCode::BAD_GATEWAY,
        "INVALID_SERVICE_RESPONSE",
        "Received an unexpected response from Rasava Meridian. Please try again shortly.",
    )
}

pub(crate) fn license_verify_err(err: impl std::fmt::Display) -> (StatusCode, Json<BridgeError>) {
    tracing::warn!("license verification failed: {err}");
    json_err(
        StatusCode::BAD_GATEWAY,
        "LICENSE_VERIFICATION_FAILED",
        "Could not verify this terminal's license. Please check your connection and try again.",
    )
}

pub(crate) fn backup_err(err: impl std::fmt::Display) -> (StatusCode, Json<BridgeError>) {
    tracing::error!("local backup failed: {err}");
    json_err(
        StatusCode::INTERNAL_SERVER_ERROR,
        "BACKUP_FAILED",
        "Unable to create a backup right now. Check available disk space and try again.",
    )
}

/// Maps anyhow domain errors to explicit codes & clean human messages while hiding raw SQLite/serde failures.
pub(crate) fn map_domain_err(
    fallback_code: &str,
    err: anyhow::Error,
) -> (StatusCode, Json<BridgeError>) {
    let raw = err.to_string();
    let lower = raw.to_ascii_lowercase();

    // Hide raw driver/parser internals
    if lower.contains("sqlite")
        || lower.contains("constraint failed")
        || lower.contains("no such column")
        || lower.contains("no such table")
        || lower.contains("syntax error")
        || lower.contains("serde")
        || lower.contains("unexpected end")
        || lower.contains("invalid type")
    {
        tracing::error!("internal {fallback_code} error: {raw}");
        return json_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "STORAGE_ERROR",
            "Unable to complete this action. Please try again.",
        );
    }

    let code = if lower.contains("currently unavailable") || lower.contains("out of stock") {
        "ITEM_UNAVAILABLE"
    } else if lower.contains("credit limit") {
        "CREDIT_LIMIT_EXCEEDED"
    } else if lower.contains("blocked from credit") {
        "CREDIT_BLOCKED"
    } else if lower.contains("credit is not enabled") {
        "CREDIT_DISABLED"
    } else if lower.contains("already closed") {
        "ORDER_CLOSED"
    } else if lower.contains("already cancelled") {
        "INVOICE_CANCELLED"
    } else if lower.contains("already occupied") {
        "TABLE_OCCUPIED"
    } else if lower.contains("already open") {
        "SHIFT_ALREADY_OPEN"
    } else if lower.contains("no open cash shift") {
        "NO_OPEN_SHIFT"
    } else if lower.contains("not found") || lower.contains("no longer exists") {
        "NOT_FOUND"
    } else if lower.contains("pairing code") {
        "INVALID_PAIRING_CODE"
    } else if lower.contains("valid non-negative price") || lower.contains("negative unit price") {
        "INVALID_PRICE"
    } else {
        fallback_code
    };

    json_err(StatusCode::BAD_REQUEST, code, raw)
}
