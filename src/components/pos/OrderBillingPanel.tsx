import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Center } from '@astryxdesign/core/Center';
import { Divider } from '@astryxdesign/core/Divider';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import {
  HStack,
  Layout,
  LayoutContent,
  LayoutFooter,
  LayoutHeader,
  LayoutPanel,
  StackItem,
  VStack,
} from '@astryxdesign/core/Layout';
import { List, ListItem } from '@astryxdesign/core/List';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Popover } from '@astryxdesign/core/Popover';
import type { ResizableProps, ResizableRegion } from '@astryxdesign/core/Resizable';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import {
  ArrowRightLeft,
  Ban,
  ChevronDown,
  CreditCard,
  Flame,
  Gift,
  GitMerge,
  Minus,
  PauseCircle,
  Percent,
  PlayCircle,
  Plus,
  Printer,
  Receipt,
  RotateCcw,
  Scissors,
  StickyNote,
  UserPlus,
  X,
} from '../icons.tsx';
import { DietaryIcon } from '../DietaryIcon.tsx';
import {
  computePresetDiscountMinor,
  estimateUnbilledPackingMinor,
  formatINR,
  formatQty,
  isScheduleActiveNow,
  type CustomerDto,
  type DiscountPreset,
  type InvoiceRecord,
  type OrderDetail,
  type OrderItem,
} from '../../lib/pos-types.ts';
import { findCustomerByPhone, getChannelLabel } from '../../lib/presenters.ts';
import { BillBreakdownSection } from './BillBreakdownSection.tsx';

function formatLineKitchenStatus(status: string): string {
  const s = status.toUpperCase();
  if (s === 'PENDING') return 'Pending';
  if (s === 'PREPARING') return 'In Kitchen';
  if (s === 'READY') return 'Ready';
  if (s === 'SERVED') return 'Served';
  return status;
}

export interface OrderBillingPanelProps {
  order: OrderDetail;
  customers: CustomerDto[];
  discounts?: DiscountPreset[];
  isBusy: boolean;
  canMoveTable: boolean;
  onSaveGuest: (payload: {
    customer_id: string | null;
    guest_name: string;
    guest_phone: string;
    delivery_address: string;
    notes: string;
  }) => void;
  onApplyDiscount: (discountMinor: number) => void;
  onHoldToggle: () => void;
  onOpenMoveTable: () => void;
  onOpenMergeTransfer?: () => void;
  onReopenOrder: () => void;
  onUpdateStagedQty: (item: OrderItem, nextQtyTh: number) => void;
  onFireKot: () => void;
  onToggleComp: (item: OrderItem) => void;
  onVoidItem: (item: OrderItem) => void;
  onOpenSplit: () => void;
  onOpenCharges?: () => void;
  onPrintEstimate?: () => void;
  onSettleEstimate?: () => void;
  onGenerateBill: () => void;
  onPrintInvoice: (inv: InvoiceRecord) => void;
  onSettleInvoice: (inv: InvoiceRecord) => void;
  onCancelInvoice: (inv: InvoiceRecord) => void;
  onClose?: () => void;
  resizable?: ResizableProps | ResizableRegion;
}

