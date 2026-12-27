export interface MenuScheduleWindow {
  days?: number[]; // 0=Sun..6=Sat
  start: string; // HH:MM
  end: string; // HH:MM
}

export interface MenuSchedule {
  windows: MenuScheduleWindow[];
}

export interface SelectedModifier {
  addon_id?: string;
  group_id?: string;
  group_name: string;
  name: string;
  price_delta_minor: number;
  qty?: number;
}

export interface LocalMenuCategory {
  id: string;
  parent_id: string | null;
  name: string;
  description: string;
  image_url: string | null;
  schedule_json: MenuSchedule | null;
  display_order: number;
  is_active: boolean;
  version: number;
}

export interface VariationGroup {
  id: string;
  name: string;
  display_order: number;
  is_active: boolean;
  version: number;
}

export interface VariationGroupOption {
  id: string;
  group_id: string;
  name: string;
  display_order: number;
}

export interface AddonGroup {
  id: string;
  name: string;
  min_select: number;
  max_select: number;
  allow_multiple_per_option: boolean;
  max_qty_per_option: number;
  display_order: number;
  is_active: boolean;
  version: number;
}

export interface AddonItem {
  id: string;
  group_id: string;
  name: string;
  dietary_type: string;
  price_minor: number;
  is_default: boolean;
  is_available: boolean;
  auto_turn_on_at: string | null;
  is_active: boolean;
  display_order: number;
  version: number;
}

export interface LocalMenuItem extends Record<string, unknown> {
  id: string;
  category_id: string;
  category_name: string;
  name: string;
  short_code: string | null;
  description: string;
  image_url: string | null;
  item_type: 'SINGLE' | 'COMBO';
  item_kind: 'PREPARED' | 'PACKAGED';
  dietary_type: string;
  tags: string[];
  order_types: string[];
  prep_time_min: number | null;
  allow_decimals: boolean;
  unit_label: string;
  base_price_minor: number;
  container_charge_minor: number;
  container_charge_mode: 'PER_ITEM' | 'FLAT';
  tax_group_id: string | null;
  tax_inclusive_override: boolean | null;
  hsn_sac_code: string | null;
  kitchen_station: string;
  schedule_json: MenuSchedule | null;
  external_code: string | null;
  has_variations: boolean;
  is_favorite: boolean;
  is_discountable: boolean;
  is_open_price: boolean;
  is_available: boolean;
  auto_turn_on_at: string | null;
  display_order: number;
  is_active: boolean;
  version: number;
}

export interface ItemVariation {
  id: string;
  item_id: string;
  variation_group_id: string | null;
  name: string;
  short_code: string | null;
  sku: string | null;
  price_minor: number;
  container_charge_minor: number;
  tax_group_id: string | null;
  kitchen_station: string | null;
  is_default: boolean;
  is_available: boolean;
  auto_turn_on_at: string | null;
  is_active: boolean;
  display_order: number;
  version: number;
}

export interface ItemAddonGroupLink {
  item_id: string;
  addon_group_id: string;
  display_order: number;
}

export interface VariationAddonGroupLink {
  variation_id: string;
  addon_group_id: string;
  display_order: number;
}

export interface ComboGroup {
  id: string;
  combo_item_id: string;
  name: string;
  min_select: number;
  max_select: number;
  display_order: number;
}

export interface ComboGroupItem {
  id: string;
  combo_group_id: string;
  item_id: string;
  variation_id: string | null;
  price_delta_minor: number;
  is_default: boolean;
  display_order: number;
}

export interface ItemPriceOverride {
  id: string;
  outlet_id?: string;
  item_id: string;
  variation_id: string | null;
  section_id: string | null;
  channel_code: string | null;
  price_minor: number;
}

export interface LocalMenuPayload {
  categories: LocalMenuCategory[];
  variation_groups: VariationGroup[];
  variation_group_options: VariationGroupOption[];
  addon_groups: AddonGroup[];
  addon_items: AddonItem[];
  items: LocalMenuItem[];
  item_variations: ItemVariation[];
  item_addon_groups: ItemAddonGroupLink[];
  item_variation_addon_groups: VariationAddonGroupLink[];
  combo_groups: ComboGroup[];
  combo_group_items: ComboGroupItem[];
  price_overrides: ItemPriceOverride[];
}

export const EMPTY_LOCAL_MENU: LocalMenuPayload = {
  categories: [],
  variation_groups: [],
  variation_group_options: [],
  addon_groups: [],
  addon_items: [],
  items: [],
  item_variations: [],
  item_addon_groups: [],
  item_variation_addon_groups: [],
  combo_groups: [],
  combo_group_items: [],
  price_overrides: [],
};

