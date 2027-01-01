'use strict';

/**
 * Shared wire protocol constants for Rasava Cloud <-> Main Terminal <-> Secondary Terminal.
 * Bump `PROTOCOL_VERSION` only for breaking wire changes; additive fields stay compatible.
 */
const PROTOCOL_VERSION = 1;
const MIN_LAN_PROTOCOL_VERSION = 1;
const MIN_CLOUD_PROTOCOL_VERSION = 1;
const LATEST_SCHEMA_VERSION = 11;

const PROTOCOL_HEADER = 'x-rasava-protocol';
const MIN_PROTOCOL_HEADER = 'x-rasava-min-protocol';
const APP_VERSION_HEADER = 'x-rasava-app-version';
const CLIENT_KIND_HEADER = 'x-rasava-client-kind';
const REQUEST_ID_HEADER = 'x-request-id';
const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';

const TERMINAL_CAPABILITIES = [
  'delta_sync_v1',
  'outbox_idempotent_v1',
  'sync_deferred_v1',
  'sse_push_v1',
  'lan_idempotency_v1',
  'lan_event_seq_v1',
  'menu_2tier_v1',
];

function checkLanProtocolCompat(clientProto) {
  const ver = clientProto === null || clientProto === undefined || Number.isNaN(clientProto) ? 1 : Number(clientProto);
  if (ver < MIN_LAN_PROTOCOL_VERSION) {
    return { ok: false, error: 'This Node Terminal is too old for the Host Terminal. Update both apps.' };
  }
  return { ok: true, version: ver };
}

function negotiateProtocol(localProto, localMinPeer, peerProto, peerMinClient) {
  if (localProto < peerMinClient) return 'UPGRADE_REQUIRED';
  if (peerProto < localMinPeer) return 'PEER_TOO_OLD';
  if (localProto < peerProto) return 'SOFT_UPDATE';
  return 'COMPATIBLE';
}

module.exports = {
  PROTOCOL_VERSION,
  MIN_LAN_PROTOCOL_VERSION,
  MIN_CLOUD_PROTOCOL_VERSION,
  LATEST_SCHEMA_VERSION,
  PROTOCOL_HEADER,
  MIN_PROTOCOL_HEADER,
  APP_VERSION_HEADER,
  CLIENT_KIND_HEADER,
  REQUEST_ID_HEADER,
  IDEMPOTENCY_KEY_HEADER,
  TERMINAL_CAPABILITIES,
  checkLanProtocolCompat,
  negotiateProtocol,
};
