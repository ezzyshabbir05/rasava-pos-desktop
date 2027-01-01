'use strict';

class BridgeHttpError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = 'BridgeHttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  toResponse() {
    const err = { code: this.code, message: this.message };
    if (this.details !== undefined) err.details = this.details;
    return { status: this.status, body: { error: err } };
  }
}

function jsonErr(status, code, message, details = undefined) {
  return {
    status,
    body: {
      error: details !== undefined ? { code, message, details } : { code, message },
    },
  };
}

function dbErr(context, err) {
  console.error(`local db error (${context}):`, err);
  return jsonErr(500, 'STORAGE_ERROR', 'Unable to save data locally. Please try again.');
}

function badCloudResponse(context, err) {
  console.warn(`invalid cloud response (${context}):`, err);
  return jsonErr(
    502,
    'INVALID_SERVICE_RESPONSE',
    'Received an unexpected response from Rasava Meridian. Please try again shortly.',
  );
}

function licenseVerifyErr(err) {
  console.warn('license verification failed:', err);
  return jsonErr(
    502,
    'LICENSE_VERIFICATION_FAILED',
    "Could not verify this terminal's license. Please check your connection and try again.",
  );
}

function backupErr(err) {
  console.error('local backup failed:', err);
  return jsonErr(
    500,
    'BACKUP_FAILED',
    'Unable to create a backup right now. Check available disk space and try again.',
  );
}

function mapDomainErr(fallbackCode, err) {
  if (err instanceof BridgeHttpError) return err.toResponse();
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();

  if (
    lower.includes('sqlite') ||
    lower.includes('constraint failed') ||
    lower.includes('no such column') ||
    lower.includes('no such table') ||
    lower.includes('syntax error') ||
    lower.includes('unexpected end') ||
    lower.includes('invalid type')
  ) {
    console.error(`internal ${fallbackCode} error:`, raw);
    return jsonErr(500, 'STORAGE_ERROR', 'Unable to complete this action. Please try again.');
  }

  let code = fallbackCode;
  if (lower.includes('currently unavailable') || lower.includes('out of stock')) code = 'ITEM_UNAVAILABLE';
  else if (lower.includes('credit limit')) code = 'CREDIT_LIMIT_EXCEEDED';
  else if (lower.includes('blocked from credit')) code = 'CREDIT_BLOCKED';
  else if (lower.includes('credit is not enabled')) code = 'CREDIT_DISABLED';
  else if (lower.includes('already closed')) code = 'ORDER_CLOSED';
  else if (lower.includes('already cancelled')) code = 'INVOICE_CANCELLED';
  else if (lower.includes('already occupied')) code = 'TABLE_OCCUPIED';
  else if (lower.includes('already open')) code = 'SHIFT_ALREADY_OPEN';
  else if (lower.includes('no open cash shift')) code = 'NO_OPEN_SHIFT';
  else if (lower.includes('not found') || lower.includes('no longer exists')) code = 'NOT_FOUND';
  else if (lower.includes('pairing code')) code = 'INVALID_PAIRING_CODE';
  else if (lower.includes('valid non-negative price') || lower.includes('negative unit price')) code = 'INVALID_PRICE';

  return jsonErr(400, code, raw);
}

module.exports = {
  BridgeHttpError,
  jsonErr,
  dbErr,
  badCloudResponse,
  licenseVerifyErr,
  backupErr,
  mapDomainErr,
};
