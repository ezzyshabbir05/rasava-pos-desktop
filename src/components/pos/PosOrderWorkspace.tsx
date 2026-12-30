import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Center } from '@astryxdesign/core/Center';
import { ClickableCard } from '@astryxdesign/core/ClickableCard';
import { Drawer } from '@astryxdesign/core/Drawer';
import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Grid } from '@astryxdesign/core/Grid';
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
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { ResizeHandle, useResizable } from '@astryxdesign/core/Resizable';
import { Selector } from '@astryxdesign/core/Selector';
import { Tab, TabList } from '@astryxdesign/core/TabList';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import {
  ArrowLeft,
  Ban,
  CheckCircle2,
  Hash,
  Info,
  Minus,
  Plus,
  Search,
  ShoppingBag,
  SlidersHorizontal,
  Star,
} from '../icons.tsx';
import { DietaryIcon } from '../DietaryIcon.tsx';
import {
  estimateUnbilledPackingMinor,
  formatINR,
  getApplicableAddonGroups,
  getItemPriceLabel,
  isScheduleActiveNow,
  type CustomerDto,
  type DiscountPreset,
  type InvoiceRecord,
  type LocalMenuItem,
  type LocalMenuPayload,
  type OrderDetail,
  type OrderSummary,
  type SelectedModifier,
} from '../../lib/pos-types.ts';
import {
  canApplyDiscountBps,
  canVoidAmountMinor,
  hasPermission,
  type PermissionCode,
  type StaffSession,
} from '../../lib/permissions.ts';
import type { LocalFloorplanPayload } from '../TablesPage.tsx';
import { FormDialog } from '../ui/FormDialog.tsx';
import { WorkspaceHeader } from '../WorkspaceHeader.tsx';
import { getChannelLabel } from '../../lib/presenters.ts';
import { CancelKotItemDialog, type CancelItemTarget } from './CancelKotItemDialog.tsx';
import { ItemCustomizeDialog } from './ItemCustomizeDialog.tsx';
import { ItemDetailsDialog, type ExtendedMenuItem } from './ItemDetailsDialog.tsx';
import { ManagerApprovalDialog } from './ManagerApprovalDialog.tsx';
import { MergeTransferDialog } from './MergeTransferDialog.tsx';
import { CheckChargesDialog, type CheckChargeAction } from './CheckChargesDialog.tsx';
import { OrderBillingPanel } from './OrderBillingPanel.tsx';
import { ReceiptPreviewDialog } from './ReceiptPreviewDialog.tsx';
import { SettlePaymentDialog } from './SettlePaymentDialog.tsx';
import { SplitBillDialog } from './SplitBillDialog.tsx';

function parseShortCode(raw: string): { code: string; qty: number; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed.includes('*')) return { code: trimmed, qty: 1 };
  const parts = trimmed.split('*');
  if (parts.length !== 2) return { code: '', qty: 1, error: 'Use qty*code (e.g. 2*101)' };
  const left = parts[0]!.trim();
  const right = parts[1]!.trim();
  if (/^\d+$/.test(left) && right) return { code: right, qty: Math.max(1, Number(left)) };
  if (/^\d+$/.test(right) && left) return { code: left, qty: Math.max(1, Number(right)) };
  return { code: '', qty: 1, error: 'Use qty*code (e.g. 2*101)' };
}

const PosMenuItemCard = memo(function PosMenuItemCard({
  item,
  priceLabel,
  hasCustomizations,
  stagedQty,
  isFavorite,
  disabled,
  onSelectCard,
  onDecrement,
  onToggleFavorite,
  onToggleStock,
  onShowDetails,
}: {
  item: ExtendedMenuItem;
  priceLabel: string;
  hasCustomizations: boolean;
  stagedQty: number;
  isFavorite: boolean;
  disabled: boolean;
  onSelectCard: (item: ExtendedMenuItem) => void;
  onDecrement: (itemId: string) => void;
  onToggleFavorite: (itemId: string) => void;
  onToggleStock: (item: ExtendedMenuItem) => void;
  onShowDetails: (item: ExtendedMenuItem) => void;
}) {
  const formattedPrice = priceLabel;

  const menuOptions: DropdownMenuOption[] = [
    {
      id: 'fav',
      label: isFavorite ? 'Remove from Favourites' : 'Mark as Favourite',
      icon: <Icon icon={Star} size="sm" color={isFavorite ? 'accent' : 'secondary'} />,
      onClick: () => onToggleFavorite(item.id),
    },
    {
      id: 'details',
      label: 'Item Details',
      icon: <Icon icon={Info} size="sm" />,
      onClick: () => onShowDetails(item),
    },
    {
      id: 'stock',
      label: item.is_available ? 'Mark Unavailable' : 'Mark Available',
      icon: <Icon icon={item.is_available ? Ban : CheckCircle2} size="sm" />,
      onClick: () => onToggleStock(item),
    },
  ];

  if (hasCustomizations && item.is_available) {
    menuOptions.push({ type: 'divider' });
    menuOptions.push({
      id: 'customize-add',
      label: 'Customise & Add',
      icon: <Icon icon={SlidersHorizontal} size="sm" />,
      onClick: () => onSelectCard(item),
    });
  }

  return (
    <ClickableCard
      label={`${item.name} — ${formattedPrice}`}
      padding={2}
      variant={item.is_available ? 'default' : 'muted'}
      elevation="none"
      isDisabled={!item.is_available || disabled}
      onClick={() => onSelectCard(item)}
    >
      <VStack gap={1} width="100%" height="100%" justify="between">
        <VStack gap={0.5} width="100%">
          <HStack justify="between" vAlign="center" width="100%" gap={1}>
            <HStack gap={1.5} vAlign="center">
              <DietaryIcon type={item.dietary_type} size="xsm" />
              {item.short_code && (
                <Text type="supporting" size="xsm" color="secondary" weight="semibold" hasTabularNumbers>
                  {item.short_code.toUpperCase()}
                </Text>
              )}
              {isFavorite && <Icon icon={Star} size="xsm" color="accent" />}
            </HStack>
            <HStack
              onClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
            >
              <MoreMenu
                items={menuOptions}
                label={`${item.name} options`}
                size="sm"
                variant="ghost"
                placement="below"
                alignment="end"
              />
            </HStack>
          </HStack>

          <Text type="body" weight="semibold" size="sm" maxLines={2}>
            {item.name}
          </Text>
        </VStack>

        <HStack justify="between" vAlign="center" width="100%" gap={1.5}>
          <Text type="body" weight="bold" size="sm" hasTabularNumbers style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
            {formattedPrice}
          </Text>

          {!item.is_available ? (
            <Text type="supporting" size="xsm" color="secondary" weight="medium">
              Out
            </Text>
          ) : (
            <HStack
              gap={0}
              vAlign="center"
              style={{
                borderRadius: 'var(--radius-element)',
                border: '1px solid var(--color-border)',
                flexShrink: 0,
              }}
              onClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
            >
              {stagedQty > 0 && (
                <>
                  <IconButton
                    icon={<Icon icon={Minus} size="xsm" />}
                    label={`Remove one ${item.name}`}
                    variant="ghost"
                    size="sm"
                    onClick={() => onDecrement(item.id)}
                  />
                  <HStack width={18} justify="center" vAlign="center">
                    <Text type="body" size="xsm" weight="semibold" hasTabularNumbers>
                      {stagedQty}
                    </Text>
                  </HStack>
                </>
              )}
              <IconButton
                icon={<Icon icon={Plus} size="xsm" />}
                label={`Add ${item.name}`}
                variant="ghost"
                size="sm"
                isDisabled={disabled}
                onClick={() => onSelectCard(item)}
              />
            </HStack>
          )}
        </HStack>
      </VStack>
    </ClickableCard>
  );
});

