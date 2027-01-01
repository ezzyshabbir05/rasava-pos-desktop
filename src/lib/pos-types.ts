export interface MenuScheduleWindow {
  days?: number[]; // ISO 1=Mon..7=Sun
  start: string; // HH:MM
  end: string; // HH:MM
}

export interface MenuSchedule {
  id: string;
  name: string;
  windows: MenuScheduleWindow[];
  is_active: boolean;
  version: number;
}

export interface VariationTemplate {
  id: string;
  department: string;
  name: string;
  display_order: number;
  is_active: boolean;
  version: number;
}

export interface SelectedModifier {
  addon_option_id: string;
  group_id: string;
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
  schedule_id: string | null;
  display_order: number;
  is_active: boolean;
  version: number;
}

export interface AddonGroup {
  id: string;
  name: string;
  description?: string;
  is_required: boolean;
  min_choices?: number;
  max_choices: number | null;
  allow_repeat: boolean;
  max_qty_per_option?: number | null;
  display_order?: number;
  is_active: boolean;
  version: number;
}

export interface AddonOption {
  id: string;
  addon_group_id: string;
  name: string;
  short_code?: string | null;
  dietary_type: string;
  price_minor: number;
  is_default: boolean;
  is_available: boolean;
  auto_turn_on_at: string | null;
  is_active: boolean;
  display_order: number;
  version: number;
}

export interface MenuItemAddonGroupLink {
  id: string;
  menu_item_id: string;
  menu_item_variation_id: string | null;
  addon_group_id: string;
  min_choices_override?: number | null;
  max_choices_override?: number | null;
  allow_repeat_override?: boolean | null;
  display_order: number;
}

export interface LocalMenuItem extends Record<string, unknown> {
  id: string;
  category_id: string;
  category_name: string;
  name: string;
  short_code: string | null;
  kot_print_name?: string | null;
  barcode?: string | null;
  mrp_minor?: number | null;
  description: string;
  image_url: string | null;
  dietary_type: string;
  tags: string[];
  prep_time_minutes: number | null;
  allow_decimals: boolean;
  base_price_minor: number;
  packing_charge_minor: number;
  packing_charge_mode: 'PER_ITEM' | 'FLAT';
  gst_rate_bps: number;
  is_tax_inclusive: boolean | null;
  hsn_sac_code: string | null;
  kitchen_station: string;
  schedule_id: string | null;
  has_variations: boolean;
  is_discountable: boolean;
  is_open_price: boolean;
  is_available: boolean;
  auto_turn_on_at: string | null;
  direct_inventory_item_id?: string | null;
  display_order: number;
  is_active: boolean;
  version: number;
}

export interface ItemVariation {
  id: string;
  menu_item_id: string;
  template_id?: string | null;
  department?: string | null;
  name: string;
  short_code: string | null;
  barcode?: string | null;
  mrp_minor?: number | null;
  price_minor: number;
  packing_charge_minor: number | null;
  gst_rate_bps: number | null;
  kitchen_station: string | null;
  schedule_id: string | null;
  is_default: boolean;
  is_available: boolean;
  auto_turn_on_at: string | null;
  is_active: boolean;
  display_order: number;
  version: number;
}

export interface ItemPriceOverride {
  id: string;
  outlet_id?: string;
  menu_item_id: string;
  menu_item_variation_id: string | null;
  section_id: string | null;
  channel_code: string | null;
  price_minor: number | null;
  is_visible?: boolean;
}

export interface LocalMenuPayload {
  menu_schedules: MenuSchedule[];
  variation_templates: VariationTemplate[];
  categories: LocalMenuCategory[];
  addon_groups: AddonGroup[];
  addon_options: AddonOption[];
  menu_item_addon_groups: MenuItemAddonGroupLink[];
  items: LocalMenuItem[];
  menu_item_variations: ItemVariation[];
  price_overrides: ItemPriceOverride[];
}

export const EMPTY_LOCAL_MENU: LocalMenuPayload = {
  menu_schedules: [],
  variation_templates: [],
  categories: [],
  addon_groups: [],
  addon_options: [],
  menu_item_addon_groups: [],
  items: [],
  menu_item_variations: [],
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
  parent_order_id?: string | null;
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
  tax_rate_bps: number;
  is_tax_inclusive: boolean | null;
  is_discountable: boolean;
  selected_modifiers: SelectedModifier[];
  note: string;
  is_complimentary: boolean;
  kitchen_status: 'STAGED' | 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'VOID';
  void_reason: string | null;
  approved_by_name: string | null;
  kot_id?: string | null;
}

