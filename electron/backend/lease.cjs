'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

/**
 * Live Rasava Cloud Ed25519 public key (safe to embed in client binary).
 * Supports adding future `kid` entries for zero-downtime key rotation.
 */
const PINNED_SERVER_KID = 'rasava-ed25519-v1';
const PINNED_SERVER_PUBKEY_B64 = 'HMkDdrEMLmEJdtv1o_u0fi5z0aw433KGssrTWqK0GtY';
const PINNED_SERVER_KEYS = [[PINNED_SERVER_KID, PINNED_SERVER_PUBKEY_B64]];
const DEFAULT_API_BASE_URL = 'http://localhost:3000';

// RFC 8410 DER prefixes for raw 32-byte Ed25519 keys
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

function apiBaseUrl() {
  const raw = (process.env.RASAVA_API_BASE_URL || '').trim().replace(/\/+$/, '');
  if (
    raw.startsWith('https://') ||
    raw.startsWith('http://localhost') ||
    raw.startsWith('http://127.0.0.1')
  ) {
    return raw;
  }
  return DEFAULT_API_BASE_URL;
}

function verifyingKeyFromRaw(raw32) {
  if (!Buffer.isBuffer(raw32) || raw32.length !== 32) {
    throw new Error('Ed25519 public key must be 32 bytes');
  }
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw32]),
    format: 'der',
    type: 'spki',
  });
}

function signingKeyFromRaw(raw32) {
  if (!Buffer.isBuffer(raw32) || raw32.length !== 32) {
    throw new Error('Ed25519 private key must be 32 bytes');
  }
  return crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, raw32]),
    format: 'der',
    type: 'pkcs8',
  });
}

function generateDeviceKeypairB64() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' });
  const rawPub = spki.subarray(spki.length - 32);
  const rawPriv = pkcs8.subarray(pkcs8.length - 32);
  return {
    privkeyB64: rawPriv.toString('base64url'),
    pubkeyB64: rawPub.toString('base64url'),
  };
}

function signDevicePop(privB64, deviceId, ts) {
  try {
    const raw = Buffer.from(String(privB64 || '').trim(), 'base64url');
    if (raw.length !== 32) return null;
    const sk = signingKeyFromRaw(raw);
    const sig = crypto.sign(null, Buffer.from(`${ts}.${deviceId}`, 'utf8'), sk);
    return sig.toString('base64url');
  } catch {
    return null;
  }
}

function signLanChallenge(privB64, stationCode, nonce) {
  try {
    const raw = Buffer.from(String(privB64 || '').trim(), 'base64url');
    if (raw.length !== 32) return null;
    const sk = signingKeyFromRaw(raw);
    const msg = Buffer.from(`rasava-lan-v1:${stationCode}:${nonce}`, 'utf8');
    const sig = crypto.sign(null, msg, sk);
    return sig.toString('base64');
  } catch {
    return null;
  }
}

/**
 * Verifies an Ed25519 challenge signature from Primary's `/lan/health?nonce=...`
 * against the pinned `stationPubkeyB64` stored at pairing time.
 */
function verifyLanMasterChallenge(stationCode, stationPubkeyB64, nonce, sigB64) {
  if (!stationCode || !stationPubkeyB64 || !nonce || !sigB64) return false;
  try {
    const rawPub = Buffer.from(String(stationPubkeyB64).trim(), 'base64');
    if (rawPub.length !== 32) return false;
    const pubKey = verifyingKeyFromRaw(rawPub);
    const msg = Buffer.from(`rasava-lan-v1:${stationCode}:${nonce}`, 'utf8');
    const sig = Buffer.from(String(sigB64).trim(), 'base64');
    return crypto.verify(null, msg, pubKey, sig);
  } catch {
    return false;
  }
}

function readOsMachineId() {
  if (process.platform === 'win32') {
    try {
      const out = execFileSync(
        'reg',
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        { encoding: 'utf8', windowsHide: true, timeout: 3000 },
      );
      for (const line of out.split(/\r?\n/)) {
        if (line.includes('MachineGuid')) {
          const parts = line.trim().split(/\s+/);
          const last = parts[parts.length - 1];
          if (last) return last;
        }
      }
    } catch {
      return null;
    }
  } else if (process.platform === 'linux') {
    try {
      const text = fs.readFileSync('/etc/machine-id', 'utf8').trim();
      if (text) return text;
    } catch {
      return null;
    }
  }
  return null;
}

let cachedHwHash = null;
function hardwareFingerprintHash() {
  if (cachedHwHash) return cachedHwHash;
  const raw =
    readOsMachineId() ||
    `${process.platform}:${process.arch}:${process.env.COMPUTERNAME || process.env.HOSTNAME || os.hostname() || 'unknown'}`;
  cachedHwHash = crypto.createHash('sha256').update('rasava:hw:v1:').update(raw.trim()).digest('hex');
  return cachedHwHash;
}

