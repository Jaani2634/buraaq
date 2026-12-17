//! Buraaq IP Shield (v1.1): per-account fail-closed proxy lock + leak test.
//!
//! The lock is opt-in per account (`AccountRecord.ip_shield_lock`, default
//! off, so original behavior is unchanged until the user enables it).
//! When the lock is ON and the account has a proxy configured (single proxy
//! URL or proxy pool), a proxy resolution / local-bridge failure must block
//! the connection instead of silently falling back to a direct connection.
//!
//! Enforcement points:
//! - `SessionManager::resolve_account_effective_proxy` wraps its result with
//!   [`enforce_ip_shield_lock`], so every caller that propagates the error
//!   with `?` (WebView creation/navigation, mobile session open, most
//!   protocol HTTP sends) is fail-closed.
//! - Call sites that historically swallowed the resolution error into
//!   "no proxy" (`.ok().flatten()`) use [`proxy_or_block`] so a locked
//!   account is skipped/blocked there instead of going direct.
//! - Desktop popup windows get no proxy configuration on any platform, so
//!   they are denied while the lock is on (see webview_lifecycle).
//! - Linux desktop WebViews get no per-account proxy at all in the current
//!   code, so opening one is blocked while the lock is on.
//!
//! This module does not bypass any account or feature gating, and it does
//! not make traffic undetectable; it only refuses to fall back to direct.

use crate::providers::ProviderId;
use crate::session_manager::SessionManager;
use crate::storage::{normalize_uuid, now_ms, AccountRecord, AccountsStoreFile};
use serde::Serialize;
use std::sync::Arc;
use std::time::Duration;

/// True when the account has any proxy configured (pool binding or a
/// non-empty single proxy URL). The lock only has something to protect
/// when this is true.
pub fn account_has_proxy_configured(account: &AccountRecord) -> bool {
  account
    .proxy_pool_id
    .as_deref()
    .is_some_and(|id| !id.trim().is_empty())
    || account
      .proxy_url
      .as_deref()
      .is_some_and(|url| !url.trim().is_empty())
}

/// True when the kill switch should actively block direct fallback.
pub fn ip_shield_armed(account: &AccountRecord) -> bool {
  account.ip_shield_lock && account_has_proxy_configured(account)
}

fn shield_block_error(detail: &str) -> String {
  format!(
    "IP Shield lock is on for this account and its proxy could not be used, \
     so the connection was blocked instead of going direct. ({detail})"
  )
}

/// Wrap a proxy-resolution result with the kill switch.
///
/// - Lock off, or no proxy configured: result is returned unchanged
///   (original behavior).
/// - Lock on + proxy configured + resolution error: error (blocked).
/// - Lock on + proxy configured + resolved to "no proxy": error (blocked).
///   This should not normally happen, but it is exactly the silent-direct
///   case the lock exists to prevent.
pub fn enforce_ip_shield_lock(
  account: &AccountRecord,
  resolved: Result<Option<url::Url>, String>,
) -> Result<Option<url::Url>, String> {
  if !ip_shield_armed(account) {
    return resolved;
  }
  match resolved {
    Ok(Some(proxy)) => Ok(Some(proxy)),
    Ok(None) => Err(shield_block_error(
      "a proxy is configured but resolution returned no proxy",
    )),
    Err(err) => Err(shield_block_error(&err)),
  }
}

/// For call sites that historically turned a resolution error into
/// "no proxy" (direct). Locked accounts get an error the caller must
/// treat as "block/skip this account"; unlocked accounts keep the
/// original fallback behavior.
pub fn proxy_or_block(
  account: &AccountRecord,
  resolved: Result<Option<url::Url>, String>,
) -> Result<Option<url::Url>, String> {
  if ip_shield_armed(account) {
    enforce_ip_shield_lock(account, resolved)
  } else {
    Ok(resolved.ok().flatten())
  }
}

/// Redact a proxy URL to `scheme://host:port` for display/logging.
/// Credentials are never included.
pub fn redacted_proxy_endpoint(proxy: &url::Url) -> Option<String> {
  let host = proxy.host_str()?;
  let port = proxy.port_or_known_default()?;
  let host = if host.contains(':') && !host.starts_with('[') {
    format!("[{host}]")
  } else {
    host.to_string()
  };
  Some(format!("{}://{host}:{port}", proxy.scheme()))
}

