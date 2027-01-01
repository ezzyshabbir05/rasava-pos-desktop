export interface BackupInfo {
  file_name: string;
  size_bytes: number;
  created_at: number;
}

export interface LocalStatus {
  paired: boolean;
  app_version?: string;
  protocol_version?: number;
  min_protocol_version?: number;
  schema_version?: number;
  pending_full_resync?: boolean;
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
    inventory_version?: number;
  };
  clock_skew_secs?: number;
  app_update?: {
    status?: string;
    min_version?: string;
    latest_version?: string;
    download_url?: string;
  };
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

import type { DiscountPreset } from './pos-types.ts';

export interface PairingPollResult {
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED';
  reason?: string | null;
  initial_sync_ok?: boolean;
  initial_sync_error?: string | null;
}

export interface OrderChannelDto {
  code: string;
  label: string;
  requires_table: boolean;
  requires_address: boolean;
  requires_phone: boolean;
  requires_rider?: boolean;
  payment_timing_override?: 'INHERIT' | 'PAY_FIRST' | 'PAY_LATER';
  kitchen_handling_hint?: 'NONE' | 'PLATE' | 'PACK' | 'PICKUP' | 'DISPATCH';
  tax_supply_type?: 'RESTAURANT_SERVICE' | 'GOODS_RETAIL';
  auto_apply_packing_charges?: boolean;
  channel_short_prefix?: string;
  allow_discounts?: boolean;
  is_active: boolean;
  display_order: number;
}

export interface TerminalProfileDto {
  id: string;
  code: string;
  name: string;
  default_pos_mode: 'TABLES' | 'QUICK_ORDER' | 'ACTIVE_CHECKS' | 'TOKEN_QUEUE' | 'DELIVERY_HUB' | null;
  default_channel_code: string | null;
  allowed_routes: string[];
  allowed_station_codes: string[];
  pos_density: 'COMPACT_GRID' | 'STANDARD' | 'VISUAL_CARDS' | null;
  is_default: boolean;
  is_active: boolean;
}

export interface DesktopOperationalConfig {
  service?: {
    defaultPosMode?: 'TABLES' | 'QUICK_ORDER' | 'ACTIVE_CHECKS' | 'TOKEN_QUEUE' | 'DELIVERY_HUB';
    paymentTiming?: 'PAY_FIRST' | 'PAY_LATER' | 'BY_CHANNEL';
    tableManagementMode?: 'OFF' | 'SIMPLE_GRID' | 'FULL_FLOORPLAN';
    tableLifecycleMode?: 'SIMPLE' | 'EXTENDED';
    openTabsEnabled?: boolean;
    coversPromptMode?: 'OFF' | 'OPTIONAL' | 'REQUIRED';
    seatTrackingEnabled?: boolean;
  };
  token?: {
    numberingMode?: 'ORDER_SEQ' | 'DAILY_TOKEN' | 'HYBRID';
    prefix?: string;
    dailyReset?: boolean;
    perChannel?: boolean;
    displayEnabled?: boolean;
  };
  kitchen?: {
    kotMode?: 'FULL' | 'KDS_ONLY' | 'OFF_DIRECT_COUNTER';
    coursingMode?: 'OFF' | 'OPTIONAL' | 'REQUIRED';
    kdsAudioAlert?: boolean;
  };
  catalog?: {
    posDensity?: 'COMPACT_GRID' | 'STANDARD' | 'VISUAL_CARDS';
    showItemImagesInPos?: boolean;
    shortcodeEntryEnabled?: boolean;
    barcodeScanningEnabled?: boolean;
    weightedItemsEnabled?: boolean;
  };
  hospitality?: {
    reservationsEnabled?: boolean;
    waitlistEnabled?: boolean;
    guestCaptureMode?: 'OFF' | 'OPTIONAL' | 'PROMPT_PHONE' | 'REQUIRED_PHONE';
  };
  labels?: {
    tables?: string;
    orders?: string;
    kots?: string;
    dineIn?: string;
  };
}

export interface VirtualBrandDto {
  id: string;
  code: string;
  name: string;
  channel_codes: string[];
  accent_label: string;
  is_active: boolean;
}

export interface HappyHourRuleDto {
  id: string;
  name: string;
  days_of_week: number[];
  start_time: string;
  end_time: string;
  discount_bps: number;
  category_ids: string[];
  channel_codes: string[];
  is_active: boolean;
}

export interface LocalConfig {
  outlet_type?: string;
  outlet_settings: {
    gst_registration_type: string;
    specified_premises_18pct?: boolean;
    tax_pricing_mode: string;
    rounding_mode: string;
    discount_base: string;
    invoice_number_template: string;
    kot_prefix: string;
    kot_daily_reset?: boolean;
    kot_copies?: number;
    kds_warning_minutes: number;
    kds_overdue_minutes: number;
    upi_vpa?: string | null;
    upi_payee_name?: string | null;
    receipt_header?: string;
    receipt_footer?: string;
    print_upi_qr?: boolean;
    auto_print_kot?: boolean;
    auto_print_bill?: boolean;
    receipt_show_hsn?: boolean;
    receipt_show_breakup?: boolean;
    bill_copies?: number;
    kot_show_guest_name?: boolean;
    require_void_reason?: boolean;
    inventory_mode?: string;
    operational_config?: DesktopOperationalConfig;
  } | null;
  tax_slabs?: Array<{ code: string; label: string; rate_bps: number }>;
  order_channels?: OrderChannelDto[];
  terminal_profiles?: TerminalProfileDto[];
  virtual_brands?: VirtualBrandDto[];
  happy_hour_rules?: HappyHourRuleDto[];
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
  discounts?: DiscountPreset[];
  staff_count: number;
  roles_count: number;
}