function verifyingKeyFromB64Url(b64) {
  const raw = Buffer.from(String(b64 || '').trim(), 'base64url');
  return verifyingKeyFromRaw(raw);
}

function isPinnedServerKeyValid(kid, pubB64) {
  const trimmed = String(pubB64 || '').trim();
  return PINNED_SERVER_KEYS.some(([pkid, ppub]) => pkid === kid && ppub === trimmed);
}

/**
 * Compile-time allowlist only — neither responses nor tampered SQLite rows can inject keys.
 */
function defaultTrustedKeys() {
  const map = new Map();
  for (const [kid, pubB64] of PINNED_SERVER_KEYS) {
    try {
      map.set(kid, verifyingKeyFromB64Url(pubB64));
    } catch {
      // ignore
    }
  }
  return map;
}

function verifyLicenseLease(token, trustedKeys) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed license lease token');
  }
  const [hB64, pB64, sB64] = parts;
  let header;
  try {
    header = JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8'));
  } catch {
    throw new Error('Malformed license lease token');
  }
  if (!header || header.alg !== 'EdDSA' || header.typ !== 'RASAVA-LEASE') {
    throw new Error('Unsupported lease algorithm or type');
  }
  const key = trustedKeys.get(header.kid);
  if (!key) {
    throw new Error(`Unknown signing key ID: ${header.kid}`);
  }
  const sig = Buffer.from(sB64, 'base64url');
  if (sig.length !== 64) {
    throw new Error('Invalid Ed25519 signature (possible local tampering)');
  }
  const signingInput = Buffer.from(`${hB64}.${pB64}`, 'utf8');
  if (!crypto.verify(null, signingInput, key, sig)) {
    throw new Error('Invalid Ed25519 signature (possible local tampering)');
  }
  let claims;
  try {
    claims = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8'));
  } catch {
    throw new Error('Malformed license lease token');
  }
  return { header, claims };
}

function evaluateOfflineState(leaseJwt, deviceStatus, lastSeenWallUtc, nowUtc, trustedKeys) {
  if (deviceStatus === 'REVOKED') return { state: 'REVOKED', header: null, claims: null, daysRemaining: 0 };
  if (deviceStatus === 'UNLINKED') return { state: 'UNPAIRED', header: null, claims: null, daysRemaining: 0 };

  let parsed;
  try {
    parsed = verifyLicenseLease(leaseJwt, trustedKeys);
  } catch {
    return { state: 'TAMPERED_LOCK', header: null, claims: null, daysRemaining: 0 };
  }
  const { header, claims } = parsed;

  if (nowUtc + 600 < lastSeenWallUtc) {
    return { state: 'CLOCK_TAMPER_LOCK', header, claims, daysRemaining: 0 };
  }

  const daysRemaining =
    claims.valid_until_utc > nowUtc
      ? Math.floor((claims.valid_until_utc - nowUtc + 86399) / 86400)
      : 0;

  let state;
  if (claims.status === 'SUSPENDED') state = 'SUSPENDED';
  else if (claims.status === 'CANCELLED') state = 'CANCELLED';
  else if (claims.status === 'PENDING_ACTIVATION') state = 'PENDING_ACTIVATION';
  else {
    // Active, GracePeriod, Expired, or unknown future status
    if (nowUtc <= claims.valid_until_utc) state = 'ACTIVE';
    else if (nowUtc <= claims.grace_until_utc) state = 'GRACE_PERIOD';
    else state = 'EXPIRED_LOCK';
  }

  return { state, header, claims, daysRemaining };
}

function evaluateOfflineStateBound(input, trustedKeys) {
  const res = evaluateOfflineState(
    input.leaseJwt,
    input.deviceStatus,
    input.lastSeenWallUtc,
    input.nowUtc,
    trustedKeys,
  );
  if (
    res.claims &&
    (String(res.claims.station_id) !== String(input.expectedStationId) ||
      String(res.claims.tenant_id) !== String(input.expectedTenantId) ||
      String(res.claims.outlet_id) !== String(input.expectedOutletId))
  ) {
    return { state: 'TAMPERED_LOCK', header: res.header, claims: null, daysRemaining: 0 };
  }
  return res;
}

module.exports = {
  PINNED_SERVER_KID,
  PINNED_SERVER_PUBKEY_B64,
  PINNED_SERVER_KEYS,
  DEFAULT_API_BASE_URL,
  apiBaseUrl,
  generateDeviceKeypairB64,
  signDevicePop,
  signLanChallenge,
  verifyLanMasterChallenge,
  hardwareFingerprintHash,
  verifyingKeyFromB64Url,
  isPinnedServerKeyValid,
  defaultTrustedKeys,
  verifyLicenseLease,
  evaluateOfflineState,
  evaluateOfflineStateBound,
};