export interface OrderSummary {
  id: string;
  order_number: string;
  channel_code: string;
  table_id: string | null;
  table_code: string | null;
  customer_id: string | null;
  guest_name: string;
  guest_phone: string;
  status: 'HOLD' | 'OPEN' | 'BILLED' | 'CLOSED' | 'CANCELLED';
  discount_minor: number;
  created_at: number;
  updated_at: number;
  subtotal_minor: number;
  staged_count: number;
  cooking_count: number;
  ready_count: number;
  served_count: number;
}

export interface OrderItem {
  id: string;
  item_id: string | null;
  variation_id: string | null;
  variation_name: string | null;
  item_name: string;
  category_name: string;
  dietary_type: string;
  kitchen_station: string;
  unit_price_minor: number;
  packing_charge_minor: number;
  container_charge_mode: string;
  qty_thousandths: number;
  invoiced_qty_th: number;
  tax_group_id: string | null;
  tax_rate_bps: number;
  tax_inclusive_override: boolean | null;
  is_discountable: boolean;
  modifiers_json: SelectedModifier[];
  note: string;
  is_complimentary: boolean;
  kot_status: 'STAGED' | 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'VOID';
  void_reason: string | null;
  approved_by_name: string | null;
}

export interface KotRecord {
  id: string;
  order_id: string;
  order_number?: string;
  table_code?: string | null;
  channel_code?: string;
  kot_number: string;
  kot_type: 'NEW' | 'ADDON' | 'VOID';
  kds_status: 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'VOID';
  reprint_count: number;
  items_json: Array<{
    order_item_id: string;
    item_name: string;
    variation_name?: string | null;
    kitchen_station: string;
    qty_delta_th: number;
    note?: string;
  }>;
  created_by_name: string;
  created_at: number;
}

export interface TaxComponentAmount {
  code: string;
  name: string;
  rate_bps: number;
  amount_minor: number;
}

export interface InvoiceRecord {
  id: string;
  order_id: string;
  order_number?: string;
  table_code?: string | null;
  channel_code?: string;
  invoice_number: string;
  invoice_type: 'TAX_INVOICE' | 'BILL_OF_SUPPLY' | 'CREDIT_NOTE';
  split_group_id: string | null;
  split_label: string | null;
  subtotal_minor: number;
  discount_minor: number;
  charges_minor: number;
  tax_minor: number;
  round_off_minor: number;
  grand_total_minor: number;
  paid_minor: number;
  refunded_minor?: number;
  tax_breakdown_json: TaxComponentAmount[];
  lines_json: Array<{
    order_item_id: string;
    item_name: string;
    variation_name?: string | null;
    unit_price_minor: number;
    qty_thousandths: number;
    amount_minor: number;
    is_complimentary: boolean;
  }>;
  status: 'UNPAID' | 'PARTIAL' | 'PAID' | 'CANCELLED';
  supply_type: 'B2C' | 'B2B';
  buyer_tax_id?: string | null;
  customer_id?: string | null;
  reprint_count: number;
  original_printed_at?: number | null;
  created_by_name: string;
  created_at: number;
}

export interface OrderDetail {
  id: string;
  order_number: string;
  channel_code: string;
  table_id: string | null;
  table_code: string | null;
  customer_id: string | null;
  guest_name: string;
  guest_phone: string;
  delivery_address: string;
  status: 'HOLD' | 'OPEN' | 'BILLED' | 'CLOSED' | 'CANCELLED';
  discount_minor: number;
  charges_minor: number;
  notes: string;
  created_by_name: string;
  created_at: number;
  updated_at: number;
  items: OrderItem[];
  kots: KotRecord[];
  invoices: InvoiceRecord[];
}

export interface CustomerDto {
  id: string;
  display_name: string;
  phone: string;
  email: string | null;
  gstin: string | null;
  credit_limit_minor: number;
  credit_balance_minor: number;
  is_credit_allowed: boolean;
  is_blocked: boolean;
  notes: string;
  updated_at: number;
}

export interface CustomerLedgerEntry {
  id: string;
  entry_type: 'DEBIT_SALE' | 'CREDIT_PAYMENT' | 'ADJUSTMENT';
  amount_minor: number;
  reference_id: string | null;
  notes: string;
  created_by_name: string;
  created_at: number;
}

export interface ReservationDto {
  id: string;
  guest_name: string;
  guest_phone: string;
  party_size: number;
  reserved_for: number;
  table_id: string | null;
  status: 'BOOKED' | 'SEATED' | 'COMPLETED' | 'CANCELLED' | 'NO_SHOW';
  notes: string;
  created_at: number;
}

export interface WaitlistDto {
  id: string;
  guest_name: string;
  guest_phone: string;
  party_size: number;
  quoted_wait_min: number;
  table_id: string | null;
  status: 'WAITING' | 'SEATED' | 'LEFT' | 'CANCELLED';
  notes: string;
  created_at: number;
}

export interface OutboxStats {
  pending: number;
  synced: number;
  quarantined: number;
}

export interface PosOverviewState {
  orders: OrderSummary[];
  running_kots_count: number;
  outbox: OutboxStats;
}