export interface KotRecord {
  id: string;
  order_id: string;
  order_number?: string;
  table_code?: string | null;
  order_channel_code?: string;
  kot_number: string;
  station_code: string;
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

export interface ChargeBreakdownItem {
  charge_id?: string | null;
  kind: 'PACKING' | 'OUTLET_CHARGE' | 'MANUAL';
  label: string;
  rate_type: 'PERCENT_BPS' | 'FLAT_MINOR';
  rate_value: number;
  amount_minor: number;
  is_taxable: boolean;
  is_voluntary: boolean;
  tax_minor: number;
  waived: boolean;
  waived_reason?: string | null;
}

export interface AvailableChargeItem {
  id: string;
  label: string;
  rate_type: 'PERCENT_BPS' | 'FLAT_MINOR';
  rate_value: number;
  computed_amount_minor: number;
  is_voluntary: boolean;
  is_taxable: boolean;
  default_applied: boolean;
  applied: boolean;
  waived: boolean;
}

export interface EstimatePreview {
  is_estimate: true;
  order_id: string;
  order_number: string;
  order_channel_code: string;
  table_code?: string | null;
  estimate_print_count: number;
  subtotal_minor: number;
  discount_minor: number;
  charges_minor: number;
  charges_breakdown: ChargeBreakdownItem[];
  available_charges: AvailableChargeItem[];
  tax_minor: number;
  round_off_minor: number;
  grand_total_minor: number;
  tax_breakdown: TaxComponentAmount[];
  line_items: InvoiceRecord['line_items'];
  generated_at: number;
}

export interface InvoiceRecord {
  id: string;
  order_id: string;
  order_number?: string;
  table_code?: string | null;
  order_channel_code?: string;
  invoice_number: string;
  invoice_type: 'TAX_INVOICE' | 'BILL_OF_SUPPLY' | 'CREDIT_NOTE';
  subtotal_minor: number;
  discount_minor: number;
  charges_minor: number;
  charges_breakdown?: ChargeBreakdownItem[];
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
  parent_order_id?: string | null;
  discount_minor: number;
  charges_minor: number;
  applied_charges?: Array<{
    charge_id?: string | null;
    kind?: string;
    label?: string;
    rate_type?: string;
    rate_value?: number;
    is_taxable?: boolean;
    is_voluntary?: boolean;
    applied?: boolean;
    waived?: boolean;
    waived_reason?: string | null;
  }>;
  packing_waived?: boolean;
  estimate_print_count?: number;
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
  channel: string;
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
  return Number.isInteger(n) ? String(n) : n.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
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
    hourCycle: 'h23',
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
    if (w.start === w.end) return true;
    if (w.start < w.end) {
      return current >= w.start && current < w.end;
    }
    // Overnight window (e.g., 22:00 - 02:00)
    return current >= w.start || current < w.end;
  });
}

export function getEffectiveMinChoices(group: Pick<AddonGroup, 'is_required' | 'min_choices'>): number {
  const min = group.min_choices ?? 0;
  return Math.max(min, group.is_required ? 1 : 0);
}

export function formatAddonRuleLabel(group: Pick<AddonGroup, 'is_required' | 'min_choices' | 'max_choices'>): string {
  const min = getEffectiveMinChoices(group);
  const max = group.max_choices;
  if (min > 0 && max !== null && min === max) return `Pick ${min}`;
  if (min > 0 && max !== null) return `Pick ${min}–${max}`;
  if (min > 0) return `Min ${min}`;
  if (max === 1) return 'Optional · Pick 1';
  if (max && max > 1) return `Optional · Up to ${max}`;
  return 'Optional · Pick any';
}

export function isScheduleIdActiveNow(
  menu: LocalMenuPayload,
  scheduleId: string | null | undefined,
): boolean {
  if (!scheduleId) return true;
  const sched = menu.menu_schedules?.find((sc) => sc.id === scheduleId && sc.is_active);
  if (!sched) return true;
  return isScheduleActiveNow(sched);
}

