use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use serde::Serialize;
use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::RwLock;
use std::time::{Duration, Instant};

use crate::lan_hub::detect_lan_ip;

pub const MDNS_SERVICE_TYPE: &str = "_rasava-pos._tcp.local.";

#[derive(Debug, Clone, Serialize)]
pub struct DiscoveredMaster {
    pub instance_name: String,
    pub outlet_name: String,
    pub outlet_code: String,
    pub station_code: String,
    pub ip: String,
    pub port: u16,
    pub base_url: String,
    pub version: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct MdnsStatus {
    pub active: bool,
    pub available: bool,
    pub service_type: &'static str,
    pub instance_name: Option<String>,
}

struct AdvertiseState {
    fullname: String,
    instance_name: String,
    last_ip: String,
    outlet_code: String,
    outlet_name: String,
    station_code: String,
    port: u16,
}

pub struct MdnsManager {
    daemon: Option<ServiceDaemon>,
    advertised: RwLock<Option<AdvertiseState>>,
}

impl MdnsManager {
    pub fn new() -> Self {
        let daemon = match ServiceDaemon::new() {
            Ok(d) => Some(d),
            Err(e) => {
                tracing::warn!("mDNS daemon unavailable (falling back to manual IP discovery): {e}");
                None
            }
        };
        Self {
            daemon,
            advertised: RwLock::new(None),
        }
    }

    pub fn status(&self) -> MdnsStatus {
        let adv = self.advertised.read().ok().and_then(|r| {
            r.as_ref().map(|a| a.instance_name.clone())
        });
        MdnsStatus {
            active: adv.is_some(),
            available: self.daemon.is_some(),
            service_type: MDNS_SERVICE_TYPE,
            instance_name: adv,
        }
    }

    pub fn start_advertising(&self, outlet_code: &str, outlet_name: &str, station_code: &str, port: u16) {
        let Some(daemon) = &self.daemon else {
            return;
        };
        // Cleanly replace any prior advertisement
        self.stop_advertising();

        let instance_name = build_instance_name(outlet_code, station_code);
        let host_label = sanitize_dns_label(
            &std::env::var("COMPUTERNAME")
                .or_else(|_| std::env::var("HOSTNAME"))
                .unwrap_or_else(|_| instance_name.clone()),
        );
        let host_name = format!("{host_label}.local.");
        let ip = detect_lan_ip();
        let props: HashMap<String, String> = build_txt_properties(outlet_code, outlet_name, station_code)
            .into_iter()
            .map(|(k, v)| (k.to_string(), v))
            .collect();

        let info = match ServiceInfo::new(MDNS_SERVICE_TYPE, &instance_name, &host_name, &ip, port, props) {
            Ok(s) => s.enable_addr_auto(),
            Err(e) => {
                tracing::warn!("failed to construct mDNS ServiceInfo: {e}");
                return;
            }
        };
        let fullname = info.get_fullname().to_string();
        match daemon.register(info) {
            Ok(()) => {
                tracing::info!("mDNS advertising {fullname} on {ip}:{port}");
                if let Ok(mut w) = self.advertised.write() {
                    *w = Some(AdvertiseState {
                        fullname,
                        instance_name,
                        last_ip: ip,
                        outlet_code: outlet_code.to_string(),
                        outlet_name: outlet_name.to_string(),
                        station_code: station_code.to_string(),
                        port,
                    });
                }
            }
            Err(e) => {
                tracing::warn!("failed to register mDNS service: {e}");
            }
        }
    }

    /// Re-registers the mDNS record if the host's LAN IP changed (e.g., DHCP renewal, Wi-Fi switch, wake from sleep).
    pub fn refresh_if_ip_changed(&self) {
        let current_ip = detect_lan_ip();
        let refresh_args = self.advertised.read().ok().and_then(|r| {
            r.as_ref().and_then(|a| {
                if a.last_ip != current_ip {
                    Some((a.outlet_code.clone(), a.outlet_name.clone(), a.station_code.clone(), a.port))
                } else {
                    None
                }
            })
        });
        if let Some((outlet_code, outlet_name, station_code, port)) = refresh_args {
            tracing::info!("mDNS detected LAN IP change -> {current_ip}; refreshing advertisement");
            self.start_advertising(&outlet_code, &outlet_name, &station_code, port);
        }
    }

    pub fn stop_advertising(&self) {
        let prev = self.advertised.write().ok().and_then(|mut w| w.take());
        if let (Some(daemon), Some(adv)) = (&self.daemon, prev) {
            if let Err(e) = daemon.unregister(&adv.fullname) {
                tracing::warn!("failed to unregister mDNS service {}: {e}", adv.fullname);
            } else {
                tracing::info!("mDNS stopped advertising {}", adv.fullname);
            }
        }
    }

    pub fn discover(&self, timeout_ms: u64) -> Vec<DiscoveredMaster> {
        let Some(daemon) = &self.daemon else {
            return Vec::new();
        };
        let receiver = match daemon.browse(MDNS_SERVICE_TYPE) {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!("mDNS browse failed: {e}");
                return Vec::new();
            }
        };