export function formatINR(paise: number | undefined | null): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
  }).format((paise || 0) / 100);
}

export function formatQty(qtyTh: number): string {
  const n = qtyTh / 1000;
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

/** Returns true when no schedule is set or when current local time in `timeZone` falls in any window. */
export function isScheduleActiveNow(
  schedule: MenuSchedule | null | undefined,
  timeZone = 'Asia/Kolkata',
): boolean {
  if (!schedule || !Array.isArray(schedule.windows) || schedule.windows.length === 0) {
    return true;
  }
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(now);
  const wdStr = parts.find((p) => p.type === 'weekday')?.value ?? 'Mon';
  const dayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const day = dayMap[wdStr] ?? now.getDay();
  const hh = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const mm = parts.find((p) => p.type === 'minute')?.value ?? '00';
  const current = `${hh}:${mm}`;

  return schedule.windows.some((w) => {
    if (Array.isArray(w.days) && w.days.length > 0 && !w.days.includes(day)) {
      return false;
    }
    if (!w.start || !w.end) return true;
    if (w.start <= w.end) {
      return current >= w.start && current <= w.end;
    }
    // Overnight window (e.g., 22:00 - 02:00)
    return current >= w.start || current <= w.end;
  });
}

export function getApplicableAddonGroups(
  menu: LocalMenuPayload,
  itemId: string,
  variationId: string | null,
): AddonGroup[] {
  let groupIds: string[] = [];
  if (variationId) {
    groupIds = menu.item_variation_addon_groups
      .filter((l) => l.variation_id === variationId)
      .sort((a, b) => a.display_order - b.display_order)
      .map((l) => l.addon_group_id);
  }
  if (groupIds.length === 0) {
    groupIds = menu.item_addon_groups
      .filter((l) => l.item_id === itemId)
      .sort((a, b) => a.display_order - b.display_order)
      .map((l) => l.addon_group_id);
  }
  return groupIds
    .map((gid) => menu.addon_groups.find((g) => g.id === gid && g.is_active))
    .filter((g): g is AddonGroup => Boolean(g));
}

export function resolveDisplayPrice(
  menu: LocalMenuPayload,
  item: LocalMenuItem,
  variationId: string | null,
  sectionId: string | null,
  channelCode: string,
): number {
  const variation = variationId
    ? menu.item_variations.find((v) => v.id === variationId && v.item_id === item.id)
    : undefined;
  const fallback = variation ? variation.price_minor : item.base_price_minor;

  if (variationId) {
    if (sectionId) {
      const m = menu.price_overrides.find(
        (p) => p.item_id === item.id && p.variation_id === variationId && p.section_id === sectionId,
      );
      if (m) return m.price_minor;
    }
    const mc = menu.price_overrides.find(
      (p) =>
        p.item_id === item.id &&
        p.variation_id === variationId &&
        !p.section_id &&
        p.channel_code?.toUpperCase() === channelCode.toUpperCase(),
    );
    if (mc) return mc.price_minor;
  }
  if (sectionId) {
    const m = menu.price_overrides.find(
      (p) => p.item_id === item.id && !p.variation_id && p.section_id === sectionId,
    );
    if (m) return m.price_minor;
  }
  const mc = menu.price_overrides.find(
    (p) =>
      p.item_id === item.id &&
      !p.variation_id &&
      !p.section_id &&
      p.channel_code?.toUpperCase() === channelCode.toUpperCase(),
  );
  return mc ? mc.price_minor : fallback;
}

export function getItemPriceLabel(
  menu: LocalMenuPayload,
  item: LocalMenuItem,
  sectionId: string | null,
  channelCode: string,
): string {
  if (item.is_open_price) return 'Open price';
  if (item.has_variations) {
    const vars = menu.item_variations.filter((v) => v.item_id === item.id && v.is_active);
    if (vars.length > 0) {
      const prices = vars.map((v) => resolveDisplayPrice(menu, item, v.id, sectionId, channelCode));
      const min = Math.min(...prices);
      const max = Math.max(...prices);
      return min === max ? formatINR(min) : `${formatINR(min)} – ${formatINR(max)}`;
    }
  }
  return formatINR(resolveDisplayPrice(menu, item, null, sectionId, channelCode));
}

export function computeAutoRestorePreset(preset: '2h' | '4h' | 'tomorrow6am' | 'manual'): string | null {
  if (preset === 'manual') return null;
  const now = new Date();
  if (preset === '2h') return new Date(now.getTime() + 2 * 3600_000).toISOString();
  if (preset === '4h') return new Date(now.getTime() + 4 * 3600_000).toISOString();
  // Tomorrow 6:00 AM IST (+05:30)
  const istMs = now.getTime() + 5.5 * 3600_000;
  const ist = new Date(istMs);
  ist.setUTCDate(ist.getUTCDate() + 1);
  ist.setUTCHours(6, 0, 0, 0);
  return new Date(ist.getTime() - 5.5 * 3600_000).toISOString();
}
