export interface BackupInfo {
  file_name: string;
  size_bytes: number;
  created_at: number;
}

export interface LocalStatus {
  paired: boolean;
  license_state: string;
  revoked_reason?: string | null;
  days_remaining?: number;
  sync_state?: 'LIVE' | 'ONLINE' | 'ERROR' | 'OFFLINE';
  realtime_connected?: boolean;
  cloud_reachable?: boolean;
  last_sync_error?: string | null;
  sync_cursors?: {
    settings_version: number;
    staff_version: number;
    catalog_version: number;
    tables_version: number;
  };
  clock_skew_secs?: number;
  app_update?: { status?: string };
  staff_count?: number;
  menu_count?: number;
  lease_kid?: string;
  lease_version?: number;
  online?: boolean;
  sync_message?: string;
  device?: {
    device_id: string;
    device_code: string;
    device_name: string;
    device_role: string;
    device_status: string;
    paired_at: number;
  };
  outlet?: {
    outlet_id: string;
    outlet_code: string;
    trade_name: string;
    legal_name: string;
    gstin: string | null;
    gst_state_code: string | null;
    fssai_number: string | null;
    address_line1: string;
    city: string;
    state_name: string;
    pincode: string;
    phone: string;
    day_cutoff_hour: number;
  };
  license?: {
    plan_code: string | null;
    plan_name: string | null;
    status: string;
    valid_until_utc: number;
    grace_until_utc: number;
    last_cloud_sync_utc: number;
  };
  db: {
    path: string;
    journal_mode: string;
    size_bytes: number;
    integrity?: string;
    last_backup?: BackupInfo | null;
  };
}

export interface PairingSessionInfo {
  user_code: string;
  verify_url: string;
  expires_at: string;
  poll_interval_secs: number;
  hostname?: string | null;
}

export interface DiscoveredMaster {
  instance_name: string;
  outlet_name: string;
  outlet_code: string;
  station_code: string;
  ip: string;
  port: number;
  base_url: string;
  version: string;
}

export interface MdnsStatus {
  active: boolean;
  available: boolean;
  service_type: string;
  instance_name: string | null;
}

export interface PairingPollResult {
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED';
  reason?: string | null;
}

export interface LocalConfig {
  outlet_settings: {
    gst_registration_type: string;
    tax_pricing_mode: string;
    rounding_mode: string;
    discount_base: string;
    invoice_number_template: string;
    kot_prefix: string;
    kds_warning_minutes: number;
    kds_overdue_minutes: number;
    require_approval_for_cancel: boolean;
    require_approval_for_reprint: boolean;
    max_self_discount_bps?: number;
    upi_vpa?: string | null;
    upi_payee_name?: string | null;
    receipt_header?: string;
    receipt_footer?: string;
    print_upi_qr?: boolean;
    auto_print_kot?: boolean;
    auto_print_bill?: boolean;
  } | null;
  tax_groups: Array<{ id: string; name: string; tax_regime: string }>;
  payment_methods?: Array<{
    code: string;
    name: string;
    is_credit_account: boolean;
    requires_reference: boolean;
    requires_customer: boolean;
    is_active: boolean;
    display_order: number;
  }>;
  kitchen_stations: Array<{ id: string; code: string; name: string }>;
  cooking_instructions: Array<{ id: string; text: string }>;
  staff_count: number;
  roles_count: number;
}

export interface SyncLogRow extends Record<string, unknown> {
  id: number;
  event_type: string;
  status: string;
  message: string;
  created_at: number;
}