export const OrderBillingPanel = memo(function OrderBillingPanel({
  order,
  customers,
  discounts,
  isBusy,
  canMoveTable,
  onSaveGuest,
  onApplyDiscount,
  onHoldToggle,
  onOpenMoveTable,
  onOpenMergeTransfer,
  onReopenOrder,
  onUpdateStagedQty,
  onFireKot,
  onToggleComp,
  onVoidItem,
  onOpenSplit,
  onOpenCharges,
  onPrintEstimate,
  onSettleEstimate,
  onGenerateBill,
  onPrintInvoice,
  onSettleInvoice,
  onCancelInvoice,
  onClose,
  resizable,
}: OrderBillingPanelProps) {
  const [isGuestOpen, setIsGuestOpen] = useState(false);
  const [customerLookupQuery, setCustomerLookupQuery] = useState('');
  const [guestName, setGuestName] = useState(order.guest_name);
  const [guestPhone, setGuestPhone] = useState(order.guest_phone);
  const [deliveryAddress, setDeliveryAddress] = useState(order.delivery_address);
  const [customerId, setCustomerId] = useState<string | null>(order.customer_id);
  const [isOrderNoteOpen, setIsOrderNoteOpen] = useState(false);
  const [orderNote, setOrderNote] = useState(order.notes);
  const [isDiscountOpen, setIsDiscountOpen] = useState(false);
  const [discountMode, setDiscountMode] = useState<'PERCENT' | 'FIXED'>('PERCENT');
  const [discountValue, setDiscountValue] = useState<number | undefined>(undefined);
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setGuestName(order.guest_name);
    setGuestPhone(order.guest_phone);
    setDeliveryAddress(order.delivery_address);
    setCustomerId(order.customer_id);
    setOrderNote(order.notes);
  }, [order.id, order.guest_name, order.guest_phone, order.delivery_address, order.customer_id, order.notes]);

  const toggleSection = useCallback((key: string) => {
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const stagedItems = useMemo(() => order.items.filter((i) => i.kitchen_status === 'STAGED'), [order.items]);
  const firedItems = useMemo(
    () => order.items.filter((i) => i.kitchen_status !== 'STAGED' && i.kitchen_status !== 'VOID' && i.quantity_thousandths > 0),
    [order.items],
  );
  const firedById = useMemo(() => new Map(firedItems.map((i) => [i.id, i])), [firedItems]);

  const kotGroups = useMemo(() => {
    const kots = order.kitchen_order_tickets.filter((k) => k.kot_type !== 'VOID');
    if (kots.length === 0 && firedItems.length > 0) {
      return [{ id: 'fired-all', label: 'FIRED TO KITCHEN', items: firedItems.map((line) => ({ line, qtyTh: line.quantity_thousandths })) }];
    }
    const remByItem = new Map<string, number>(firedItems.map((i) => [i.id, i.quantity_thousandths]));
    const groups: Array<{ id: string; label: string; items: Array<{ line: OrderItem; qtyTh: number }> }> = [];
    for (const k of kots) {
      const mapped: Array<{ line: OrderItem; qtyTh: number }> = [];
      for (const ki of k.items) {
        const line = firedById.get(ki.order_item_id);
        if (!line) continue;
        const rem = remByItem.get(line.id) ?? 0;
        const alloc = Math.min(rem, Math.max(0, ki.qty_delta_th));
        if (alloc > 0) {
          remByItem.set(line.id, rem - alloc);
          mapped.push({ line, qtyTh: alloc });
        }
      }
      if (mapped.length > 0) {
        const st = k.station_code ? ` · ${k.station_code}` : '';
        groups.push({ id: k.id, label: `KOT #${k.kot_number}${st}`, items: mapped });
      }
    }
    const leftover = firedItems.filter((i) => (remByItem.get(i.id) ?? 0) > 0);
    if (leftover.length > 0) {
      groups.push({
        id: 'fired-rest',
        label: 'FIRED',
        items: leftover.map((line) => ({ line, qtyTh: remByItem.get(line.id) ?? line.quantity_thousandths })),
      });
    }
    return groups;
  }, [firedById, firedItems, order.kitchen_order_tickets]);

  const activeInvoice = useMemo(
    () => order.invoices.find((inv) => inv.status !== 'CANCELLED' && inv.invoice_type !== 'CREDIT_NOTE') ?? null,
    [order.invoices],
  );
  const creditNotes = useMemo(
    () => order.invoices.filter((inv) => inv.invoice_type === 'CREDIT_NOTE'),
    [order.invoices],
  );

  const draftSubtotalMinor = useMemo(
    () =>
      order.items
        .filter((i) => i.kitchen_status !== 'VOID' && !i.is_complimentary)
        .reduce((sum, i) => sum + Math.round((i.unit_price_minor * i.quantity_thousandths) / 1000), 0),
    [order.items],
  );
  const discountableSubtotalMinor = useMemo(
    () =>
      order.items
        .filter((i) => i.kitchen_status !== 'VOID' && !i.is_complimentary && i.is_discountable !== false)
        .reduce((sum, i) => sum + Math.round((i.unit_price_minor * i.quantity_thousandths) / 1000), 0),
    [order.items],
  );
  const draftPackingMinor = useMemo(() => estimateUnbilledPackingMinor(order), [order]);

  // Once billed, display the authoritative GST invoice figures (no client-side drift).
  const subtotalMinor = activeInvoice ? activeInvoice.subtotal_minor : draftSubtotalMinor;
  const discountMinor = activeInvoice ? activeInvoice.discount_minor : order.discount_minor;
  const chargesMinor = activeInvoice ? activeInvoice.charges_minor : order.charges_minor;
  const estimatedPackingMinor = activeInvoice ? 0 : draftPackingMinor;
  const taxMinor = activeInvoice ? activeInvoice.tax_minor : 0;
  const roundOffMinor = activeInvoice ? activeInvoice.round_off_minor : 0;
  const grandTotalMinor = activeInvoice
    ? activeInvoice.grand_total_minor
    : Math.max(0, draftSubtotalMinor - order.discount_minor + order.charges_minor + draftPackingMinor);
  const totalPaidMinor = activeInvoice ? activeInvoice.paid_minor : 0;
  const balanceDueMinor = Math.max(0, grandTotalMinor - totalPaidMinor);

  const isClosed = order.status === 'CLOSED' || order.status === 'CANCELLED';
  const isBilledLocked = order.status === 'BILLED';
  const isDelivery = order.order_channel_code === 'DELIVERY';
  const canReopen = isBilledLocked && (!activeInvoice || (activeInvoice.status === 'UNPAID' && activeInvoice.paid_minor === 0));
  const totalFiredTh = firedItems.reduce((sum, i) => sum + i.quantity_thousandths, 0);
  const canSplitItems =
    !isClosed && !isBilledLocked && !activeInvoice && stagedItems.length === 0 && (firedItems.length > 1 || totalFiredTh > 1000);
  const hasAnyItems = stagedItems.length > 0 || firedItems.length > 0;
  const hasGuestInfo = Boolean(order.guest_name || order.guest_phone || order.delivery_address);
  const stagedQty = stagedItems.reduce((sum, l) => sum + l.quantity_thousandths / 1000, 0);

  const customerMatches = useMemo(() => {
    const q = customerLookupQuery.trim().toLowerCase();
    if (q.length < 2) return [];
    return customers
      .filter((c) => c.display_name.toLowerCase().includes(q) || c.phone.toLowerCase().includes(q))
      .slice(0, 5);
  }, [customerLookupQuery, customers]);

  const headerTitle = order.table_code
    ? `Table ${order.table_code} · ${order.order_number}`
    : `${getChannelLabel(order.order_channel_code)} · ${order.order_number}`;
  const headerSubtitle = [order.guest_name, order.guest_phone].filter(Boolean).join(' · ');

  const renderSectionHeader = (
    sectionKey: string,
    title: string,
    hasTopBorder: boolean,
    trailingAction?: ReactNode,
  ) => {
    const isCollapsed = collapsedSections.has(sectionKey);
    return (
      <HStack
        justify="between"
        vAlign="center"
        width="100%"
        paddingInline={3}
        paddingBlock={1.5}
        style={{
          backgroundColor: 'var(--color-background-muted)',
          borderBottom: '1px solid var(--color-border)',
          borderTop: hasTopBorder ? '1px solid var(--color-border)' : undefined,
          cursor: 'pointer',
        }}
        onClick={() => toggleSection(sectionKey)}
      >
        <Text type="label" size="xsm" color="secondary" weight="semibold">
          {title}
        </Text>
        <HStack gap={2} vAlign="center" onClick={(e) => e.stopPropagation()}>
          {trailingAction}
          <HStack
            vAlign="center"
            style={{
              transform: isCollapsed ? 'rotate(-90deg)' : 'rotate(0deg)',
              transition: 'transform 150ms ease',
            }}
            onClick={() => toggleSection(sectionKey)}
          >
            <Icon icon={ChevronDown} size="xsm" color="secondary" />
          </HStack>
        </HStack>
      </HStack>
    );
  };

  const renderStagedList = () => (
    <List density="compact" edge="padded" hasDividers>
      {stagedItems.map((it) => {
        const modText = it.selected_modifiers
          .map((m) => ((m.qty ?? 1) > 1 ? `${m.qty}× ${m.name}` : m.name))
          .join(', ');
        const displayName = it.variation_name ? `${it.item_name} (${it.variation_name})` : it.item_name;
        const lineMinor = Math.round((it.unit_price_minor * it.quantity_thousandths) / 1000);
        return (
          <ListItem
            key={it.id}
            itemKey={it.id}
            label={
              <HStack gap={1.5} vAlign="start" width="100%">
                <DietaryIcon type={it.dietary_type} size="xsm" />
                <StackItem size="fill">
                  <VStack gap={0} width="100%">
                    <Text type="body" weight="medium" size="sm" maxLines={2}>
                      {displayName}
                    </Text>
                    {modText && (
                      <Text type="supporting" color="secondary" size="xsm" wordBreak="break-word">
                        {modText}
                      </Text>
                    )}
                    {it.note && (
                      <Text type="supporting" color="secondary" size="xsm" wordBreak="break-word">
                        Note: {it.note}
                      </Text>
                    )}
                  </VStack>
                </StackItem>
              </HStack>
            }
            endContent={
              <HStack gap={1} vAlign="center" style={{ flexShrink: 0 }}>
                <HStack
                  gap={0}
                  vAlign="center"
                  style={{
                    borderRadius: 'var(--radius-element)',
                    border: '1px solid var(--color-border)',
                    flexShrink: 0,
                  }}
                >
                  <IconButton
                    icon={<Icon icon={Minus} size="xsm" />}
                    label={`Decrease ${it.item_name}`}
                    variant="ghost"
                    size="sm"
                    onClick={() => onUpdateStagedQty(it, it.quantity_thousandths - 1000)}
                  />
                  <HStack width={18} justify="center" vAlign="center">
                    <Text type="body" size="xsm" weight="semibold" hasTabularNumbers>
                      {formatQty(it.quantity_thousandths)}
                    </Text>
                  </HStack>
                  <IconButton
                    icon={<Icon icon={Plus} size="xsm" />}
                    label={`Increase ${it.item_name}`}
                    variant="ghost"
                    size="sm"
                    onClick={() => onUpdateStagedQty(it, it.quantity_thousandths + 1000)}
                  />
                </HStack>
                <HStack justify="end" vAlign="center" style={{ minWidth: 64, whiteSpace: 'nowrap', flexShrink: 0 }}>
                  <Text type="body" weight="semibold" size="sm" hasTabularNumbers>
                    {formatINR(lineMinor)}
                  </Text>
                </HStack>
              </HStack>
            }
          />
        );
      })}
    </List>
  );

  const panelBody = (
    <Layout
      height="fill"
      header={
        <LayoutHeader padding={3} hasDivider>
          <HStack justify="between" vAlign="center" width="100%" gap={2}>
            <StackItem size="fill">
              <VStack gap={0} width="100%">
                <Text type="body" size="base" weight="semibold" maxLines={1}>
                  {headerTitle}
                </Text>
                {headerSubtitle && (
                  <Text type="supporting" size="xsm" color="secondary" maxLines={1}>
                    {headerSubtitle}
                  </Text>
                )}
              </VStack>
            </StackItem>

            <HStack gap={1} vAlign="center">
              {canReopen && (
                <Button
                  label="Reopen Check"
                  variant="secondary"
                  size="sm"
                  icon={<Icon icon={RotateCcw} size="xsm" />}
                  isDisabled={isBusy}
                  onClick={onReopenOrder}
                />
              )}

              {!isClosed && !isBilledLocked && (
                <>
                  <IconButton
                    icon={<Icon icon={order.status === 'HOLD' ? PlayCircle : PauseCircle} size="sm" />}
                    label={order.status === 'HOLD' ? 'Resume held order' : 'Hold / park order'}
                    variant={order.status === 'HOLD' ? 'secondary' : 'ghost'}
                    size="sm"
                    onClick={onHoldToggle}
                  />
                  {canMoveTable && (
                    <IconButton
                      icon={<Icon icon={ArrowRightLeft} size="sm" />}
                      label="Move table"
                      variant="ghost"
                      size="sm"
                      onClick={onOpenMoveTable}
                    />
                  )}
                  {onOpenMergeTransfer && (
                    <IconButton
                      icon={<Icon icon={GitMerge} size="sm" />}
                      label="Merge or transfer items"
                      variant="ghost"
                      size="sm"
                      onClick={onOpenMergeTransfer}
                    />
                  )}
                </>
              )}

              <Popover
                isOpen={isGuestOpen}
                onOpenChange={setIsGuestOpen}
                placement="below"
                alignment="end"
                presentation="adaptive"
                width={310}
                padding={3}
                label="Guest details"
                content={
                  <VStack gap={2} width="100%">
                    <Text type="label" size="xsm" color="secondary" weight="semibold">
                      GUEST DETAILS
                    </Text>
                    <TextInput
                      label="Quick Find Customer"
                      placeholder="Search by name or phone..."
                      value={customerLookupQuery}
                      onChange={setCustomerLookupQuery}
                      size="sm"
                      width="100%"
                      hasClear
                    />
                    {customerMatches.length > 0 && (
                      <VStack gap={0.5} width="100%">
                        {customerMatches.map((cust) => (
                          <Button
                            key={cust.id}
                            label={`${cust.display_name} · ${cust.phone}`}
                            variant="ghost"
                            size="sm"
                            width="100%"
                            onClick={() => {
                              setCustomerId(cust.id);
                              setGuestName(cust.display_name);
                              setGuestPhone(cust.phone);
                              setCustomerLookupQuery('');
                            }}
                          />
                        ))}
                      </VStack>
                    )}
                    <TextInput
                      label="Phone Number"
                      placeholder="9876543210"
                      value={guestPhone}
                      onChange={(val) => {
                        setGuestPhone(val);
                        const found = findCustomerByPhone(customers, val);
                        if (found) {
                          setCustomerId(found.id);
                          setGuestName(found.display_name);
                        }
                      }}
                      size="sm"
                      width="100%"
                    />
                    <TextInput label="Guest Name" value={guestName} onChange={setGuestName} size="sm" width="100%" />
                    {isDelivery && (
                      <TextInput
                        label="Delivery Address"
                        value={deliveryAddress}
                        onChange={setDeliveryAddress}
                        size="sm"
                        width="100%"
                      />
                    )}
                    <HStack justify="end" width="100%" gap={1.5}>
                      <Button
                        label="Save"
                        variant="primary"
                        size="sm"
                        onClick={() => {
                          onSaveGuest({
                            customer_id: customerId,
                            guest_name: guestName.trim(),
                            guest_phone: guestPhone.trim(),
                            delivery_address: deliveryAddress.trim(),
                            notes: orderNote.trim(),
                          });
                          setIsGuestOpen(false);
                        }}
                      />
                    </HStack>
                  </VStack>
                }
              >
                <IconButton
                  icon={<Icon icon={UserPlus} size="sm" />}
                  label="Guest details"
                  variant={hasGuestInfo ? 'secondary' : 'ghost'}
                  size="sm"
                />
              </Popover>

              {!isClosed && !isBilledLocked && subtotalMinor > 0 && (
                <Popover
                  isOpen={isDiscountOpen}
                  onOpenChange={(open) => {
                    setIsDiscountOpen(open);
                    if (open) {
                      setDiscountMode('FIXED');
                      setDiscountValue(order.discount_minor > 0 ? Number((order.discount_minor / 100).toFixed(2)) : undefined);
                    }
                  }}
                  placement="below"
                  alignment="end"
                  presentation="adaptive"
                  width={290}
                  padding={3}
                  label="Order Discount"
                  content={
                    <VStack gap={2} width="100%">
                      <Text type="label" size="xsm" color="secondary" weight="semibold">
                        ORDER DISCOUNT
                      </Text>
                      {(() => {
                        const eligible = (discounts ?? []).filter((d) => {
                          if (!d.is_active) return false;
                          if (
                            Array.isArray(d.order_types) &&
                            d.order_types.length > 0 &&
                            !d.order_types.some((ot) => ot.toUpperCase() === order.order_channel_code.toUpperCase())
                          ) {
                            return false;
                          }
                          if (subtotalMinor < (d.min_order_minor || 0)) return false;
                          return isScheduleActiveNow(d.schedule);
                        });
                        if (eligible.length === 0) return null;
                        return (
                          <VStack gap={1} width="100%">
                            <Text type="body" size="xsm" color="secondary">
                              Presets
                            </Text>
                            <HStack gap={1} wrap="wrap">
                              {eligible.map((preset) => {
                                const amt = computePresetDiscountMinor(preset, discountableSubtotalMinor);
                                if (amt <= 0) return null;
                                return (
                                  <Button
                                    key={preset.id}
                                    label={`${preset.name} (-${formatINR(amt)})`}
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => {
                                      onApplyDiscount(amt);
                                      setIsDiscountOpen(false);
                                    }}
                                  />
                                );
                              })}
                            </HStack>
                            <Divider />
                          </VStack>
                        );
                      })()}
                      <SegmentedControl
                        label="Discount type"
                        value={discountMode}
                        onChange={(v) => {
                          setDiscountMode(v as 'PERCENT' | 'FIXED');
                          setDiscountValue(undefined);
                        }}
                        size="sm"
                        layout="fill"
                      >
                        <SegmentedControlItem value="PERCENT" label="Percent %" />
                        <SegmentedControlItem value="FIXED" label="Amount (₹)" />
                      </SegmentedControl>
                      {discountMode === 'PERCENT' && (
                        <HStack gap={1} wrap="wrap">
                          {[5, 10, 15, 20].map((pct) => (
                            <Button
                              key={pct}
                              label={`${pct}%`}
                              variant={discountValue === pct ? 'secondary' : 'ghost'}
                              size="sm"
                              onClick={() => setDiscountValue(pct)}
                            />
                          ))}
                        </HStack>
                      )}
                      <NumberInput
                        label={discountMode === 'PERCENT' ? 'Discount %' : 'Amount (₹)'}
                        value={discountValue}
                        min={0}
                        max={
                          discountMode === 'PERCENT'
                            ? 100
                            : Number((discountableSubtotalMinor / 100).toFixed(2))
                        }
                        onChange={setDiscountValue}
                        width="100%"
                      />
                      {discountableSubtotalMinor < draftSubtotalMinor && (
                        <Text type="supporting" size="xsm" color="secondary">
                          Eligible subtotal: {formatINR(discountableSubtotalMinor)}
                        </Text>
                      )}
                      <HStack justify="between" width="100%" gap={1.5}>
                        <Button
                          label="Clear"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            onApplyDiscount(0);
                            setIsDiscountOpen(false);
                          }}
                        />
                        <Button
                          label="Apply"
                          variant="primary"
                          size="sm"
                          onClick={() => {
                            const raw = discountValue ?? 0;
                            const computed =
                              discountMode === 'PERCENT'
                                ? Math.round((discountableSubtotalMinor * Math.min(100, Math.max(0, raw))) / 100)
                                : Math.max(0, Math.round(raw * 100));
                            onApplyDiscount(Math.min(discountableSubtotalMinor, computed));
                            setIsDiscountOpen(false);
                          }}
                        />
                      </HStack>
                    </VStack>
                  }
                >
                  <IconButton
                    icon={<Icon icon={Percent} size="sm" />}
                    label="Apply order discount"
                    variant={order.discount_minor > 0 ? 'secondary' : 'ghost'}
                    size="sm"
                  />
                </Popover>
              )}

              <Popover
                isOpen={isOrderNoteOpen}
                onOpenChange={setIsOrderNoteOpen}
                placement="below"
                alignment="end"
                presentation="adaptive"
                width={300}
                padding={3}
                label="Order Kitchen Note"
                content={
                  <VStack gap={2} width="100%">
                    <Text type="label" size="xsm" color="secondary" weight="semibold">
                      KITCHEN INSTRUCTIONS
                    </Text>
                    <TextArea
                      label="Kitchen Notes"
                      isLabelHidden
                      placeholder="Order-wide kitchen instructions..."
                      value={orderNote}
                      onChange={setOrderNote}
                      rows={2}
                      width="100%"
                    />
                    <HStack justify="end" width="100%">
                      <Button
                        label="Save"
                        variant="primary"
                        size="sm"
                        onClick={() => {
                          onSaveGuest({
                            customer_id: customerId,
                            guest_name: guestName.trim(),
                            guest_phone: guestPhone.trim(),
                            delivery_address: deliveryAddress.trim(),
                            notes: orderNote.trim(),
                          });
                          setIsOrderNoteOpen(false);
                        }}
                      />
                    </HStack>
                  </VStack>
                }
              >
                <IconButton
                  icon={<Icon icon={StickyNote} size="sm" />}
                  label="Order kitchen note"
                  variant={order.notes ? 'secondary' : 'ghost'}
                  size="sm"
                />
              </Popover>

              {onClose && (
                <IconButton
                  icon={<Icon icon={X} size="sm" />}
                  label="Close Cart"
                  variant="ghost"
                  size="sm"
                  onClick={onClose}
                />
              )}
            </HStack>
          </HStack>
        </LayoutHeader>
      }
      content={
        <LayoutContent padding={0} isScrollable>
          {isBilledLocked && (
            <Banner
              status="info"
              container="section"
              title="Bill generated"
              description="Collect settlement below or click Reopen to punch extra dishes."
            />
          )}

          {!hasAnyItems ? (
            <Center axis="both" width="100%" minHeight={200} padding={4}>
              <EmptyState
                title={order.table_code ? 'No items added' : 'Order is empty'}
                description="Select dishes from the menu or enter a short code."
                isCompact
              />
            </Center>
          ) : (
            <VStack gap={0} width="100%">
              {stagedItems.length > 0 &&
                (kotGroups.length > 0 ? (
                  <VStack gap={0} width="100%">
                    {renderSectionHeader('new-items', `NEW ITEMS (${stagedQty})`, false)}
                    {!collapsedSections.has('new-items') && renderStagedList()}
                  </VStack>
                ) : (
                  renderStagedList()
                ))}

              {kotGroups.map((group, idx) => {
                const groupQty = group.items.reduce((sum, e) => sum + e.qtyTh / 1000, 0);
                const sectionKey = `kot:${group.id}`;
                const isCollapsed = collapsedSections.has(sectionKey);
                const prevExpanded =
                  idx === 0
                    ? stagedItems.length > 0 && !collapsedSections.has('new-items')
                    : !collapsedSections.has(`kot:${kotGroups[idx - 1]!.id}`);

                return (
                  <VStack key={group.id} gap={0} width="100%">
                    {renderSectionHeader(sectionKey, `${group.label} (${groupQty})`, prevExpanded)}
                    {!isCollapsed && (
                      <List density="compact" edge="padded" hasDividers>
                        {group.items.map(({ line, qtyTh }) => {
                          const modText = line.selected_modifiers
                            .map((m) => ((m.qty ?? 1) > 1 ? `${m.qty}× ${m.name}` : m.name))
                            .join(', ');
                          const netMinor = line.is_complimentary
                            ? 0
                            : Math.round((line.unit_price_minor * qtyTh) / 1000);
                          const canMutateLine = !isClosed && !isBilledLocked && !activeInvoice;

                          return (
                            <ListItem
                              key={`${group.id}:${line.id}`}
                              itemKey={`${group.id}:${line.id}`}
                              label={
                                <HStack gap={1.5} vAlign="start" width="100%">
                                  <DietaryIcon type={line.dietary_type} size="xsm" />
                                  <StackItem size="fill">
                                    <VStack gap={0} width="100%">
                                      <HStack gap={1} vAlign="center" wrap="wrap">
                                        <Text type="body" weight="medium" size="sm" maxLines={2}>
                                          {line.variation_name ? `${line.item_name} (${line.variation_name})` : line.item_name}
                                        </Text>
                                        {line.is_complimentary && <Badge label="COMP" variant="info" />}
                                      </HStack>
                                      {modText && (
                                        <Text type="supporting" color="secondary" size="xsm" wordBreak="break-word">
                                          {modText}
                                        </Text>
                                      )}
                                      {line.note && (
                                        <Text type="supporting" color="secondary" size="xsm" wordBreak="break-word">
                                          Note: {line.note}
                                        </Text>
                                      )}
                                      <Text type="supporting" color="secondary" size="xsm">
                                        {formatLineKitchenStatus(line.kitchen_status)}
                                      </Text>
                                    </VStack>
                                  </StackItem>
                                </HStack>
                              }
                              endContent={
                                <HStack gap={1} vAlign="center" style={{ flexShrink: 0 }}>
                                  {canMutateLine && (
                                    <>
                                      <IconButton
                                        icon={<Icon icon={Gift} size="xsm" />}
                                        label={line.is_complimentary ? 'Remove comp' : 'Mark complimentary'}
                                        variant={line.is_complimentary ? 'secondary' : 'ghost'}
                                        size="sm"
                                        onClick={() => onToggleComp(line)}
                                      />
                                      <IconButton
                                        icon={<Icon icon={Ban} size="xsm" />}
                                        label={`Void ${line.item_name}`}
                                        variant="ghost"
                                        size="sm"
                                        onClick={() => onVoidItem(line)}
                                      />
                                    </>
                                  )}
                                  <Badge label={formatQty(qtyTh)} variant="neutral" />
                                  <HStack justify="end" vAlign="center" style={{ minWidth: 64, whiteSpace: 'nowrap', flexShrink: 0 }}>
                                    <Text type="body" weight="semibold" size="sm" hasTabularNumbers>
                                      {formatINR(netMinor)}
                                    </Text>
                                  </HStack>
                                </HStack>
                              }
                            />
                          );
                        })}
                      </List>
                    )}
                  </VStack>
                );
              })}

              {(activeInvoice || creditNotes.length > 0) && (
                <VStack gap={0} width="100%">
                  {renderSectionHeader(
                    'bills',
                    creditNotes.length > 0 ? 'INVOICE & CREDIT NOTES' : 'TAX INVOICE',
                    kotGroups.length > 0 || stagedItems.length > 0,
                  )}
                  {!collapsedSections.has('bills') && (
                    <List density="compact" edge="padded" hasDividers>
                      {[...(activeInvoice ? [activeInvoice] : []), ...creditNotes].map((inv) => {
                        const isCreditNote = inv.invoice_type === 'CREDIT_NOTE';
                        const invDue = Math.max(0, inv.grand_total_minor - inv.paid_minor);
                        const isPaid = inv.status === 'PAID' || invDue === 0;
                        return (
                          <ListItem
                            key={inv.id}
                            itemKey={inv.id}
                            label={
                              <VStack gap={0} width="100%">
                                <HStack gap={1.5} vAlign="center" wrap="wrap">
                                  <Text type="body" size="sm" weight="medium">
                                    {inv.invoice_number}
                                  </Text>
                                  {isCreditNote ? (
                                    <Badge label="Credit Note" variant="info" />
                                  ) : (
                                    <Badge
                                      label={isPaid ? 'Paid' : `Due ${formatINR(invDue)}`}
                                      variant={isPaid ? 'success' : 'warning'}
                                    />
                                  )}
                                </HStack>
                                <Text type="supporting" size="xsm" color="secondary" hasTabularNumbers>
                                  Total {formatINR(inv.grand_total_minor)}
                                  {!isCreditNote && inv.paid_minor > 0 ? ` · Paid ${formatINR(inv.paid_minor)}` : ''}
                                  {(inv.refunded_minor ?? 0) > 0 ? ` · Refunded ${formatINR(inv.refunded_minor)}` : ''}
                                </Text>
                              </VStack>
                            }
                            endContent={
                              <HStack gap={1} vAlign="center">
                                {!isCreditNote && !isPaid && (
                                  <Button
                                    label="Pay"
                                    variant="secondary"
                                    size="sm"
                                    isDisabled={isBusy}
                                    onClick={() => onSettleInvoice(inv)}
                                  />
                                )}
                                <IconButton
                                  icon={<Icon icon={Printer} size="xsm" />}
                                  label={`Print ${inv.invoice_number}`}
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => onPrintInvoice(inv)}
                                />
                                {!isCreditNote && inv.status === 'UNPAID' && inv.paid_minor === 0 && (
                                  <IconButton
                                    icon={<Icon icon={Ban} size="xsm" />}
                                    label={`Cancel ${inv.invoice_number}`}
                                    variant="ghost"
                                    size="sm"
                                    isDisabled={isBusy}
                                    onClick={() => onCancelInvoice(inv)}
                                  />
                                )}
                              </HStack>
                            }
                          />
                        );
                      })}
                    </List>
                  )}
                </VStack>
              )}
            </VStack>
          )}
        </LayoutContent>
      }
      footer={
        <LayoutFooter padding={0} hasDivider>
          <VStack gap={0} width="100%">
            {hasAnyItems && (
              <BillBreakdownSection
                subtotalMinor={subtotalMinor}
                discountMinor={discountMinor}
                chargesMinor={chargesMinor}
                chargesBreakdown={activeInvoice?.charges_breakdown}
                estimatedPackingMinor={estimatedPackingMinor}
                taxMinor={taxMinor}
                roundOffMinor={roundOffMinor}
              />
            )}

            <VStack gap={2} width="100%" padding={3}>
              {hasAnyItems && (
                <>
                  <HStack justify="between" vAlign="center" width="100%">
                    <Text type="body" size="base" weight="semibold">
                      {totalPaidMinor > 0 ? 'Balance Due' : 'Grand Total'}
                    </Text>
                    <Text type="body" size="lg" weight="bold" hasTabularNumbers>
                      {formatINR(balanceDueMinor)}
                    </Text>
                  </HStack>
                  {totalPaidMinor > 0 && (
                    <HStack justify="between" vAlign="center" width="100%">
                      <Text type="supporting" size="xsm" color="secondary">
                        Already Paid
                      </Text>
                      <Text type="supporting" size="xsm" color="secondary" hasTabularNumbers>
                        {formatINR(totalPaidMinor)}
                      </Text>
                    </HStack>
                  )}
                  <Divider />
                </>
              )}

              {!isClosed && (
                <VStack gap={1.5} width="100%">
                  <Button
                    label={`Fire Prep Ticket${stagedItems.length > 0 ? ` (${stagedQty})` : ''}`}
                    variant={!isBilledLocked && stagedItems.length > 0 ? 'primary' : 'secondary'}
                    size="sm"
                    width="100%"
                    icon={<Icon icon={Flame} size="sm" />}
                    isLoading={isBusy}
                    isDisabled={stagedItems.length === 0 || isBilledLocked}
                    onClick={onFireKot}
                  />

                  <HStack gap={1.5} width="100%" wrap="wrap">
                    {!activeInvoice && hasAnyItems && onOpenCharges && (
                      <Button
                        label="Charges"
                        variant="secondary"
                        size="sm"
                        isDisabled={isBusy || isBilledLocked || !order.id}
                        onClick={onOpenCharges}
                      />
                    )}
                    {!activeInvoice && firedItems.length > 0 && onPrintEstimate && (
                      <Button
                        label="Estimate"
                        variant="secondary"
                        size="sm"
                        icon={<Icon icon={Printer} size="xsm" />}
                        isDisabled={isBusy || isBilledLocked || !order.id}
                        onClick={onPrintEstimate}
                      />
                    )}
                  </HStack>

                  <HStack gap={1.5} width="100%" wrap="wrap">
                    {!activeInvoice && firedItems.length > 0 && (
                      <>
                        {onSettleEstimate ? (
                          <StackItem size="fill">
                            <Button
                              label={`Settle · ${formatINR(grandTotalMinor)}`}
                              variant={stagedItems.length === 0 ? 'primary' : 'secondary'}
                              size="md"
                              width="100%"
                              icon={<Icon icon={CreditCard} size="sm" />}
                              isDisabled={isBusy || stagedItems.length > 0 || isBilledLocked}
                              onClick={onSettleEstimate}
                            />
                          </StackItem>
                        ) : null}
                        <Button
                          label="Issue Tax Invoice"
                          variant={!onSettleEstimate && stagedItems.length === 0 ? 'primary' : 'secondary'}
                          size={onSettleEstimate ? 'sm' : 'md'}
                          icon={<Icon icon={Receipt} size="sm" />}
                          isDisabled={isBusy || stagedItems.length > 0 || isBilledLocked}
                          onClick={onGenerateBill}
                        />
                        {canSplitItems && (
                          <IconButton
                            icon={<Icon icon={Scissors} size="sm" />}
                            label="Split items into separate order"
                            variant="secondary"
                            size="md"
                            isDisabled={isBusy}
                            onClick={onOpenSplit}
                          />
                        )}
                      </>
                    )}
                    {activeInvoice && activeInvoice.status !== 'PAID' && (
                      <StackItem size="fill">
                        <Button
                          label={`Settle · ${formatINR(Math.max(0, activeInvoice.grand_total_minor - activeInvoice.paid_minor))}`}
                          variant="primary"
                          size="md"
                          width="100%"
                          icon={<Icon icon={CreditCard} size="sm" />}
                          isDisabled={isBusy}
                          onClick={() => onSettleInvoice(activeInvoice)}
                        />
                      </StackItem>
                    )}
                    {activeInvoice && (
                      <IconButton
                        icon={<Icon icon={Printer} size="sm" />}
                        label={`Print ${activeInvoice.invoice_number}`}
                        variant="secondary"
                        size="md"
                        onClick={() => onPrintInvoice(activeInvoice)}
                      />
                    )}
                  </HStack>
                </VStack>
              )}

              {isClosed && (
                <Text type="supporting" size="sm" color="secondary">
                  Order {order.status.toLowerCase()} · Issue a Credit Note in Checks &amp; Invoices for post-settlement refunds.
                </Text>
              )}
            </VStack>
          </VStack>
        </LayoutFooter>
      }
    />
  );

  return resizable ? (
    <LayoutPanel
      width={410}
      resizable={resizable}
      hasDivider={false}
      isScrollable={false}
      padding={0}
      role="complementary"
      label="Order Billing Panel"
    >
      {panelBody}
    </LayoutPanel>
  ) : (
    panelBody
  );
});
