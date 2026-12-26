export interface SelectedModifier {
  group_name: string;
  name: string;
  price_delta_minor: number;
}

export interface ModifierOption {
  name: string;
  price_delta_minor: number;
}

export interface ModifierGroup {
  name: string;
  min_select: number;
  max_select: number;
  options: ModifierOption[];
}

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
  item_name: string;
  category_name: string;
  dietary_type: string;
  kitchen_station: string;
  unit_price_minor: number;
  qty_thousandths: number;
  invoiced_qty_th: number;
  tax_group_id: string | null;
  tax_rate_bps: number;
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
