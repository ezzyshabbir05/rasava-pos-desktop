export interface MenuScheduleWindow {
  days?: number[]; // ISO 1=Mon..7=Sun
  start: string; // HH:MM
  end: string; // HH:MM
}

export interface MenuSchedule {
  windows: MenuScheduleWindow[];
}

export interface SelectedModifier {
  addon_id?: string;
  group_id?: string;
  combo_group_id?: string;
  combo_group_item_id?: string;
  group_name: string;
  name: string;
  price_delta_minor: number;
  qty?: number;
}

export interface LocalMenuCategory {
  id: string;
  name: string;
  description: string;
  image_url: string | null;
  availability_schedule: MenuSchedule | null;
  display_order: number;
  is_active: boolean;
  version: number;
}

export interface AddonGroup {
  id: string;
  menu_item_id: string;
  menu_item_variation_id: string | null;
  name: string;
  min_select: number;
  max_select: number;
  allow_multiple_per_option: boolean;
  max_quantity_per_option: number;
  display_order: number;
  is_active: boolean;
  version: number;
}

export interface AddonItem {
  id: string;
  addon_group_id: string;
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
  prep_time_minutes: number | null;
  allow_decimals: boolean;
  unit_label: string;
  base_price_minor: number;
  packing_charge_minor: number;
  packing_charge_mode: 'PER_ITEM' | 'FLAT';
  gst_rate_bps: number;
  is_tax_inclusive: boolean | null;
  hsn_sac_code: string | null;
  kitchen_station: string;
  availability_schedule: MenuSchedule | null;
  has_variations: boolean;
  has_variation_addons: boolean;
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
  menu_item_id: string;
  name: string;
  short_code: string | null;
  price_minor: number;
  packing_charge_minor: number | null;
  gst_rate_bps: number | null;
  kitchen_station: string | null;
  is_default: boolean;
  is_available: boolean;
  auto_turn_on_at: string | null;
  is_active: boolean;
  display_order: number;
  version: number;
}

export interface ComboGroup {
  id: string;
  combo_menu_item_id: string;
  name: string;
  min_select: number;
  max_select: number;
  display_order: number;
}

export interface ComboGroupItem {
  id: string;
  combo_group_id: string;
  menu_item_id: string;
  menu_item_variation_id: string | null;
  price_delta_minor: number;
  is_default: boolean;
  display_order: number;
}

export interface ItemPriceOverride {
  id: string;
  outlet_id?: string;
  menu_item_id: string;
  menu_item_variation_id: string | null;
  section_id: string | null;
  channel_code: string | null;
  price_minor: number;
}

export interface LocalMenuPayload {
  categories: LocalMenuCategory[];
  addon_groups: AddonGroup[];
  addon_items: AddonItem[];
  items: LocalMenuItem[];
  menu_item_variations: ItemVariation[];
  menu_item_combo_groups: ComboGroup[];
  menu_item_combo_options: ComboGroupItem[];
  price_overrides: ItemPriceOverride[];
}

export const EMPTY_LOCAL_MENU: LocalMenuPayload = {
  categories: [],
  addon_groups: [],
  addon_items: [],
  items: [],
  menu_item_variations: [],
  menu_item_combo_groups: [],
  menu_item_combo_options: [],
  price_overrides: [],
};

export interface OrderSummary {
  id: string;
  order_number: string;
  order_channel_code: string;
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
  menu_item_id: string | null;
  menu_item_variation_id: string | null;
  variation_name: string | null;
  item_name: string;
  category_name: string;
  dietary_type: string;
  kitchen_station: string;
  unit_price_minor: number;
  packing_charge_minor: number;
  packing_charge_mode: string;
  quantity_thousandths: number;
  invoiced_quantity_thousandths: number;
  tax_rate_bps: number;
  is_tax_inclusive: boolean | null;
  is_discountable: boolean;
  selected_modifiers: SelectedModifier[];
  note: string;
  is_complimentary: boolean;
  kitchen_status: 'STAGED' | 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'VOID';
  void_reason: string | null;
  approved_by_name: string | null;
}

