'use strict';

/**
 * OS-level secret wrapping for the Master Station's Ed25519 private key and station token.
 * Matches Rust bridge's `dpapi:v1:` format (`CryptProtectData` / `CryptUnprotectData` with
 * current-user scope and entropy `rasava:master-key:v1`) via `koffi` on Windows so existing
 * SQLite databases created by the old Rust bridge decrypt seamlessly.
 */

const DPAPI_PREFIX = 'dpapi:v1:';
const ENTROPY = Buffer.from('rasava:master-key:v1', 'utf8');
const CRYPTPROTECT_UI_FORBIDDEN = 0x1;

let winApi = null;
let winApiTried = false;

function getWinDpapi() {
  if (process.platform !== 'win32') return null;
  if (winApiTried) return winApi;
  winApiTried = true;
  try {
    const koffi = require('koffi');
    const crypt32 = koffi.load('crypt32.dll');
    const kernel32 = koffi.load('kernel32.dll');

    const DATA_BLOB = koffi.struct('DATA_BLOB', {
      cbData: 'uint32',
      pbData: 'void *',
    });

    const CryptProtectData = crypt32.func('int __stdcall CryptProtectData(const DATA_BLOB *pDataIn, const char16_t *szDataDescr, const DATA_BLOB *pOptionalEntropy, void *pvReserved, void *pPromptStruct, uint32 dwFlags, _Out_ DATA_BLOB *pDataOut)');
    const CryptUnprotectData = crypt32.func('int __stdcall CryptUnprotectData(const DATA_BLOB *pDataIn, void **ppszDataDescr, const DATA_BLOB *pOptionalEntropy, void *pvReserved, void *pPromptStruct, uint32 dwFlags, _Out_ DATA_BLOB *pDataOut)');
    const LocalFree = kernel32.func('void * __stdcall LocalFree(void *hMem)');

    winApi = { koffi, CryptProtectData, CryptUnprotectData, LocalFree };
  } catch (err) {
    console.warn('DPAPI koffi binding unavailable:', err && err.message ? err.message : err);
    winApi = null;
  }
  return winApi;
}

function protectWin(plaintext) {
  const api = getWinDpapi();
  if (!api) return null;
  const input = Buffer.from(String(plaintext), 'utf8');
  const inBlob = { cbData: input.length, pbData: input };
  const entropyBlob = { cbData: ENTROPY.length, pbData: ENTROPY };
  const outBlob = { cbData: 0, pbData: null };
  const ok = api.CryptProtectData(inBlob, null, entropyBlob, null, null, CRYPTPROTECT_UI_FORBIDDEN, outBlob);
  if (!ok || !outBlob.pbData) {
    throw new Error('DPAPI CryptProtectData failed');
  }
  try {
    const cipher = Buffer.from(api.koffi.decode(outBlob.pbData, 'uint8', outBlob.cbData));
    return `${DPAPI_PREFIX}${cipher.toString('base64')}`;
  } finally {
    api.LocalFree(outBlob.pbData);
  }
}

function unprotectWin(stored) {
  const api = getWinDpapi();
  if (!api) return null;
  const b64 = stored.slice(DPAPI_PREFIX.length);
  const cipher = Buffer.from(b64, 'base64');
  const inBlob = { cbData: cipher.length, pbData: cipher };
  const entropyBlob = { cbData: ENTROPY.length, pbData: ENTROPY };
  const outBlob = { cbData: 0, pbData: null };
  const ok = api.CryptUnprotectData(inBlob, null, entropyBlob, null, null, CRYPTPROTECT_UI_FORBIDDEN, outBlob);
  if (!ok || !outBlob.pbData) {
    throw new Error('DPAPI CryptUnprotectData failed');
  }
  try {
    const bytes = Buffer.from(api.koffi.decode(outBlob.pbData, 'uint8', outBlob.cbData));
    return bytes.toString('utf8');
  } finally {
    api.LocalFree(outBlob.pbData);
  }
}

function protectSecret(plaintext) {
  if (!plaintext) return '';
  const str = String(plaintext);
  if (str.startsWith(DPAPI_PREFIX)) return str;
  if (process.platform === 'win32') {
    try {
      const wrapped = protectWin(str);
      if (wrapped) return wrapped;
    } catch (err) {
      console.warn('DPAPI protect failed, falling back to plain storage:', err.message);
    }
  }
  return str;
}

function unprotectSecret(stored) {
  if (!stored) return '';
  const str = String(stored);
  if (!str.startsWith(DPAPI_PREFIX)) return str;
  if (process.platform === 'win32') {
    try {
      const plain = unprotectWin(str);
      if (plain !== null) return plain;
    } catch (err) {
      console.warn('DPAPI unprotect failed:', err.message);
      return '';
    }
    return '';
  }
  return str.slice(DPAPI_PREFIX.length);
}

module.exports = { DPAPI_PREFIX, protectSecret, unprotectSecret };