        let deadline = Instant::now() + Duration::from_millis(timeout_ms.clamp(400, 5000));
        let mut found: HashMap<String, DiscoveredMaster> = HashMap::new();

        while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
            match receiver.recv_timeout(remaining) {
                Ok(ServiceEvent::ServiceResolved(resolved)) => {
                    let Some(ip) = pick_preferred_ipv4(resolved.get_addresses()) else {
                        continue;
                    };
                    let props = resolved.get_properties();
                    let outlet_name = props
                        .get_property_val_str("outlet_name")
                        .unwrap_or("Rasava Host Terminal")
                        .to_string();
                    let outlet_code = props
                        .get_property_val_str("outlet_code")
                        .unwrap_or("")
                        .to_string();
                    let station_code = props
                        .get_property_val_str("station_code")
                        .unwrap_or("")
                        .to_string();
                    let version = props
                        .get_property_val_str("ver")
                        .unwrap_or("")
                        .to_string();
                    let port = resolved.get_port();
                    let ip_str = ip.to_string();
                    let instance_name = resolved
                        .get_fullname()
                        .trim_end_matches(&format!(".{MDNS_SERVICE_TYPE}"))
                        .to_string();

                    let key = if !station_code.is_empty() && !outlet_code.is_empty() {
                        format!("{outlet_code}:{station_code}")
                    } else {
                        format!("{ip_str}:{port}")
                    };

                    found.insert(
                        key,
                        DiscoveredMaster {
                            instance_name,
                            outlet_name,
                            outlet_code,
                            station_code,
                            base_url: format!("http://{ip_str}:{port}"),
                            ip: ip_str,
                            port,
                            version,
                        },
                    );
                }
                Ok(_) => continue,
                Err(_) => break,
            }
        }

        let _ = daemon.stop_browse(MDNS_SERVICE_TYPE);
        let mut list: Vec<DiscoveredMaster> = found.into_values().collect();
        list.sort_by(|a, b| a.outlet_name.cmp(&b.outlet_name).then(a.station_code.cmp(&b.station_code)));
        list
    }

    pub fn shutdown(&self) {
        self.stop_advertising();
        if let Some(daemon) = &self.daemon {
            let _ = daemon.shutdown();
        }
    }
}

fn sanitize_dns_label(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '-' })
        .collect();
    let trimmed = cleaned.trim_matches('-').to_ascii_lowercase();
    if trimmed.is_empty() {
        "rasava-pos".into()
    } else {
        trimmed.chars().take(48).collect()
    }
}

fn build_instance_name(outlet_code: &str, station_code: &str) -> String {
    let o = sanitize_dns_label(outlet_code);
    let s = sanitize_dns_label(station_code);
    format!("rasava-{o}-{s}").chars().take(60).collect()
}

fn build_txt_properties(outlet_code: &str, outlet_name: &str, station_code: &str) -> Vec<(&'static str, String)> {
    vec![
        ("outlet_code", outlet_code.trim().to_string()),
        ("outlet_name", outlet_name.trim().chars().take(120).collect()),
        ("station_code", station_code.trim().to_string()),
        ("ver", env!("CARGO_PKG_VERSION").to_string()),
        ("proto", crate::protocol::PROTOCOL_VERSION.to_string()),
        ("min_proto", crate::protocol::MIN_LAN_PROTOCOL_VERSION.to_string()),
    ]
}

fn pick_preferred_ipv4<'a, I>(addrs: I) -> Option<IpAddr>
where
    I: IntoIterator<Item = &'a mdns_sd::ScopedIp>,
{
    let mut fallback: Option<IpAddr> = None;
    for scoped in addrs {
        let ip = scoped.to_ip_addr();
        if ip.is_loopback() || ip.is_unspecified() {
            continue;
        }
        if ip.is_ipv4() {
            return Some(ip);
        }
        if fallback.is_none() {
            fallback = Some(ip);
        }
    }
    fallback
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_instance_name_and_dns_labels() {
        assert_eq!(build_instance_name("OUT 01", "STN_01"), "rasava-out-01-stn-01");
        assert_eq!(sanitize_dns_label("___"), "rasava-pos");
    }

    #[test]
    fn txt_properties_contain_only_public_metadata() {
        let props = build_txt_properties("OUT-1", "Rasava Main", "STN-01");
        assert_eq!(props.len(), 6);
        assert!(props.iter().any(|(k, v)| *k == "outlet_code" && v == "OUT-1"));
        assert!(props.iter().any(|(k, v)| *k == "outlet_name" && v == "Rasava Main"));
        assert!(props.iter().any(|(k, v)| *k == "station_code" && v == "STN-01"));
        assert!(props.iter().any(|(k, _)| *k == "ver"));
        assert!(props.iter().any(|(k, _)| *k == "proto"));
        assert!(props.iter().any(|(k, _)| *k == "min_proto"));
    }
}