export function getApplicableAddonGroups(
  menu: LocalMenuPayload,
  itemId: string,
  variationId?: string | null,
): AddonGroup[] {
  const links = menu.menu_item_addon_groups
    .filter(
      (l) =>
        l.menu_item_id === itemId &&
        (!l.menu_item_variation_id || (variationId ? l.menu_item_variation_id === variationId : false)),
    )
    .sort((a, b) => {
      const aVar = a.menu_item_variation_id ? 0 : 1;
      const bVar = b.menu_item_variation_id ? 0 : 1;
      if (aVar !== bVar) return aVar - bVar;
      return a.display_order - b.display_order;
    });

  const seen = new Set<string>();
  const out: AddonGroup[] = [];
  for (const link of links) {
    if (seen.has(link.addon_group_id)) continue;
    const grp = menu.addon_groups.find((g) => g.id === link.addon_group_id && g.is_active);
    if (!grp) continue;
    seen.add(link.addon_group_id);
    const effMin =
      link.min_choices_override !== null && link.min_choices_override !== undefined
        ? link.min_choices_override
        : getEffectiveMinChoices(grp);
    const effMax =
      link.max_choices_override !== null && link.max_choices_override !== undefined
        ? link.max_choices_override
        : grp.max_choices;
    const effRepeat =
      link.allow_repeat_override !== null && link.allow_repeat_override !== undefined
        ? link.allow_repeat_override
        : grp.allow_repeat;
    out.push({
      ...grp,
      min_choices: effMin,
      is_required: effMin >= 1,
      max_choices: effMax,
      allow_repeat: effRepeat,
    });
  }
  return out;
}
export function resolveItemOverride(
  menu: LocalMenuPayload,
  itemId: string,
  variationId: string | null,
  sectionId: string | null,
  channelCode: string,
): { price_minor: number | null; is_visible: boolean } {
  const ch = channelCode.trim().toUpperCase();
  const tiers: Array<{ vid: string | null; sid: string | null; code: string | null }> = [];
  if (variationId) {
    if (sectionId && ch) tiers.push({ vid: variationId, sid: sectionId, code: ch });
    if (sectionId) tiers.push({ vid: variationId, sid: sectionId, code: null });
    if (ch) tiers.push({ vid: variationId, sid: null, code: ch });
  }
  if (sectionId && ch) tiers.push({ vid: null, sid: sectionId, code: ch });
  if (sectionId) tiers.push({ vid: null, sid: sectionId, code: null });
  if (ch) tiers.push({ vid: null, sid: null, code: ch });

  let priceMinor: number | null = null;
  let isVisible: boolean | null = null;

  for (const t of tiers) {
    if (priceMinor !== null && isVisible !== null) break;
    const match = menu.price_overrides.find(
      (p) =>
        p.menu_item_id === itemId &&
        (p.menu_item_variation_id ?? null) === t.vid &&
        (p.section_id ?? null) === t.sid &&
        (p.channel_code ? p.channel_code.toUpperCase() : null) === t.code,
    );
    if (!match) continue;
    if (priceMinor === null && match.price_minor !== null && match.price_minor !== undefined) {
      priceMinor = match.price_minor;
    }
    const vis = match.is_visible ?? true;
    if (isVisible === null && (!vis || t.vid !== null)) {
      isVisible = vis;
    }
  }

  return { price_minor: priceMinor, is_visible: isVisible ?? true };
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
  return resolveItemOverride(menu, item.id, variationId, sectionId, channelCode).price_minor ?? fallback;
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

/** Estimates packing charge on open non-DINE_IN orders before a bill is generated. */
export function estimateUnbilledPackingMinor(order: OrderDetail): number {
  if (order.packing_waived) return 0;
  if (order.order_channel_code.toUpperCase() === 'DINE_IN') return 0;
  let total = 0;
  const seenFlat = new Set<string>();
  for (const line of order.items) {
    if (line.kitchen_status === 'VOID' || line.is_complimentary || line.packing_charge_minor <= 0) continue;
    if (line.quantity_thousandths <= 0) continue;
    if (line.packing_charge_mode?.toUpperCase() === 'FLAT') {
      const flatKey = `${line.menu_item_id ?? line.id}:${line.menu_item_variation_id ?? ''}`;
      if (seenFlat.has(flatKey)) continue;
      seenFlat.add(flatKey);
      total += line.packing_charge_minor;
    } else {
      total += Math.round((line.packing_charge_minor * line.quantity_thousandths) / 1000);
    }
  }
  return total;
}

export interface DiscountPreset {
  id: string;
  name: string;
  discount_type: 'PERCENT_BPS' | 'FLAT_MINOR';
  value: number;
  max_discount_minor: number | null;
  min_order_minor: number;
  order_types: string[];
  schedule: MenuSchedule | null;
  is_active: boolean;
  version: number;
}

export function computePresetDiscountMinor(
  preset: Pick<DiscountPreset, 'discount_type' | 'value' | 'max_discount_minor' | 'min_order_minor'>,
  subtotalMinor: number,
): number {
  if (subtotalMinor <= 0 || subtotalMinor < (preset.min_order_minor || 0)) return 0;
  let amt =
    preset.discount_type === 'PERCENT_BPS'
      ? Math.round((subtotalMinor * preset.value) / 10000)
      : preset.value;
  if (preset.max_discount_minor != null && preset.max_discount_minor >= 0) {
    amt = Math.min(amt, preset.max_discount_minor);
  }
  return Math.max(0, Math.min(subtotalMinor, amt));
}

export function computeAutoRestorePreset(preset: '30m' | '1h' | '2h' | '4h' | 'tomorrow6am' | 'manual'): string | null {
  if (preset === 'manual') return null;
  const now = new Date();
  if (preset === '30m') return new Date(now.getTime() + 30 * 60_000).toISOString();
  if (preset === '1h') return new Date(now.getTime() + 3600_000).toISOString();
  if (preset === '2h') return new Date(now.getTime() + 2 * 3600_000).toISOString();
  if (preset === '4h') return new Date(now.getTime() + 4 * 3600_000).toISOString();
  // Tomorrow 6:00 AM IST (+05:30)
  const istMs = now.getTime() + 5.5 * 3600_000;
  const ist = new Date(istMs);
  ist.setUTCDate(ist.getUTCDate() + 1);
  ist.setUTCHours(6, 0, 0, 0);
  return new Date(ist.getTime() - 5.5 * 3600_000).toISOString();
}