/// Best-effort device timezone (IANA name) without extra dependencies.
/// Covers TZ env and the /etc/localtime symlink (Linux/macOS). Returns
/// None on Windows/Android/iOS and when detection fails; the frontend
/// should prefer `Intl.DateTimeFormat().resolvedOptions().timeZone`
/// there and only use this as a fallback/comparison value.
pub fn device_timezone() -> Option<String> {
  if let Ok(tz) = std::env::var("TZ") {
    let tz = tz.trim().trim_start_matches(':').trim();
    if tz.contains('/') && !tz.contains("..") {
      return Some(tz.to_string());
    }
  }
  #[cfg(unix)]
  {
    if let Ok(target) = std::fs::read_link("/etc/localtime") {
      let path = target.to_string_lossy().replace('\\', "/");
      if let Some(idx) = path.rfind("zoneinfo/") {
        let name = &path[idx + "zoneinfo/".len()..];
        if name.contains('/') && !name.contains("..") {
          return Some(name.to_string());
        }
      }
    }
  }
  None
}

/// Init script injected into account WebViews while the lock is armed.
/// Removes the WebRTC peer-connection constructors so pages cannot open
/// UDP paths that bypass the HTTP proxy. This is a JS-level guard, not an
/// engine policy: it runs at document creation on desktop (all frames via
/// the platform WebView), but a determined page may still find other
/// network paths, and voice/video features that need WebRTC will break
/// while the lock is on. That trade-off is the point of the lock.
pub const WEBRTC_GUARD_INIT_JS: &str = r#"(() => {
  try {
    const kill = (obj, key) => {
      try {
        Object.defineProperty(obj, key, {
          value: undefined,
          writable: false,
          configurable: false,
        });
      } catch (_) {
        try { delete obj[key]; } catch (_) {}
        try { obj[key] = undefined; } catch (_) {}
      }
    };
    kill(window, 'RTCPeerConnection');
    kill(window, 'webkitRTCPeerConnection');
    kill(window, 'mozRTCPeerConnection');
    kill(window, 'RTCDataChannel');
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      // Keep getUserMedia itself (camera/mic permission UX stays normal);
      // without RTCPeerConnection there is no peer path to leak through.
    }
  } catch (_) {}
})();"#;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IpShieldStatus {
  pub provider_id: String,
  pub uuid: String,
  pub lock_enabled: bool,
  pub proxy_configured: bool,
  /// "pool" | "single" | "none"
  pub proxy_kind: String,
  pub proxy_pool_id: Option<String>,
  /// Redacted configured endpoint (scheme://host:port) for single-proxy
  /// accounts; null for pool accounts (node chosen at resolve time) and
  /// when no proxy is configured. Never contains credentials.
  pub configured_proxy_endpoint: Option<String>,
  pub account_timezone: Option<String>,
  pub device_timezone: Option<String>,
  /// lock_enabled && proxy_configured
  pub protected: bool,
  /// Human-readable warning when the lock is on but cannot protect
  /// (no proxy configured), otherwise null.
  pub warning: Option<String>,
}

fn configured_single_proxy_endpoint(account: &AccountRecord) -> Option<String> {
  let raw = account.proxy_url.as_deref()?.trim();
  if raw.is_empty() {
    return None;
  }
  let resolved = crate::platform::resolve_proxy_url_template_with_session(
    raw,
    account.provider_id.as_str(),
    &account.uuid,
    Some(&account.alias),
    account.proxy_session_nonce.as_deref(),
    false,
  );
  let parsed = crate::platform::parse_account_proxy(&resolved)
    .ok()
    .flatten()?;
  redacted_proxy_endpoint(&parsed)
}

pub fn status_for_account(_store: &AccountsStoreFile, account: &AccountRecord) -> IpShieldStatus {
  let proxy_configured = account_has_proxy_configured(account);
  let pool_id = account
    .proxy_pool_id
    .as_deref()
    .map(str::trim)
    .filter(|id| !id.is_empty())
    .map(ToString::to_string);
  let proxy_kind = if pool_id.is_some() {
    "pool"
  } else if proxy_configured {
    "single"
  } else {
    "none"
  }
  .to_string();
  let warning = if account.ip_shield_lock && !proxy_configured {
    Some(
      "IP Shield lock is on but no proxy is configured for this account, \
       so there is nothing to fail closed to. Set a proxy or turn the lock off."
        .to_string(),
    )
  } else {
    None
  };
  IpShieldStatus {
    provider_id: account.provider_id.as_str().to_string(),
    uuid: account.uuid.clone(),
    lock_enabled: account.ip_shield_lock,
    proxy_configured,
    proxy_kind,
    proxy_pool_id: pool_id,
    configured_proxy_endpoint: if proxy_configured {
      configured_single_proxy_endpoint(account)
    } else {
      None
    },
    account_timezone: account.timezone.clone(),
    device_timezone: device_timezone(),
    protected: account.ip_shield_lock && proxy_configured,
    warning,
  }
}