export interface KotRecord {
  id: string;
  order_id: string;
  order_number?: string;
  table_code?: string | null;
  order_channel_code?: string;
  kot_number: string;
  kot_type: 'NEW' | 'ADDON' | 'VOID';
  kitchen_status: 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'VOID';
  reprint_count: number;
  items: Array<{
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
  order_channel_code?: string;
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
  tax_breakdown: TaxComponentAmount[];
  line_items: Array<{
    order_item_id: string;
    item_name: string;
    variation_name?: string | null;
    unit_price_minor: number;
    quantity_thousandths: number;
    amount_minor: number;
    is_complimentary: boolean;
  }>;
  status: 'UNPAID' | 'PARTIAL' | 'PAID' | 'CANCELLED';
  supply_type: 'B2C' | 'B2B';
  buyer_gstin?: string | null;
  customer_id?: string | null;
  original_invoice_id?: string | null;
  refund_reason?: string | null;
  reprint_count: number;
  original_printed_at?: number | null;
  created_by_name: string;
  created_at: number;
}

export interface OrderDetail {
  id: string;
  order_number: string;
  order_channel_code: string;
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
  kitchen_order_tickets: KotRecord[];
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
  quoted_wait_minutes: number;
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

export interface TableSession {
  table_id: string;
  customer_id: string | null;
  guest_name: string;
  guest_phone: string;
  party_size: number;
  waiter_name: string;
  notes: string;
  active_order_id: string | null;
  seated_at: number;
  updated_at: number;
}

export interface PosOverviewState {
  orders: OrderSummary[];
  table_sessions: TableSession[];
  running_kots_count: number;
  outbox: OutboxStats;
}

export function makeDraftOrder(opts: {
  channel: 'DINE_IN' | 'TAKEAWAY' | 'DELIVERY';
  table?: { id: string; table_code: string } | null;
  session?: TableSession | null;
  actorName: string;
}): OrderDetail {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    id: '',
    order_number: 'New Order',
    order_channel_code: opts.channel,
    table_id: opts.table?.id ?? null,
    table_code: opts.table?.table_code ?? null,
    customer_id: opts.session?.customer_id ?? null,
    guest_name: opts.session?.guest_name ?? '',
    guest_phone: opts.session?.guest_phone ?? '',
    delivery_address: '',
    status: 'OPEN',
    discount_minor: 0,
    charges_minor: 0,
    notes: opts.session?.notes ?? '',
    created_by_name: opts.actorName,
    created_at: opts.session?.seated_at ?? nowSec,
    updated_at: nowSec,
    items: [],
    kitchen_order_tickets: [],
    invoices: [],
  };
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

/** Returns true when no schedule is set or when current local time in IST falls in any window. */
export function isScheduleActiveNow(
  schedule: MenuSchedule | null | undefined,
): boolean {
  if (!schedule || !Array.isArray(schedule.windows) || schedule.windows.length === 0) {
    return true;
  }
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(now);
  const wdStr = parts.find((p) => p.type === 'weekday')?.value ?? 'Mon';
  // ISO weekday mapping matching backend validate_schedule_json (1=Mon..7=Sun)
  const dayMap: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  const jsDay = now.getDay();
  const day = dayMap[wdStr] ?? (jsDay === 0 ? 7 : jsDay);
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
  variationId?: string | null,
): AddonGroup[] {
  const item = menu.items.find((i) => i.id === itemId);
  if (item?.has_variations && item.has_variation_addons) {
    if (!variationId) return [];
    return menu.addon_groups
      .filter(
        (g) =>
          g.is_active &&
          g.menu_item_id === itemId &&
          g.menu_item_variation_id === variationId,
      )
      .sort((a, b) => a.display_order - b.display_order);
  }
  return menu.addon_groups
    .filter((g) => g.is_active && g.menu_item_id === itemId && !g.menu_item_variation_id)
    .sort((a, b) => a.display_order - b.display_order);
}

export function resolveDisplayPrice(
  menu: LocalMenuPayload,
  item: LocalMenuItem,
  variationId: string | null,
  sectionId: string | null,
  channelCode: string,
): number {
  const variation = variationId
    ? menu.menu_item_variations.find((v) => v.id === variationId && v.menu_item_id === item.id)
    : undefined;
  const fallback = variation ? variation.price_minor : item.base_price_minor;

  if (variationId) {
    if (sectionId) {
      const m = menu.price_overrides.find(
        (p) => p.menu_item_id === item.id && p.menu_item_variation_id === variationId && p.section_id === sectionId,
      );
      if (m) return m.price_minor;
    }
    const mc = menu.price_overrides.find(
      (p) =>
        p.menu_item_id === item.id &&
        p.menu_item_variation_id === variationId &&
        !p.section_id &&
        p.channel_code?.toUpperCase() === channelCode.toUpperCase(),
    );
    if (mc) return mc.price_minor;
  }
  if (sectionId) {
    const m = menu.price_overrides.find(
      (p) => p.menu_item_id === item.id && !p.menu_item_variation_id && p.section_id === sectionId,
    );
    if (m) return m.price_minor;
  }
  const mc = menu.price_overrides.find(
    (p) =>
      p.menu_item_id === item.id &&
      !p.menu_item_variation_id &&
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
    const vars = menu.menu_item_variations.filter((v) => v.menu_item_id === item.id && v.is_active);
    if (vars.length > 0) {
      const prices = vars.map((v) => resolveDisplayPrice(menu, item, v.id, sectionId, channelCode));
      const min = Math.min(...prices);
      const max = Math.max(...prices);
      return min === max ? formatINR(min) : `${formatINR(min)} – ${formatINR(max)}`;
    }
  }
  return formatINR(resolveDisplayPrice(menu, item, null, sectionId, channelCode));
}

/** Estimates packing charge for unbilled lines on non-DINE_IN orders without double-counting billed charges. */
export function estimateUnbilledPackingMinor(order: OrderDetail): number {
  if (order.order_channel_code.toUpperCase() === 'DINE_IN') return 0;
  let total = 0;
  for (const line of order.items) {
    if (line.kitchen_status === 'VOID' || line.is_complimentary || line.packing_charge_minor <= 0) continue;
    const unbilledTh = Math.max(0, line.quantity_thousandths - line.invoiced_quantity_thousandths);
    if (unbilledTh <= 0) continue;
    if (line.packing_charge_mode?.toUpperCase() === 'FLAT') {
      if (line.invoiced_quantity_thousandths === 0) total += line.packing_charge_minor;
    } else {
      total += Math.round((line.packing_charge_minor * unbilledTh) / 1000);
    }
  }
  return total;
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