export function PosOrderWorkspace({
  order,
  menu,
  floorplan,
  allOrders,
  customers,
  paymentMethods,
  discounts,
  cookingPresets,
  actorName,
  outletName,
  gstin,
  session,
  onOrderUpdated,
  onMenuChanged,
  onBack,
}: {
  order: OrderDetail;
  menu: LocalMenuPayload;
  floorplan: LocalFloorplanPayload;
  allOrders: OrderSummary[];
  customers: CustomerDto[];
  paymentMethods?: Array<{
    code: string;
    name: string;
    is_credit_account: boolean;
    requires_reference: boolean;
    requires_customer: boolean;
    is_active: boolean;
  }>;
  discounts?: DiscountPreset[];
  cookingPresets: string[];
  actorName: string;
  outletName: string;
  gstin?: string | null;
  session: StaffSession | null;
  onOrderUpdated: (next: OrderDetail) => void;
  onMenuChanged?: () => void;
  onBack: () => void;
}) {
  const toast = useToast();
  const electron = window.rasavaElectron;
  const searchInputRef = useRef<HTMLInputElement>(null);
  const desktopContainerRef = useRef<HTMLDivElement | null>(null);

  const [selectedCat, setSelectedCat] = useState('all');
  const [search, setSearch] = useState('');
  const [shortCode, setShortCode] = useState('');
  const [shortCodeError, setShortCodeError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [isCompactViewport, setIsCompactViewport] = useState(false);
  const [isCartDrawerOpen, setIsCartDrawerOpen] = useState(false);
  const [containerWidth, setContainerWidth] = useState(0);

  const [favoriteIds, setFavoriteIds] = useState<Set<string>>(() => {
    try {
      const raw = window.localStorage.getItem('rasava:pos-favorites');
      const arr = raw ? (JSON.parse(raw) as unknown) : [];
      return Array.isArray(arr) ? new Set(arr.map(String)) : new Set();
    } catch {
      return new Set();
    }
  });

  const [customState, setCustomState] = useState<{
    item: ExtendedMenuItem;
    initialQty?: number;
    initialVariationId?: string | null;
  } | null>(null);
  const customItem = customState?.item ?? null;
  const [detailsItem, setDetailsItem] = useState<ExtendedMenuItem | null>(null);
  const [cancelTarget, setCancelTarget] = useState<CancelItemTarget | null>(null);
  const [splitOpen, setSplitOpen] = useState(false);
  const [chargesOpen, setChargesOpen] = useState(false);
  const [estimatePreview, setEstimatePreview] = useState<import('../../lib/pos-types.ts').EstimatePreview | null>(null);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [targetTableId, setTargetTableId] = useState('');
  const [cancelInvTarget, setCancelInvTarget] = useState<InvoiceRecord | null>(null);
  const [cancelInvReason, setCancelInvReason] = useState('');
  const [reopenOpen, setReopenOpen] = useState(false);
  const [reopenReason, setReopenReason] = useState('');
  const [settleInvoice, setSettleInvoice] = useState<InvoiceRecord | null>(null);
  const [previewInvoice, setPreviewInvoice] = useState<InvoiceRecord | null>(null);
  const [pinAction, setPinAction] = useState<{
    title: string;
    requiredPermission: PermissionCode;
    requestedAmountMinor?: number;
    requestedBps?: number;
    run: (approvalToken: string) => Promise<void>;
  } | null>(null);

  const categoriesMaxSize =
    containerWidth > 0 ? Math.min(280, Math.max(150, Math.floor((containerWidth - 320) * 0.35))) : 280;
  const billingMaxSize =
    containerWidth > 0 ? Math.min(560, Math.max(320, containerWidth - 150 - 320)) : 560;

  const categoriesResizable = useResizable({ defaultSize: 196, minSize: 150, maxSize: categoriesMaxSize });
  const billingResizable = useResizable({ defaultSize: 410, minSize: 320, maxSize: billingMaxSize });

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 1023px)');
    const sync = () => {
      setIsCompactViewport(mq.matches);
      if (!mq.matches) setIsCartDrawerOpen(false);
    };
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    if (isCompactViewport) return;
    const el = desktopContainerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    setContainerWidth(el.clientWidth);
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) setContainerWidth(Math.round(entry.contentRect.width));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [isCompactViewport]);

  // F2 / `/` focuses the menu search input like Rasava-The-Great
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F2') {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === '/' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const toggleFavorite = useCallback((itemId: string) => {
    setFavoriteIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      try {
        window.localStorage.setItem('rasava:pos-favorites', JSON.stringify(Array.from(next)));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  const catalogCategories = useMemo(() => {
    const base = [{ id: 'all', name: `All (${menu.items.length})` }];
    if (favoriteIds.size > 0) base.push({ id: 'favorites', name: `Favourites (${favoriteIds.size})` });
    for (const c of menu.categories) base.push({ id: c.id, name: c.name });
    return base;
  }, [favoriteIds.size, menu.categories, menu.items.length]);

  const activeSectionId = useMemo(() => {
    if (!order.table_id) return null;
    return floorplan.tables.find((t) => t.id === order.table_id)?.section_id ?? null;
  }, [floorplan.tables, order.table_id]);

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    const activeCatIds = new Set(
      menu.categories.filter((c) => isScheduleActiveNow(c.availability_schedule)).map((c) => c.id),
    );
    return menu.items.filter((i) => {
      if (!activeCatIds.has(i.category_id)) return false;
      if (!isScheduleActiveNow(i.availability_schedule)) return false;
      if (i.order_types.length > 0 && !i.order_types.includes(order.order_channel_code)) return false;
      if (selectedCat === 'favorites' && !favoriteIds.has(i.id) && !i.is_favorite) return false;
      if (selectedCat !== 'all' && selectedCat !== 'favorites' && i.category_id !== selectedCat) return false;
      if (!q) return true;
      return i.name.toLowerCase().includes(q) || (i.short_code?.toLowerCase().includes(q) ?? false);
    });
  }, [favoriteIds, menu.categories, menu.items, order.order_channel_code, search, selectedCat]);

  const stagedQtyByMenuId = useMemo(() => {
    const map: Record<string, number> = {};
    for (const it of order.items) {
      if (it.kitchen_status === 'STAGED' && it.menu_item_id) {
        map[it.menu_item_id] = (map[it.menu_item_id] ?? 0) + Math.round(it.quantity_thousandths / 1000);
      }
    }
    return map;
  }, [order.items]);

  const subtotalMinor = useMemo(
    () =>
      order.items
        .filter((i) => i.kitchen_status !== 'VOID' && !i.is_complimentary)
        .reduce((sum, i) => sum + Math.round((i.unit_price_minor * i.quantity_thousandths) / 1000), 0),
    [order.items],
  );
  const activeInvForFooter = order.invoices?.find((i) => i.status !== 'CANCELLED' && i.invoice_type !== 'CREDIT_NOTE');
  const grandTotalMinor = activeInvForFooter
    ? activeInvForFooter.grand_total_minor
    : Math.max(0, subtotalMinor - order.discount_minor + order.charges_minor + estimateUnbilledPackingMinor(order));
  const totalOrderQty = useMemo(
    () => order.items.filter((i) => i.kitchen_status !== 'VOID').reduce((s, i) => s + i.quantity_thousandths / 1000, 0),
    [order.items],
  );

  const occupiedTableIds = useMemo(
    () =>
      new Set(
        allOrders
          .filter((o) => o.id !== order.id && o.table_id && ['OPEN', 'BILLED', 'HOLD'].includes(o.status))
          .map((o) => o.table_id as string),
      ),
    [allOrders, order.id],
  );
  const vacantTables = floorplan.tables.filter((t) => !occupiedTableIds.has(t.id));
  const isLockedForPunch = order.status === 'CLOSED' || order.status === 'CANCELLED' || order.status === 'BILLED';

  const createOrderPromiseRef = useRef<Promise<string | null> | null>(null);
  const ensureOrderId = useCallback(async (): Promise<string | null> => {
    if (order.id) return order.id;
    if (!electron) return null;
    if (createOrderPromiseRef.current) return createOrderPromiseRef.current;
    const p = (async () => {
      try {
        const createRes = await electron.bridge<OrderDetail>('/local/orders', {
          method: 'POST',
          body: {
            order_channel_code: order.order_channel_code,
            table_id: order.table_id,
            customer_id: order.customer_id,
            guest_name: order.guest_name,
            guest_phone: order.guest_phone,
            delivery_address: order.delivery_address,
            actor_name: actorName,
          },
        });
        if (!createRes.ok || !createRes.data) {
          toast({ type: 'error', body: createRes.error?.message || 'Failed to create order' });
          return null;
        }
        onOrderUpdated(createRes.data);
        return createRes.data.id;
      } finally {
        createOrderPromiseRef.current = null;
      }
    })();
    createOrderPromiseRef.current = p;
    return p;
  }, [actorName, electron, onOrderUpdated, order.customer_id, order.delivery_address, order.guest_name, order.guest_phone, order.id, order.order_channel_code, order.table_id, toast]);

  const addItemToOrder = useCallback(
    async (
      itemId: string,
      qtyThousandths: number,
      modifiers: SelectedModifier[],
      note: string,
      variationId?: string | null,
      openPriceMinor?: number | null,
    ) => {
      if (!electron) return;
      setBusy(true);
      try {
        const orderId = await ensureOrderId();
        if (!orderId) return;
        const res = await electron.bridge<OrderDetail>(`/local/orders/${orderId}/items`, {
          method: 'POST',
          body: {
            item_id: itemId,
            variation_id: variationId ?? null,
            open_price_minor: openPriceMinor ?? null,
            quantity_thousandths: qtyThousandths,
            modifiers,
            note,
          },
        });
        if (!res.ok || !res.data) {
          toast({ type: 'error', body: res.error?.message || 'Failed to add item' });
          return;
        }
        onOrderUpdated(res.data);
      } finally {
        setBusy(false);
      }
    },
    [electron, ensureOrderId, onOrderUpdated, toast],
  );

  const handleSelectCard = useCallback(
    (item: LocalMenuItem) => {
      if (!item.is_available) return;
      if (isLockedForPunch) {
        toast({ body: order.status === 'BILLED' ? 'Bill is locked — click Reopen to add items.' : 'Order is closed.' });
        return;
      }
      const hasAnyAddons = menu.menu_item_addon_groups.some((l) => l.menu_item_id === item.id);
      const needsDialog =
        item.has_variations ||
        item.is_open_price ||
        item.allow_decimals ||
        hasAnyAddons;
      if (needsDialog) {
        setCustomState({ item });
      } else {
        void addItemToOrder(item.id, 1000, [], '');
      }
    },
    [addItemToOrder, isLockedForPunch, menu.menu_item_addon_groups, order.status, toast],
  );

  const handleDecrementMenuItem = useCallback(
    async (itemId: string) => {
      if (!electron) return;
      const line = [...order.items].reverse().find((i) => i.kitchen_status === 'STAGED' && i.menu_item_id === itemId);
      if (!line) return;
      const res = await electron.bridge<OrderDetail>(`/local/orders/${order.id}/items/${line.id}`, {
        method: 'PATCH',
        body: { quantity_thousandths: line.quantity_thousandths - 1000 },
      });
      if (res.ok && res.data) onOrderUpdated(res.data);
    },
    [electron, onOrderUpdated, order.id, order.items],
  );

  const handleToggleStock = useCallback(
    async (item: LocalMenuItem, nextAvail?: boolean, autoTurnOnAt?: string | null) => {
      if (!electron) return;
      const targetAvail = nextAvail ?? !item.is_available;
      const res = await electron.bridge(`/local/menu/${item.id}/availability`, {
        method: 'POST',
        body: { is_available: targetAvail, auto_turn_on_at: autoTurnOnAt ?? null },
      });
      if (!res.ok) {
        toast({ type: 'error', body: res.error?.message || 'Unable to update availability.' });
        return;
      }
      toast({ type: 'info', body: `${item.name} marked ${targetAvail ? 'available' : 'unavailable'}.` });
      onMenuChanged?.();
    },
    [electron, onMenuChanged, toast],
  );

  async function handleShortCodeEnter() {
    if (isLockedForPunch) {
      toast({ body: 'Order is locked — reopen first to punch items.' });
      return;
    }
    const parsed = parseShortCode(shortCode);
    if (parsed.error) {
      setShortCodeError(parsed.error);
      return;
    }
    const norm = parsed.code.toLowerCase();
    const varMatch =
      menu.menu_item_variations.find((v) => v.is_active && v.is_available && v.barcode?.toLowerCase() === norm) ??
      menu.menu_item_variations.find((v) => v.is_active && v.is_available && v.short_code?.toLowerCase() === norm) ??
      menu.menu_item_variations.find((v) => v.is_active && v.is_available && v.short_code?.toLowerCase().startsWith(norm));
    if (varMatch) {
      const parentItem = menu.items.find((i) => i.id === varMatch.menu_item_id && i.is_available);
      if (parentItem) {
        setShortCode('');
        setShortCodeError(null);
        const varAddons = getApplicableAddonGroups(menu, parentItem.id, varMatch.id);
        if (parentItem.is_open_price || varAddons.length > 0) {
          setCustomState({ item: parentItem, initialQty: parsed.qty, initialVariationId: varMatch.id });
          return;
        }
        await addItemToOrder(parentItem.id, parsed.qty * 1000, [], '', varMatch.id);
        toast({ type: 'info', body: `Added ${parsed.qty} × ${parentItem.name} (${varMatch.name})` });
        return;
      }
    }
    const match =
      menu.items.find((i) => i.is_available && i.barcode?.toLowerCase() === norm) ??
      menu.items.find((i) => i.is_available && i.short_code?.toLowerCase() === norm) ??
      menu.items.find((i) => i.is_available && i.short_code?.toLowerCase().startsWith(norm));
    if (!match) {
      setShortCodeError(`No dish matches "${parsed.code}"`);
      return;
    }
    setShortCode('');
    setShortCodeError(null);
    const hasAnyAddons = menu.menu_item_addon_groups.some((l) => l.menu_item_id === match.id);
    if (match.has_variations || match.is_open_price || match.allow_decimals || hasAnyAddons) {
      setCustomState({ item: match, initialQty: parsed.qty });
      return;
    }
    await addItemToOrder(match.id, parsed.qty * 1000, [], '');
    toast({ type: 'info', body: `Added ${parsed.qty} × ${match.name}` });
  }

  async function runReprint(inv: InvoiceRecord, approvalToken?: string) {
    if (!electron) return;
    const res = await electron.bridge<{
      is_reprint: boolean;
      reprint_count: number;
      original_printed_at: number | null;
    }>(`/local/invoices/${inv.id}/reprint`, {
      method: 'POST',
      body: { approval_token: approvalToken },
    });
    if (!res.ok || !res.data) {
      toast({ type: 'error', body: res.error?.message || 'Reprint failed' });
      return;
    }
    const updatedInv: InvoiceRecord = {
      ...inv,
      reprint_count: res.data.reprint_count,
      original_printed_at: res.data.original_printed_at,
    };
    setPreviewInvoice(updatedInv);
    onOrderUpdated({ ...order, invoices: order.invoices.map((x) => (x.id === inv.id ? updatedInv : x)) });
  }

  async function applyDiscount(discountMinor: number, approvalToken?: string) {
    if (!electron) return;
    const res = await electron.bridge<OrderDetail>(`/local/orders/${order.id}/discount`, {
      method: 'POST',
      body: { discount_minor: discountMinor, approval_token: approvalToken },
    });
    if (!res.ok || !res.data) {
      toast({ type: 'error', body: res.error?.message || 'Could not apply discount' });
      return;
    }
    onOrderUpdated(res.data);
  }

  async function runCancelInvoice(inv: InvoiceRecord, reason: string, approvalToken?: string) {
    if (!electron) return;
    setBusy(true);
    try {
      const res = await electron.bridge<OrderDetail | { ok?: boolean }>(`/local/invoices/${inv.id}/cancel`, {
        method: 'POST',
        body: { reason: reason.trim() || 'Cancelled by cashier', approval_token: approvalToken },
      });
      if (!res.ok || !res.data) {
        toast({ type: 'error', body: res.error?.message || 'Cancel failed' });
        return;
      }
      if ('items' in res.data && Array.isArray(res.data.items)) {
        onOrderUpdated(res.data as OrderDetail);
      } else {
        const refreshed = await electron.bridge<OrderDetail>(`/local/orders/${order.id}`);
        if (refreshed.ok && refreshed.data) onOrderUpdated(refreshed.data);
      }
      setCancelInvTarget(null);
      setCancelInvReason('');
      toast({ type: 'info', body: `Cancelled ${inv.invoice_number}.` });
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenCharges() {
    if (!electron || !order.id) return;
    setBusy(true);
    try {
      const res = await electron.bridge<import('../../lib/pos-types.ts').EstimatePreview>(
        `/local/orders/${order.id}/estimate`,
        { method: 'POST', body: {} },
      );
      if (!res.ok || !res.data) {
        toast({ type: 'error', body: res.error?.message || 'Could not load check charges' });
        return;
      }
      setEstimatePreview(res.data);
      setChargesOpen(true);
    } finally {
      setBusy(false);
    }
  }

  async function handlePrintEstimate() {
    if (!electron || !order.id) return;
    setBusy(true);
    try {
      const res = await electron.bridge<{ ok: boolean; estimate: import('../../lib/pos-types.ts').EstimatePreview }>(
        `/local/orders/${order.id}/estimate/print`,
        { method: 'POST', body: {} },
      );
      if (!res.ok || !res.data) {
        toast({ type: 'error', body: res.error?.message || 'Estimate print failed' });
        return;
      }
      setEstimatePreview(res.data.estimate);
      onOrderUpdated({
        ...order,
        estimate_print_count: res.data.estimate.estimate_print_count,
      });
      toast({
        type: 'info',
        body: `Printed Estimate #${res.data.estimate.estimate_print_count} (not a Tax Invoice).`,
      });
    } finally {
      setBusy(false);
    }
  }

  async function applyCheckCharge(payload: CheckChargeAction, approvalToken?: string) {
    if (!electron || !order.id) return;
    const needsWaive =
      (payload.action === 'toggle_outlet_charge' && !payload.applied) ||
      (payload.action === 'set_packing_waived' && payload.waived) ||
      payload.action === 'remove_manual_charge';
    if (needsWaive && !approvalToken && !hasPermission(session, 'pos.waive_charge')) {
      setPinAction({
        title: 'Authorize waiving check charge',
        requiredPermission: 'pos.waive_charge',
        run: async (tok) => {
          await applyCheckCharge(payload, tok);
        },
      });
      return;
    }
    setBusy(true);
    try {
      const res = await electron.bridge<{
        order: OrderDetail;
        estimate: import('../../lib/pos-types.ts').EstimatePreview;
      }>(`/local/orders/${order.id}/charges`, {
        method: 'POST',
        body: approvalToken ? { ...payload, approval_token: approvalToken } : payload,
      });
      if (!res.ok || !res.data) {
        toast({ type: 'error', body: res.error?.message || 'Could not update charges' });
        return;
      }
      onOrderUpdated(res.data.order);
      setEstimatePreview(res.data.estimate);
      toast({ type: 'info', body: 'Check charges updated.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleGenerateBill() {
    if (!electron) return;
    setBusy(true);
    try {
      const res = await electron.bridge<{ invoice_id: string; invoice_number: string; order: OrderDetail }>(
        `/local/orders/${order.id}/bill`,
        { method: 'POST', body: {} },
      );
      if (!res.ok || !res.data) {
        toast({ type: 'error', body: res.error?.message || 'Bill generation failed' });
        return;
      }
      onOrderUpdated(res.data.order);
      toast({ type: 'info', body: `Generated ${res.data.invoice_number}` });
      const created = res.data.order.invoices.find((x) => x.id === res.data!.invoice_id);
      if (created) setSettleInvoice(created);
    } finally {
      setBusy(false);
    }
  }

  async function handleSplitItems(lines: Array<{ order_item_id: string; quantity_thousandths: number }>) {
    if (!electron) return;
    setBusy(true);
    try {
      const res = await electron.bridge<{ source: OrderDetail; sibling: OrderDetail }>(
        `/local/orders/${order.id}/split`,
        { method: 'POST', body: { items: lines } },
      );
      if (!res.ok || !res.data) {
        toast({ type: 'error', body: res.error?.message || 'Could not split order' });
        return;
      }
      setSplitOpen(false);
      onOrderUpdated(res.data.source);
      toast({
        type: 'info',
        body: `Created split order ${res.data.sibling.order_number}${order.table_code ? ` on Table ${order.table_code}` : ''}.`,
      });
    } finally {
      setBusy(false);
    }
  }

  const toolbarTitle = order.table_code
    ? `Table ${order.table_code} · ${order.order_number}`
    : `${getChannelLabel(order.order_channel_code)} · ${order.order_number}`;

  const searchInputs = (
    <HStack gap={2} vAlign="center" width="100%">
      <StackItem size="fill" style={{ flex: 3 }}>
        <TextInput
          ref={searchInputRef}
          label="Search Menu"
          isLabelHidden
          type="search"
          placeholder="Search dish or code... (F2 / /)"
          value={search}
          onChange={setSearch}
          size="sm"
          startIcon={Search}
          width="100%"
          hasClear
          autoComplete="off"
        />
      </StackItem>
      <StackItem size="fill" style={{ flex: 2 }}>
        <TextInput
          label="Short Code"
          isLabelHidden
          placeholder="2*101 + Enter"
          value={shortCode}
          onChange={(val) => {
            setShortCode(val);
            if (shortCodeError) setShortCodeError(null);
          }}
          onEnter={() => void handleShortCodeEnter()}
          status={shortCodeError ? { type: 'error', message: shortCodeError } : undefined}
          statusVariant="tooltip"
          size="sm"
          startIcon={Hash}
          width="100%"
          hasClear
          autoComplete="off"
        />
      </StackItem>
    </HStack>
  );

  const menuGridContent = (
    <LayoutContent isScrollable padding={3}>
      {filteredItems.length === 0 ? (
        <Center axis="both" width="100%" minHeight="260px">
          <EmptyState
            title="No matching items"
            description="Try clearing your search or selecting another category."
            isCompact
            actions={
              <Button
                label="Show All Dishes"
                variant="secondary"
                size="sm"
                onClick={() => {
                  setSearch('');
                  setShortCode('');
                  setSelectedCat('all');
                }}
              />
            }
          />
        </Center>
      ) : (
        <Grid columns={{ minWidth: isCompactViewport ? 156 : 168, repeat: 'fill' }} align="stretch" gap={2} width="100%">
          {filteredItems.map((item) => (
            <PosMenuItemCard
              key={item.id}
              item={item}
              priceLabel={getItemPriceLabel(menu, item, activeSectionId, order.order_channel_code)}
              hasCustomizations={
                item.has_variations ||
                item.is_open_price ||
                menu.menu_item_addon_groups.some((l) => l.menu_item_id === item.id)
              }
              stagedQty={stagedQtyByMenuId[item.id] ?? 0}
              isFavorite={favoriteIds.has(item.id) || item.is_favorite}
              disabled={isLockedForPunch}
              onSelectCard={handleSelectCard}
              onDecrement={(id) => void handleDecrementMenuItem(id)}
              onToggleFavorite={toggleFavorite}
              onToggleStock={(m) => void handleToggleStock(m)}
              onShowDetails={setDetailsItem}
            />
          ))}
        </Grid>
      )}
    </LayoutContent>
  );

  const billingPanelProps = {
    order,
    customers,
    discounts,
    isBusy: busy,
    canMoveTable: Boolean(order.table_id && vacantTables.length > 0),
    onSaveGuest: async (payload: {
      customer_id: string | null;
      guest_name: string;
      guest_phone: string;
      delivery_address: string;
      notes: string;
    }) => {
      if (!electron) return;
      if (!order.id) {
        if (order.table_id) {
          await electron.bridge(`/local/tables/${order.table_id}/seat`, {
            method: 'POST',
            body: {
              customer_id: payload.customer_id,
              guest_name: payload.guest_name,
              guest_phone: payload.guest_phone,
              party_size: 2,
              waiter_name: actorName,
              notes: payload.notes,
            },
          });
        }
        onOrderUpdated({
          ...order,
          customer_id: payload.customer_id,
          guest_name: payload.guest_name,
          guest_phone: payload.guest_phone,
          delivery_address: payload.delivery_address,
          notes: payload.notes,
        });
        toast({ type: 'info', body: 'Guest details saved.' });
        return;
      }
      const res = await electron.bridge<OrderDetail>(`/local/orders/${order.id}/guest`, {
        method: 'PATCH',
        body: payload,
      });
      if (res.ok && res.data) {
        onOrderUpdated(res.data);
        toast({ type: 'info', body: 'Order details saved.' });
      }
    },
    onApplyDiscount: (discountMinor: number, opts?: { forceApproval?: boolean; approvalTitle?: string }) => {
      if (discountMinor === 0) {
        if (!hasPermission(session, 'pos.discount') && !hasPermission(session, 'pos.settle')) {
          setPinAction({
            title: 'Authorize Clearing Discount',
            requiredPermission: 'pos.discount',
            requestedBps: 0,
            run: (token) => applyDiscount(0, token),
          });
          return;
        }
        void applyDiscount(0);
        return;
      }
      const discountBps = subtotalMinor > 0 ? Math.round((discountMinor * 10000) / subtotalMinor) : 0;
      if (opts?.forceApproval || !canApplyDiscountBps(session, discountBps)) {
        setPinAction({
          title: opts?.approvalTitle || `Authorize ${(discountBps / 100).toFixed(1)}% Discount`,
          requiredPermission: 'pos.discount',
          requestedBps: discountBps,
          run: (token) => applyDiscount(discountMinor, token),
        });
        return;
      }
      void applyDiscount(discountMinor);
    },
    onHoldToggle: async () => {
      if (!electron || !order.id) {
        toast({ body: 'Add at least one item before putting an order on hold.' });
        return;
      }
      const nextHold = order.status !== 'HOLD';
      const res = await electron.bridge<OrderDetail>(`/local/orders/${order.id}/hold`, {
        method: 'POST',
        body: { hold: nextHold },
      });
      if (res.ok && res.data) {
        onOrderUpdated(res.data);
        toast({ type: 'info', body: nextHold ? 'Order parked (Hold).' : 'Order resumed.' });
      }
    },
    onOpenMoveTable: () => {
      setTargetTableId(vacantTables[0]?.id ?? '');
      setMoveOpen(true);
    },
    onReopenOrder: () => {
      setReopenReason('');
      setReopenOpen(true);
    },
    onUpdateStagedQty: async (item: OrderDetail['items'][number], nextQtyTh: number) => {
      if (!electron) return;
      const res = await electron.bridge<OrderDetail>(`/local/orders/${order.id}/items/${item.id}`, {
        method: 'PATCH',
        body: { quantity_thousandths: nextQtyTh },
      });
      if (res.ok && res.data) onOrderUpdated(res.data);
    },
    onFireKot: async () => {
      if (!electron) return;
      setBusy(true);
      try {
        const res = await electron.bridge<OrderDetail>(`/local/orders/${order.id}/fire-kot`, {
          method: 'POST',
          body: { actor_name: actorName },
        });
        if (!res.ok || !res.data) {
          toast({ type: 'error', body: res.error?.message || 'Could not fire KOT' });
          return;
        }
        onOrderUpdated(res.data);
        toast({ type: 'info', body: `KOT fired (${res.data.kitchen_order_tickets[0]?.kot_number || 'OK'})` });
      } finally {
        setBusy(false);
      }
    },
    onToggleComp: async (it: OrderDetail['items'][number]) => {
      if (!electron) return;
      const runComp = async (approvalToken?: string) => {
        const res = await electron.bridge<OrderDetail>(`/local/orders/${order.id}/items/${it.id}/comp`, {
          method: 'POST',
          body: { is_complimentary: !it.is_complimentary, reason: 'Guest courtesy', approval_token: approvalToken },
        });
        if (res.ok && res.data) onOrderUpdated(res.data);
        else toast({ type: 'error', body: res.error?.message || 'Could not update complimentary status' });
      };
      if (!hasPermission(session, 'pos.comp')) {
        setPinAction({
          title: `Authorize Complimentary (${it.item_name})`,
          requiredPermission: 'pos.comp',
          run: runComp,
        });
        return;
      }
      await runComp();
    },
    onVoidItem: (it: OrderDetail['items'][number]) => {
      setCancelTarget({
        orderId: order.id,
        orderItemId: it.id,
        itemName: it.item_name,
        maxQty: Math.max(1, Math.round(it.quantity_thousandths / 1000)),
        kotStatus: it.kitchen_status,
      });
    },
    onOpenSplit: () => setSplitOpen(true),
    onOpenCharges: () => void handleOpenCharges(),
    onPrintEstimate: () => void handlePrintEstimate(),
    onOpenMergeTransfer: () => setMergeOpen(true),
    onGenerateBill: () => void handleGenerateBill(),
    onPrintInvoice: (inv: InvoiceRecord) => {
      const canPrint = !inv.original_printed_at
        ? hasPermission(session, 'pos.settle') || hasPermission(session, 'pos.reprint')
        : hasPermission(session, 'pos.reprint');
      if (!canPrint) {
        setPinAction({
          title: `Authorize Reprint (${inv.invoice_number})`,
          requiredPermission: 'pos.reprint',
          run: (token) => runReprint(inv, token),
        });
      } else {
        void runReprint(inv);
      }
    },
    onSettleInvoice: (inv: InvoiceRecord) => setSettleInvoice(inv),
    onCancelInvoice: (inv: InvoiceRecord) => {
      setCancelInvReason('');
      setCancelInvTarget(inv);
    },
  };

  return (
    <>
      <Layout
        height="fill"
        header={
          <WorkspaceHeader
            title={toolbarTitle}
            endContent={
              <HStack gap={2} vAlign="center">
                <Badge
                  label={order.status}
                  variant={order.status === 'CLOSED' ? 'success' : order.status === 'BILLED' ? 'error' : order.status === 'HOLD' ? 'warning' : 'info'}
                />
                <Button
                  label="Back to Checks"
                  size="sm"
                  variant="secondary"
                  icon={<Icon icon={ArrowLeft} size="sm" />}
                  onClick={onBack}
                />
              </HStack>
            }
          />
        }
        content={
          <LayoutContent padding={0} isScrollable={false}>
            {isCompactViewport ? (
              <>
                <Layout
                  height="fill"
                  defaultHasDividers
                  header={
                    <LayoutHeader padding={3} hasDivider>
                      <VStack gap={2} width="100%">
                        {searchInputs}
                        <TabList
                          aria-label="Menu categories"
                          value={selectedCat}
                          onChange={setSelectedCat}
                          size="sm"
                          overflow="scroll"
                          hasDivider={false}
                        >
                          {catalogCategories.map((cat) => (
                            <Tab key={cat.id} value={cat.id} label={cat.name} />
                          ))}
                        </TabList>
                      </VStack>
                    </LayoutHeader>
                  }
                  content={menuGridContent}
                  footer={
                    <LayoutFooter padding={3} hasDivider>
                      <HStack justify="between" vAlign="center" width="100%" gap={3}>
                        <VStack gap={0}>
                          <Text type="supporting" color="secondary" size="xsm" hasTabularNumbers>
                            {totalOrderQty === 0 ? 'No items in order' : `${totalOrderQty} ${totalOrderQty === 1 ? 'item' : 'items'}`}
                          </Text>
                          <Text type="body" weight="bold" size="base" hasTabularNumbers>
                            {formatINR(grandTotalMinor)}
                          </Text>
                        </VStack>
                        <Button
                          label={totalOrderQty > 0 ? `View Bill (${totalOrderQty})` : 'View Bill'}
                          variant="primary"
                          size="md"
                          icon={<Icon icon={ShoppingBag} size="sm" />}
                          onClick={() => setIsCartDrawerOpen(true)}
                        />
                      </HStack>
                    </LayoutFooter>
                  }
                />
                <Drawer
                  isOpen={isCartDrawerOpen}
                  onOpenChange={setIsCartDrawerOpen}
                  side="end"
                  width={440}
                  padding={0}
                  label="Order Cart"
                >
                  <OrderBillingPanel {...billingPanelProps} onClose={() => setIsCartDrawerOpen(false)} />
                </Drawer>
              </>
            ) : (
              <Layout
                ref={desktopContainerRef}
                height="fill"
                defaultHasDividers
                start={
                  <>
                    <LayoutPanel
                      resizable={{ ...categoriesResizable.props }}
                      hasDivider={false}
                      isScrollable
                      padding={3}
                      role="navigation"
                      label="Menu categories"
                    >
                      <List
                        density="compact"
                        edge="padded"
                        header={
                          <Text type="label" size="sm" color="secondary" weight="semibold">
                            CATEGORIES
                          </Text>
                        }
                      >
                        {catalogCategories.map((cat) => {
                          const isSelected = selectedCat === cat.id;
                          return (
                            <ListItem
                              key={cat.id}
                              itemKey={cat.id}
                              isSelected={isSelected}
                              style={isSelected ? { backgroundColor: 'var(--color-neutral)' } : undefined}
                              onClick={() => setSelectedCat(cat.id)}
                              label={
                                <Text type="body" size="sm" weight={isSelected ? 'semibold' : 'medium'} maxLines={1}>
                                  {cat.name}
                                </Text>
                              }
                            />
                          );
                        })}
                      </List>
                    </LayoutPanel>
                    <ResizeHandle resizable={categoriesResizable} hasDivider>
                      {null}
                    </ResizeHandle>
                  </>
                }
                content={
                  <LayoutContent padding={0} isScrollable={false}>
                    <Layout
                      height="fill"
                      header={
                        <LayoutHeader padding={3} hasDivider>
                          {searchInputs}
                        </LayoutHeader>
                      }
                      content={menuGridContent}
                    />
                  </LayoutContent>
                }
                end={
                  <>
                    <ResizeHandle resizable={billingResizable} isReversed hasDivider>
                      {null}
                    </ResizeHandle>
                    <OrderBillingPanel {...billingPanelProps} resizable={{ ...billingResizable.props }} />
                  </>
                }
              />
            )}
          </LayoutContent>
        }
      />

      <ItemCustomizeDialog
        item={customItem}
        menu={menu}
        sectionId={activeSectionId}
        channelCode={order.order_channel_code}
        cookingPresets={cookingPresets}
        initialQty={customState?.initialQty}
        initialVariationId={customState?.initialVariationId}
        onClose={() => setCustomState(null)}
        onConfirm={({ variationId, openPriceMinor, qtyThousandths, modifiers, note }) => {
          if (customItem) {
            void addItemToOrder(customItem.id, qtyThousandths, modifiers, note, variationId, openPriceMinor);
          }
          setCustomState(null);
        }}
      />

      <ItemDetailsDialog
        item={detailsItem}
        menu={menu}
        isOpen={Boolean(detailsItem)}
        isFavorite={detailsItem ? favoriteIds.has(detailsItem.id) || detailsItem.is_favorite : false}
        onClose={() => setDetailsItem(null)}
        onToggleFavorite={toggleFavorite}
        onToggleStock={(item, nextAvail, autoTurnOnAt) => void handleToggleStock(item, nextAvail, autoTurnOnAt)}
        onAddToOrder={handleSelectCard}
      />

      <CancelKotItemDialog
        target={cancelTarget}
        needsApprovalForQty={(qty) => {
          const itemUnit =
            cancelTarget
              ? order.items.find((x) => x.id === cancelTarget.orderItemId)?.unit_price_minor ?? 0
              : 0;
          return !canVoidAmountMinor(session, itemUnit * qty);
        }}
        isLoading={busy}
        onClose={() => setCancelTarget(null)}
        onConfirm={async ({ cancelQty, reason, managerUsername, managerPassword }) => {
          if (!electron || !cancelTarget || busy) return;
          setBusy(true);
          try {
            const itemUnit = order.items.find((x) => x.id === cancelTarget.orderItemId)?.unit_price_minor ?? 0;
            const requestedMinor = itemUnit * cancelQty;
            let approvalToken: string | undefined;
            if (!canVoidAmountMinor(session, requestedMinor)) {
              const verify = await electron.bridge<{ approval_token: string }>(
                '/local/staff/verify-approval',
                {
                  method: 'POST',
                  body: {
                    username: managerUsername,
                    password: managerPassword,
                    required_permission: 'pos.void_item',
                    requested_amount_minor: requestedMinor,
                  },
                },
              );
              if (!verify.ok || !verify.data?.approval_token) {
                toast({ type: 'error', body: verify.error?.message || 'Manager approval denied' });
                return;
              }
              approvalToken = verify.data.approval_token;
            }
            const res = await electron.bridge<OrderDetail>(
              `/local/orders/${cancelTarget.orderId}/items/${cancelTarget.orderItemId}/void`,
              {
                method: 'POST',
                body: { cancel_qty_th: cancelQty * 1000, reason, approval_token: approvalToken },
              },
            );
            if (!res.ok || !res.data) {
              toast({ type: 'error', body: res.error?.message || 'Void failed' });
              return;
            }
            onOrderUpdated(res.data);
            setCancelTarget(null);
            toast({ type: 'info', body: 'Item voided & Void KOT logged.' });
          } finally {
            setBusy(false);
          }
        }}
      />

      <SplitBillDialog
        isOpen={splitOpen}
        items={order.items}
        menuItems={menu.items}
        onClose={() => setSplitOpen(false)}
        onConfirm={(lines) => void handleSplitItems(lines)}
      />

      <MergeTransferDialog
        isOpen={mergeOpen}
        order={order}
        allOrders={allOrders}
        floorplan={floorplan}
        isBusy={busy}
        onClose={() => setMergeOpen(false)}
        onMergeOrder={async (targetOrderId) => {
          if (!electron) return;
          setBusy(true);
          try {
            const res = await electron.bridge<OrderDetail>(`/local/orders/${order.id}/merge`, {
              method: 'POST',
              body: { target_order_id: targetOrderId, actor_name: actorName },
            });
            if (!res.ok || !res.data) {
              toast({ type: 'error', body: res.error?.message || 'Merge failed' });
              return;
            }
            setMergeOpen(false);
            onOrderUpdated(res.data);
            toast({ type: 'info', body: `Merged into ${res.data.order_number}.` });
          } finally {
            setBusy(false);
          }
        }}
        onTransferItems={async (payload) => {
          if (!electron) return;
          setBusy(true);
          try {
            const res = await electron.bridge<{ source: OrderDetail; target: OrderDetail }>(
              `/local/orders/${order.id}/transfer-items`,
              { method: 'POST', body: { ...payload, actor_name: actorName } },
            );
            if (!res.ok || !res.data) {
              toast({ type: 'error', body: res.error?.message || 'Transfer failed' });
              return;
            }
            setMergeOpen(false);
            onOrderUpdated(res.data.source);
            toast({ type: 'info', body: `Transferred items to ${res.data.target.table_code ? `Table ${res.data.target.table_code}` : res.data.target.order_number}.` });
          } finally {
            setBusy(false);
          }
        }}
      />

      <SettlePaymentDialog
        invoice={settleInvoice}
        customers={customers}
        paymentMethods={paymentMethods}
        defaultCustomerId={order.customer_id}
        isSettling={busy}
        onClose={() => setSettleInvoice(null)}
        onConfirm={async (payload) => {
          if (!electron || !settleInvoice) return;
          setBusy(true);
          try {
            const res = await electron.bridge<OrderDetail>(`/local/invoices/${settleInvoice.id}/settle`, {
              method: 'POST',
              body: { ...payload, actor_name: actorName },
            });
            if (!res.ok || !res.data) {
              toast({ type: 'error', body: res.error?.message || 'Settlement failed' });
              return;
            }
            onOrderUpdated(res.data);
            setSettleInvoice(null);
            toast({ type: 'info', body: 'Payment recorded & queued for Cloud sync.' });
          } finally {
            setBusy(false);
          }
        }}
      />

      <ReceiptPreviewDialog
        invoice={previewInvoice}
        outletName={outletName}
        gstin={gstin}
        onClose={() => setPreviewInvoice(null)}
      />

      <CheckChargesDialog
        isOpen={chargesOpen}
        estimate={estimatePreview}
        canWaive={hasPermission(session, 'pos.waive_charge')}
        isBusy={busy}
        onClose={() => setChargesOpen(false)}
        onApply={(payload) => void applyCheckCharge(payload)}
      />

      <FormDialog
        isOpen={moveOpen}
        onClose={() => setMoveOpen(false)}
        title="Move Order to Another Table"
        width={400}
        submitLabel="Move Table"
        isSubmitting={busy}
        onSubmit={async () => {
          if (!electron || !targetTableId) return;
          setBusy(true);
          try {
            if (!order.id && order.table_id) {
              const target = floorplan.tables.find((t) => t.id === targetTableId);
              const moveRes = await electron.bridge<{ ok: boolean }>(
                `/local/tables/${order.table_id}/move-session`,
                {
                  method: 'POST',
                  body: { target_table_id: targetTableId },
                },
              );
              if (!moveRes.ok) {
                toast({ type: 'error', body: moveRes.error?.message || 'Move failed' });
                return;
              }
              onOrderUpdated({
                ...order,
                table_id: targetTableId,
                table_code: target?.table_code ?? order.table_code,
              });
              setMoveOpen(false);
              toast({ type: 'info', body: `Moved to Table ${target?.table_code ?? ''}.` });
              return;
            }
            const res = await electron.bridge<OrderDetail>(`/local/orders/${order.id}/move-table`, {
              method: 'POST',
              body: { target_table_id: targetTableId, actor_name: actorName },
            });
            if (!res.ok || !res.data) {
              toast({ type: 'error', body: res.error?.message || 'Move failed' });
              return;
            }
            onOrderUpdated(res.data);
            setMoveOpen(false);
            toast({ type: 'info', body: `Moved to Table ${res.data.table_code} (area pricing updated).` });
          } finally {
            setBusy(false);
          }
        }}
      >
        <Banner
          status="info"
          title="Area Pricing Updates Automatically"
          description="Unbilled items recalculate prices for the destination dining area (e.g. Non-AC → AC)."
        />
        <Selector
          label="Target Vacant Table"
          options={vacantTables.map((t) => ({
            value: t.id,
            label: t.seat_capacity ? `Table ${t.table_code} (${t.seat_capacity} seats)` : `Table ${t.table_code}`,
          }))}
          value={targetTableId}
          onChange={(v) => v && setTargetTableId(v)}
        />
      </FormDialog>

      <FormDialog
        isOpen={Boolean(cancelInvTarget)}
        onClose={() => {
          setCancelInvTarget(null);
          setCancelInvReason('');
        }}
        title={`Cancel ${cancelInvTarget?.invoice_number ?? 'Invoice'}?`}
        subtitle="Only unpaid bills can be cancelled; the order reopens for edits."
        width={420}
        submitLabel="Cancel Invoice"
        submitVariant="destructive"
        isSubmitting={busy}
        isSubmitDisabled={cancelInvReason.trim().length < 2}
        onSubmit={() => {
          if (!cancelInvTarget) return;
          if (!hasPermission(session, 'pos.cancel_bill')) {
            const target = cancelInvTarget;
            const reason = cancelInvReason;
            setCancelInvTarget(null);
            setPinAction({
              title: `Authorize Cancel (${target.invoice_number})`,
              requiredPermission: 'pos.cancel_bill',
              run: (token) => runCancelInvoice(target, reason, token),
            });
            return;
          }
          void runCancelInvoice(cancelInvTarget, cancelInvReason);
        }}
      >
        <Banner
          status="warning"
          title="GST invoice number preserved"
          description="Per GST Rule 46(b), the cancelled number stays in sequence and cannot be reused."
        />
        <TextInput
          label="Cancellation Reason"
          placeholder="e.g. Wrong table, guest modified order"
          value={cancelInvReason}
          onChange={setCancelInvReason}
          isRequired
        />
      </FormDialog>

      <FormDialog
        isOpen={reopenOpen}
        onClose={() => {
          setReopenOpen(false);
          setReopenReason('');
        }}
        title="Reopen Check?"
        subtitle="Cancels the unpaid tax invoice (preserving its sequential GST number) and unlocks this check for edits."
        width={420}
        submitLabel="Reopen Check"
        submitVariant="destructive"
        isSubmitting={busy}
        isSubmitDisabled={reopenReason.trim().length < 2}
        onSubmit={() => {
          if (!electron) return;
          const reason = reopenReason.trim();
          const runReopen = async (approvalToken?: string) => {
            setBusy(true);
            try {
              const res = await electron.bridge<OrderDetail>(`/local/orders/${order.id}/reopen`, {
                method: 'POST',
                body: { reason, approval_token: approvalToken },
              });
              if (res.ok && res.data) {
                onOrderUpdated(res.data);
                setReopenOpen(false);
                setReopenReason('');
                toast({ type: 'info', body: 'Check reopened for edits.' });
              } else {
                toast({ type: 'error', body: res.error?.message || 'Could not reopen order' });
              }
            } finally {
              setBusy(false);
            }
          };
          if (!hasPermission(session, 'pos.reopen')) {
            setReopenOpen(false);
            setPinAction({
              title: 'Authorize Reopen Check',
              requiredPermission: 'pos.reopen',
              run: runReopen,
            });
            return;
          }
          void runReopen();
        }}
      >
        {(() => {
          const activeInv = order.invoices.find(
            (i) => i.status !== 'CANCELLED' && i.invoice_type !== 'CREDIT_NOTE',
          );
          if (activeInv?.original_printed_at) {
            return (
              <Banner
                status="warning"
                title="Printed bill alert"
                description={`${activeInv.invoice_number} was already printed. Reopening cancels it (number preserved per GST Rule 46(b)) and logs an alert in Variance & Risk Audit.`}
              />
            );
          }
          return null;
        })()}
        <TextInput
          label="Reason for Reopening"
          placeholder="e.g. Guest added more items"
          value={reopenReason}
          onChange={setReopenReason}
          isRequired
        />
      </FormDialog>

      <ManagerApprovalDialog
        isOpen={Boolean(pinAction)}
        title={pinAction?.title}
        requiredPermission={pinAction?.requiredPermission ?? 'pos.discount'}
        requestedAmountMinor={pinAction?.requestedAmountMinor}
        requestedBps={pinAction?.requestedBps}
        onClose={() => setPinAction(null)}
        onApproved={(res) => {
          const fn = pinAction?.run;
          setPinAction(null);
          if (fn) void fn(res.approvalToken);
        }}
      />
    </>
  );
}