fn parse_account_ref(raw_provider: &str, raw_uuid: &str) -> Result<(ProviderId, String), String> {
  let provider_id =
    ProviderId::parse(raw_provider).ok_or_else(|| "Invalid provider id".to_string())?;
  let uuid = normalize_uuid(raw_uuid).ok_or_else(|| "Invalid account UUID".to_string())?;
  Ok((provider_id, uuid))
}

pub async fn get_ip_shield_status(
  mgr: &Arc<SessionManager>,
  raw_provider: &str,
  raw_uuid: &str,
) -> Result<IpShieldStatus, String> {
  let (provider_id, uuid) = parse_account_ref(raw_provider, raw_uuid)?;
  let locked = mgr.inner.lock().await;
  let account = locked
    .store
    .accounts
    .iter()
    .find(|a| a.provider_id == provider_id && a.uuid == uuid)
    .ok_or_else(|| "Account not found".to_string())?;
  Ok(status_for_account(&locked.store, account))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IpShieldLeakTestResult {
  pub provider_id: String,
  pub uuid: String,
  pub lock_enabled: bool,
  pub proxy_configured: bool,
  /// True when the measurement request actually went through the account
  /// proxy. False means either a direct baseline measurement (no proxy
  /// configured) or a failed/blocked test (see `error`).
  pub proxy_used: bool,
  /// Redacted effective proxy endpoint the HTTP client used
  /// (scheme://host:port, no credentials). For pool/bridged proxies this
  /// is the local bridge endpoint (127.0.0.1:port), not the upstream node.
  pub proxy_endpoint: Option<String>,
  /// Redacted configured upstream endpoint for single-proxy accounts.
  pub configured_proxy_endpoint: Option<String>,
  pub ip: Option<String>,
  pub country: Option<String>,
  pub country_code: Option<String>,
  pub region: Option<String>,
  pub city: Option<String>,
  /// Timezone reported for the exit IP by the geo endpoint.
  pub timezone: Option<String>,
  pub isp: Option<String>,
  pub org: Option<String>,
  pub asn: Option<String>,
  /// Heuristic only (org/ISP keyword match). Null when no geo data.
  pub is_datacenter_guess: Option<bool>,
  pub account_timezone: Option<String>,
  pub device_timezone: Option<String>,
  /// Geo endpoint that produced the result (or was attempted last).
  pub endpoint: Option<String>,
  pub measured_at_ms: u64,
  pub error: Option<String>,
}

const LEAK_TEST_ENDPOINTS: &[&str] = &["https://ipwho.is/", "https://ipinfo.io/json"];

const DATACENTER_KEYWORDS: &[&str] = &[
  "hosting",
  "datacenter",
  "data center",
  "data-center",
  "cloud",
  "vps",
  "dedicated server",
  "amazon",
  "aws",
  "google cloud",
  "microsoft azure",
  "azure",
  "digitalocean",
  "linode",
  "vultr",
  "ovh",
  "hetzner",
  "oracle cloud",
  "alibaba",
  "tencent cloud",
  "leaseweb",
  "m247",
  "datacamp",
  "choopa",
  "contabo",
  "ionos",
  "godaddy",
  "namecheap",
  "hostinger",
  "scaleway",
  "upcloud",
  "kamatera",
  "racknerd",
  "cogent",
  "hurricane electric",
];

pub fn datacenter_guess(org: Option<&str>, isp: Option<&str>) -> Option<bool> {
  let haystack = format!(
    "{} {}",
    org.unwrap_or_default().to_ascii_lowercase(),
    isp.unwrap_or_default().to_ascii_lowercase()
  );
  if haystack.trim().is_empty() {
    return None;
  }
  Some(
    DATACENTER_KEYWORDS
      .iter()
      .any(|keyword| haystack.contains(keyword)),
  )
}

#[derive(Debug, Default)]
struct GeoInfo {
  ip: Option<String>,
  country: Option<String>,
  country_code: Option<String>,
  region: Option<String>,
  city: Option<String>,
  timezone: Option<String>,
  isp: Option<String>,
  org: Option<String>,
  asn: Option<String>,
}

fn json_str(value: &serde_json::Value, key: &str) -> Option<String> {
  value
    .get(key)
    .and_then(|v| v.as_str())
    .map(str::trim)
    .filter(|s| !s.is_empty())
    .map(ToString::to_string)
}

/// Parse ipwho.is and ipinfo.io response shapes defensively; every field
/// is optional and unknown shapes yield an error instead of fake data.
fn parse_geo_response(value: &serde_json::Value) -> Result<GeoInfo, String> {
  if value.get("success").and_then(|v| v.as_bool()) == Some(false) {
    let message = json_str(value, "message").unwrap_or_else(|| "geo lookup failed".to_string());
    return Err(message);
  }
  if value
    .get("error")
    .is_some_and(|v| !v.is_null() && v.as_bool() != Some(false))
  {
    let message = json_str(value, "message")
      .or_else(|| json_str(value, "reason"))
      .unwrap_or_else(|| "geo lookup failed".to_string());
    return Err(message);
  }
  let ip = json_str(value, "ip").ok_or_else(|| "geo response had no IP".to_string())?;
  let connection = value.get("connection");
  let timezone =
    json_str(value, "timezone").or_else(|| value.get("timezone").and_then(|tz| json_str(tz, "id")));
  // ipinfo.io packs ASN into org: "AS13335 Cloudflare, Inc."
  let raw_org = connection
    .and_then(|c| json_str(c, "org"))
    .or_else(|| json_str(value, "org"));
  let (asn_from_org, org) = match raw_org.as_deref() {
    Some(org) => match org.split_once(' ') {
      Some((head, rest))
        if head.len() > 2
          && head.starts_with("AS")
          && head[2..].bytes().all(|b| b.is_ascii_digit()) =>
      {
        (Some(head.to_string()), Some(rest.trim().to_string()))
      }
      _ => (None, Some(org.to_string())),
    },
    None => (None, None),
  };
  let asn = connection
    .and_then(|c| c.get("asn"))
    .and_then(|v| {
      v.as_u64()
        .map(|n| format!("AS{n}"))
        .or_else(|| v.as_str().map(ToString::to_string))
    })
    .or(asn_from_org);
  Ok(GeoInfo {
    ip: Some(ip),
    country: json_str(value, "country").or_else(|| json_str(value, "country_name")),
    country_code: json_str(value, "country_code"),
    region: json_str(value, "region"),
    city: json_str(value, "city"),
    timezone,
    isp: connection.and_then(|c| json_str(c, "isp")),
    org,
    asn,
  })
}

pub async fn run_ip_shield_leak_test(
  mgr: &Arc<SessionManager>,
  raw_provider: &str,
  raw_uuid: &str,
) -> Result<IpShieldLeakTestResult, String> {
  let (provider_id, uuid) = parse_account_ref(raw_provider, raw_uuid)?;
  let (account, resolved) = {
    let locked = mgr.inner.lock().await;
    let account = locked
      .store
      .accounts
      .iter()
      .find(|a| a.provider_id == provider_id && a.uuid == uuid)
      .cloned()
      .ok_or_else(|| "Account not found".to_string())?;
    // resolve_account_effective_proxy already applies the kill switch:
    // locked + configured + failure comes back as Err here.
    let resolved = SessionManager::resolve_account_effective_proxy(&locked.store, &account);
    (account, resolved)
  };

  let mut result = IpShieldLeakTestResult {
    provider_id: account.provider_id.as_str().to_string(),
    uuid: account.uuid.clone(),
    lock_enabled: account.ip_shield_lock,
    proxy_configured: account_has_proxy_configured(&account),
    proxy_used: false,
    proxy_endpoint: None,
    configured_proxy_endpoint: configured_single_proxy_endpoint(&account),
    ip: None,
    country: None,
    country_code: None,
    region: None,
    city: None,
    timezone: None,
    isp: None,
    org: None,
    asn: None,
    is_datacenter_guess: None,
    account_timezone: account.timezone.clone(),
    device_timezone: device_timezone(),
    endpoint: None,
    measured_at_ms: now_ms(),
    error: None,
  };

  // Fail closed for the test itself: when a proxy is configured but cannot
  // be resolved/bridged, report the error instead of measuring direct and
  // presenting the real IP as if it were the proxy exit. A direct baseline
  // is only measured when no proxy is configured at all.
  let upstream = match resolved {
    Ok(proxy) => proxy,
    Err(err) => {
      result.error = Some(err);
      return Ok(result);
    }
  };
  let effective = match upstream.as_ref() {
    Some(proxy) => match crate::proxy_bridge::resolve_local_http_proxy(proxy) {
      Ok(effective) => Some(effective),
      Err(err) => {
        result.error = Some(format!(
          "Proxy bridge failed, leak test was not run direct. ({err})"
        ));
        return Ok(result);
      }
    },
    None => None,
  };

  let mut builder = crate::platform::new_reqwest_client_builder()
    .no_proxy()
    .user_agent("Buraaq-IP-Shield/1.1")
    .connect_timeout(Duration::from_secs(6))
    .timeout(Duration::from_secs(12));
  if let Some(effective) = effective.as_ref() {
    let proxy = match reqwest::Proxy::all(effective.as_str()) {
      Ok(proxy) => proxy,
      Err(err) => {
        result.error = Some(format!("Could not build proxy client: {err}"));
        return Ok(result);
      }
    };
    builder = builder.proxy(proxy);
    result.proxy_used = true;
    result.proxy_endpoint = redacted_proxy_endpoint(effective);
  }
  let client = match builder.build() {
    Ok(client) => client,
    Err(err) => {
      result.error = Some(format!("Could not build HTTP client: {err}"));
      return Ok(result);
    }
  };

  let mut last_error: Option<String> = None;
  for endpoint in LEAK_TEST_ENDPOINTS {
    result.endpoint = Some(endpoint.to_string());
    match client.get(*endpoint).send().await {
      Ok(response) => {
        let status = response.status();
        match response.json::<serde_json::Value>().await {
          Ok(value) => match parse_geo_response(&value) {
            Ok(geo) => {
              result.is_datacenter_guess = datacenter_guess(geo.org.as_deref(), geo.isp.as_deref());
              result.ip = geo.ip;
              result.country = geo.country;
              result.country_code = geo.country_code;
              result.region = geo.region;
              result.city = geo.city;
              result.timezone = geo.timezone;
              result.isp = geo.isp;
              result.org = geo.org;
              result.asn = geo.asn;
              result.measured_at_ms = now_ms();
              result.error = None;
              return Ok(result);
            }
            Err(err) => last_error = Some(format!("{endpoint}: {err} (HTTP {status})")),
          },
          Err(err) => last_error = Some(format!("{endpoint}: invalid response: {err}")),
        }
      }
      Err(err) => {
        // Never include the proxy URL (it may carry credentials) in errors.
        let hint = if err.is_timeout() {
          "request timed out"
        } else if err.is_connect() {
          "connection failed (endpoint or proxy unreachable, or tunnel refused)"
        } else {
          "request failed"
        };
        last_error = Some(format!("{endpoint}: {hint}"));
      }
    }
  }
  result.measured_at_ms = now_ms();
  result.error =
    Some(last_error.unwrap_or_else(|| "Leak test failed for an unknown reason".to_string()));
  Ok(result)
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::storage::AuthState;

  fn test_account(proxy_url: Option<&str>, pool_id: Option<&str>, lock: bool) -> AccountRecord {
    AccountRecord {
      provider_id: ProviderId::parse("muse").expect("builtin provider"),
      uuid: "550e8400-e29b-41d4-a716-446655440000".to_string(),
      alias: "test".to_string(),
      created_at_ms: 0,
      auto_alias: false,
      proxy_url: proxy_url.map(ToString::to_string),
      proxy_via_relay: false,
      proxy_pool_id: pool_id.map(ToString::to_string),
      proxy_pool_node_id: None,
      proxy_session_nonce: None,
      timezone: None,
      avatar_url: None,
      quota_text: None,
      quota_percent: None,
      quota_detail: None,
      auth_state: AuthState::LoggedOut,
      auth_updated_at_ms: 0,
      cookie_expires_at_ms: None,
      cookie_session_only: false,
      lightweight_chat: false,
      ip_shield_lock: lock,
      cue_agents: Vec::new(),
      active_cue_agent_uid: None,
    }
  }

  #[test]
  fn lock_off_keeps_original_fallback() {
    let account = test_account(Some("http://127.0.0.1:7890"), None, false);
    assert_eq!(
      proxy_or_block(&account, Err("boom".to_string())).unwrap(),
      None
    );
    assert!(enforce_ip_shield_lock(&account, Err("boom".to_string())).is_err());
  }

  #[test]
  fn lock_on_blocks_resolution_error_and_missing_proxy() {
    let account = test_account(Some("http://127.0.0.1:7890"), None, true);
    assert!(proxy_or_block(&account, Err("boom".to_string())).is_err());
    assert!(enforce_ip_shield_lock(&account, Ok(None)).is_err());
    let proxy = url::Url::parse("http://127.0.0.1:7890").unwrap();
    assert_eq!(
      enforce_ip_shield_lock(&account, Ok(Some(proxy.clone()))).unwrap(),
      Some(proxy)
    );
  }

  #[test]
  fn lock_on_without_proxy_is_not_armed() {
    let account = test_account(None, None, true);
    assert!(!ip_shield_armed(&account));
    assert_eq!(enforce_ip_shield_lock(&account, Ok(None)).unwrap(), None);
    let status = status_for_account(&AccountsStoreFile::default(), &account);
    assert!(status.lock_enabled);
    assert!(!status.protected);
    assert!(status.warning.is_some());
  }

  #[test]
  fn pool_binding_counts_as_configured() {
    let account = test_account(None, Some("pool-1"), true);
    assert!(ip_shield_armed(&account));
    let status = status_for_account(&AccountsStoreFile::default(), &account);
    assert_eq!(status.proxy_kind, "pool");
    assert!(status.protected);
    assert_eq!(status.configured_proxy_endpoint, None);
  }

  #[test]
  fn redaction_never_includes_credentials() {
    let proxy = url::Url::parse("socks5://user:secret@proxy.example.com:1080").unwrap();
    assert_eq!(
      redacted_proxy_endpoint(&proxy).as_deref(),
      Some("socks5://proxy.example.com:1080")
    );
    let account = test_account(
      Some("http://user:secret@proxy.example.com:8080"),
      None,
      true,
    );
    let status = status_for_account(&AccountsStoreFile::default(), &account);
    assert_eq!(
      status.configured_proxy_endpoint.as_deref(),
      Some("http://proxy.example.com:8080")
    );
  }

  #[test]
  fn datacenter_heuristic_keywords() {
    assert_eq!(
      datacenter_guess(Some("Hetzner Online GmbH"), None),
      Some(true)
    );
    assert_eq!(
      datacenter_guess(Some("Pakistan Telecommunication Company"), Some("PTCL")),
      Some(false)
    );
    assert_eq!(datacenter_guess(None, None), None);
  }

  #[test]
  fn parses_ipwho_and_ipinfo_shapes() {
    let ipwho = serde_json::json!({
      "ip": "203.0.113.10", "success": true, "country": "Germany",
      "country_code": "DE", "region": "Bavaria", "city": "Nuremberg",
      "connection": {"asn": 24940, "org": "Hetzner Online GmbH", "isp": "Hetzner Online GmbH"},
      "timezone": {"id": "Europe/Berlin"}
    });
    let geo = parse_geo_response(&ipwho).unwrap();
    assert_eq!(geo.ip.as_deref(), Some("203.0.113.10"));
    assert_eq!(geo.asn.as_deref(), Some("AS24940"));
    assert_eq!(geo.timezone.as_deref(), Some("Europe/Berlin"));

    let ipinfo = serde_json::json!({
      "ip": "198.51.100.7", "city": "Karachi", "region": "Sindh",
      "country": "PK", "org": "AS17557 Pakistan Telecommunication Company Limited",
      "timezone": "Asia/Karachi"
    });
    let geo = parse_geo_response(&ipinfo).unwrap();
    assert_eq!(geo.asn.as_deref(), Some("AS17557"));
    assert_eq!(
      geo.org.as_deref(),
      Some("Pakistan Telecommunication Company Limited")
    );

    let failed = serde_json::json!({"success": false, "message": "Invalid IP address"});
    assert!(parse_geo_response(&failed).is_err());
  }
}
