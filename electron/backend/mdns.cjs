'use strict';

const dgram = require('node:dgram');
const os = require('node:os');
const { PROTOCOL_VERSION, MIN_LAN_PROTOCOL_VERSION } = require('./protocol.cjs');

const MDNS_SERVICE_TYPE = '_rasava-pos._tcp.local.';
const BONJOUR_TYPE = 'rasava-pos';

function sanitizeDnsLabel(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9-]/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return (cleaned || 'rasava-pos').slice(0, 48);
}

function buildInstanceName(outletCode, stationCode) {
  const o = sanitizeDnsLabel(outletCode);
  const s = sanitizeDnsLabel(stationCode);
  return `rasava-${o}-${s}`.slice(0, 60);
}

function buildTxtProperties(outletCode, outletName, stationCode, appVersion) {
  return {
    outlet_code: String(outletCode || '').trim(),
    outlet_name: String(outletName || '').trim().slice(0, 120),
    station_code: String(stationCode || '').trim(),
    ver: String(appVersion || '0.1.0'),
    proto: String(PROTOCOL_VERSION),
    min_proto: String(MIN_LAN_PROTOCOL_VERSION),
  };
}

/**
 * Detects the Master PC's best private LAN IPv4 address without sending packets.
 */
function detectLanIp() {
  const ifaces = os.networkInterfaces();
  let fallback = null;
  for (const list of Object.values(ifaces)) {
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (info.address.startsWith('192.168.') || info.address.startsWith('10.') || /^172\.(1[6-9]|2\d|3[01])\./.test(info.address)) {
        return info.address;
      }
      if (!fallback) fallback = info.address;
    }
  }
  return fallback || '127.0.0.1';
}

function pickPreferredIpv4(addresses) {
  let fallback = null;
  for (const ip of addresses || []) {
    if (!ip || ip === '127.0.0.1' || ip === '::1' || ip === '0.0.0.0' || ip === '::') continue;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
    if (!fallback) fallback = ip;
  }
  return fallback;
}

class MdnsManager {
  constructor(appVersion = '0.1.0') {
    this.appVersion = appVersion;
    this.bonjour = null;
    this.service = null;
    this.advertised = null;
    try {
      const { Bonjour } = require('bonjour-service');
      this.bonjour = new Bonjour();
    } catch (err) {
      console.warn('mDNS daemon unavailable (falling back to manual IP discovery):', err && err.message ? err.message : err);
      this.bonjour = null;
    }
  }

  status() {
    return {
      active: Boolean(this.advertised),
      available: Boolean(this.bonjour),
      service_type: MDNS_SERVICE_TYPE,
      instance_name: this.advertised ? this.advertised.instanceName : null,
    };
  }

  startAdvertising(outletCode, outletName, stationCode, port) {
    if (!this.bonjour) return;
    this.stopAdvertising();
    const instanceName = buildInstanceName(outletCode, stationCode);
    const ip = detectLanIp();
    const hostLabel = sanitizeDnsLabel(process.env.COMPUTERNAME || process.env.HOSTNAME || os.hostname() || instanceName);
    try {
      this.service = this.bonjour.publish({
        name: instanceName,
        type: BONJOUR_TYPE,
        protocol: 'tcp',
        port: Number(port),
        host: `${hostLabel}.local`,
        txt: buildTxtProperties(outletCode, outletName, stationCode, this.appVersion),
      });
      this.advertised = {
        instanceName,
        lastIp: ip,
        outletCode: String(outletCode || ''),
        outletName: String(outletName || ''),
        stationCode: String(stationCode || ''),
        port: Number(port),
      };
      console.info(`mDNS advertising ${instanceName}.${MDNS_SERVICE_TYPE} on ${ip}:${port}`);
    } catch (err) {
      console.warn('failed to register mDNS service:', err && err.message ? err.message : err);
      this.service = null;
      this.advertised = null;
    }
  }

  refreshIfIpChanged() {
    if (!this.advertised) return;
    const currentIp = detectLanIp();
    if (this.advertised.lastIp !== currentIp) {
      console.info(`mDNS detected LAN IP change -> ${currentIp}; refreshing advertisement`);
      const { outletCode, outletName, stationCode, port } = this.advertised;
      this.startAdvertising(outletCode, outletName, stationCode, port);
    }
  }

  stopAdvertising() {
    if (this.service) {
      try {
        this.service.stop?.();
      } catch {
        // ignore
      }
      this.service = null;
    }
    this.advertised = null;
  }

  discover(timeoutMs = 1800) {
    if (!this.bonjour) return Promise.resolve([]);
    const wait = Math.min(5000, Math.max(400, Number(timeoutMs) || 1800));
    return new Promise((resolve) => {
      const found = new Map();
      let browser = null;
      try {
        browser = this.bonjour.find({ type: BONJOUR_TYPE, protocol: 'tcp' }, (svc) => {
          const ip = pickPreferredIpv4(svc.addresses || (svc.referer && svc.referer.address ? [svc.referer.address] : []));
          if (!ip) return;
          const txt = svc.txt || {};
          const outletName = String(txt.outlet_name || 'Rasava Host Terminal');
          const outletCode = String(txt.outlet_code || '');
          const stationCode = String(txt.station_code || '');
          const version = String(txt.ver || '');
          const port = Number(svc.port) || 47890;
          const key = outletCode && stationCode ? `${outletCode}:${stationCode}` : `${ip}:${port}`;
          const host = ip.includes(':') ? `[${ip}]` : ip;
          found.set(key, {
            instance_name: String(svc.name || ''),
            outlet_name: outletName,
            outlet_code: outletCode,
            station_code: stationCode,
            ip,
            port,
            base_url: `http://${host}:${port}`,
            version,
          });
        });
      } catch (err) {
        console.warn('mDNS browse failed:', err && err.message ? err.message : err);
        return resolve([]);
      }

      const timer = setTimeout(() => {
        try {
          browser?.stop?.();
        } catch {
          // ignore
        }
        const list = Array.from(found.values());
        list.sort((a, b) => a.outlet_name.localeCompare(b.outlet_name) || a.station_code.localeCompare(b.station_code));
        resolve(list);
      }, wait);
      if (timer.unref) timer.unref();
    });
  }

  shutdown() {
    this.stopAdvertising();
    if (this.bonjour) {
      try {
        this.bonjour.destroy?.();
      } catch {
        // ignore
      }
      this.bonjour = null;
    }
  }
}

// Keep unused import check clean — dgram reserved only if needed later
void dgram;

module.exports = {
  MDNS_SERVICE_TYPE,
  MdnsManager,
  detectLanIp,
  sanitizeDnsLabel,
  buildInstanceName,
  buildTxtProperties,
};
