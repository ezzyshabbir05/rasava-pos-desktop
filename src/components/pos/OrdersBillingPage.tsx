import { useCallback, useEffect, useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Divider } from '@astryxdesign/core/Divider';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Section } from '@astryxdesign/core/Section';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { paginateData, pixel, proportional, Table, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import {
  Ban,
  ClipboardList,
  CreditCard,
  ExternalLink,
  Printer,
  Search,
  ShoppingBag,
  Truck,
} from '../icons.tsx';
import { formatUnixDateTimeIST } from '../../lib/format.ts';
import {
  formatINR,
  formatQty,
  type CustomerDto,
  type InvoiceRecord,
  type OrderDetail,
  type OrderSummary,
} from '../../lib/pos-types.ts';
import {
  hasPermission,
  type PermissionCode,
  type StaffSession,
} from '../../lib/permissions.ts';
import {
  getChannelLabel,
  getInvoiceStatusDisplay,
  getOrderStatusDisplay,
} from '../../lib/presenters.ts';
import { FormDialog } from '../ui/FormDialog.tsx';
import { SidePane } from '../ui/SidePane.tsx';
import { TablePagination } from '../ui/TablePagination.tsx';
import { ManagerApprovalDialog } from './ManagerApprovalDialog.tsx';
import { ReceiptPreviewDialog } from './ReceiptPreviewDialog.tsx';
import { RefundCreditNoteDialog } from './RefundCreditNoteDialog.tsx';
import { SettlePaymentDialog } from './SettlePaymentDialog.tsx';

type OrderTabFilter = 'all' | 'open' | 'billed' | 'closed' | 'hold';

export function OrdersBillingPage({
  orders,
  customers,
  paymentMethods,
  actorName,
  outletName,
  gstin,
  session,
  onOpenOrder,
  onNewChannelOrder,
  onRefresh,
}: {
  orders: OrderSummary[];
  customers: CustomerDto[];
  paymentMethods?: Array<{
    code: string;
    name: string;
    is_credit_account: boolean;
    requires_reference: boolean;
    requires_customer: boolean;
    is_active: boolean;
  }>;
  actorName: string;
  outletName: string;
  gstin?: string | null;
  session: StaffSession | null;
  onOpenOrder: (orderId: string) => void;
  onNewChannelOrder: (channel: 'TAKEAWAY' | 'DELIVERY') => void;
  onRefresh: () => void;
}) {
  const toast = useToast();
  const electron = window.rasavaElectron;

  const [tab, setTab] = useState<'orders' | 'invoices'>('orders');
  const [statusFilter, setStatusFilter] = useState<OrderTabFilter>('all');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  const [invoices, setInvoices] = useState<InvoiceRecord[]>([]);
  const [drawerOrder, setDrawerOrder] = useState<OrderDetail | null>(null);
  const [previewInv, setPreviewInv] = useState<InvoiceRecord | null>(null);
  const [settlingBusy, setSettlingBusy] = useState(false);
  const [settleInv, setSettleInv] = useState<InvoiceRecord | null>(null);
  const [refundInv, setRefundInv] = useState<InvoiceRecord | null>(null);
  const [refundBusy, setRefundBusy] = useState(false);
  const [cancelInv, setCancelInv] = useState<InvoiceRecord | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelBusy, setCancelBusy] = useState(false);
  const [pinAction, setPinAction] = useState<{
    title: string;
    requiredPermission: PermissionCode;
    run: (approvalToken: string) => Promise<void>;
  } | null>(null);

  const loadInvoices = useCallback(async () => {
    if (!electron) return;
    const res = await electron.bridge<{ invoices: InvoiceRecord[] }>('/local/invoices');
    if (res.ok && res.data) setInvoices(res.data.invoices);
  }, [electron]);

  useEffect(() => {
    void loadInvoices();
  }, [loadInvoices, orders]);

  useEffect(() => {
    if (!electron) return;
    return electron.onRealtimeEvent((ev) => {
      if (ev.type === 'POS_UPDATED' || ev.type === 'SYNCED') void loadInvoices();
    });
  }, [electron, loadInvoices]);

  const openOrderDrawer = useCallback(
    async (orderId: string) => {
      if (!electron) return;
      const res = await electron.bridge<OrderDetail>(`/local/orders/${orderId}`);
      if (res.ok && res.data) setDrawerOrder(res.data);
    },
    [electron],
  );

  async function runReprint(inv: InvoiceRecord, approvalToken?: string) {
    if (!electron) return;
    const r = await electron.bridge<{
      is_reprint: boolean;
      reprint_count: number;
      original_printed_at: number | null;
    }>(`/local/invoices/${inv.id}/reprint`, {
      method: 'POST',
      body: { approval_token: approvalToken },
    });
    if (!r.ok || !r.data) {
      toast({ type: 'error', body: r.error?.message || 'Reprint failed' });
      return;
    }
    setPreviewInv({
      ...inv,
      reprint_count: r.data.reprint_count,
      original_printed_at: r.data.original_printed_at,
    });
    void loadInvoices();
    if (drawerOrder) void openOrderDrawer(drawerOrder.id);
  }

  async function runCancelInvoice(inv: InvoiceRecord, reason: string, approvalToken?: string) {
    if (!electron) return;
    setCancelBusy(true);
    try {
      const res = await electron.bridge(`/local/invoices/${inv.id}/cancel`, {
        method: 'POST',
        body: { reason: reason.trim() || 'Cancelled by cashier', approval_token: approvalToken },
      });
      if (!res.ok) {
        toast({ type: 'error', body: res.error?.message || 'Cancel failed' });
        return;
      }
      setCancelInv(null);
      setCancelReason('');
      await loadInvoices();
      if (drawerOrder) void openOrderDrawer(drawerOrder.id);
      onRefresh();
      toast({ type: 'info', body: `Cancelled ${inv.invoice_number} — order reopened for edits.` });
    } finally {
      setCancelBusy(false);
    }
  }

  const filteredOrders = useMemo(() => {
    const q = search.trim().toLowerCase();
    return orders.filter((o) => {
      if (statusFilter === 'open' && o.status !== 'OPEN') return false;
      if (statusFilter === 'billed' && o.status !== 'BILLED') return false;
      if (statusFilter === 'closed' && o.status !== 'CLOSED') return false;
      if (statusFilter === 'hold' && o.status !== 'HOLD') return false;
      if (!q) return true;
      return (
        o.order_number.toLowerCase().includes(q) ||
        (o.table_code?.toLowerCase().includes(q) ?? false) ||
        (o.guest_name?.toLowerCase().includes(q) ?? false) ||
        o.order_channel_code.toLowerCase().includes(q)
      );
    });
  }, [orders, search, statusFilter]);

  const filteredInvoices = useMemo(() => {
    const q = search.trim().toLowerCase();
    return invoices.filter((i) => {
      if (!q) return true;
      return (
        i.invoice_number.toLowerCase().includes(q) ||
        (i.table_code?.toLowerCase().includes(q) ?? false) ||
        (i.order_number?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [invoices, search]);

  const activeListLen = tab === 'orders' ? filteredOrders.length : filteredInvoices.length;
  const safePage = Math.min(page, Math.max(1, Math.ceil(activeListLen / pageSize)));
  const pagedOrders = useMemo(
    () => paginateData(filteredOrders as Array<OrderSummary & Record<string, unknown>>, safePage, pageSize),
    [filteredOrders, pageSize, safePage],
  );
  const pagedInvoices = useMemo(
    () => paginateData(filteredInvoices as Array<InvoiceRecord & Record<string, unknown>>, safePage, pageSize),
    [filteredInvoices, pageSize, safePage],
  );

  const orderColumns: TableColumn<OrderSummary & Record<string, unknown>>[] = [
    {
      key: 'order_number',
      header: 'Order',
      width: pixel(165),
      renderCell: (o) => (
        <VStack gap={0.5}>
          <HStack gap={1} vAlign="center">
            <Text weight="semibold" size="sm">{o.order_number}</Text>
            {o.parent_order_id && <Badge label="Split" variant="neutral" />}
          </HStack>
          <Text type="supporting" size="xsm" color="secondary">
            {o.table_code ? `Table ${o.table_code}` : getChannelLabel(o.order_channel_code)}
            {o.guest_name ? ` · ${o.guest_name}` : ''}
          </Text>
        </VStack>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      width: pixel(120),
      renderCell: (o) => {
        const d = getOrderStatusDisplay(o.status);
        return <Badge label={d.label} variant={d.variant} />;
      },
    },
    {
      key: 'subtotal_minor',
      header: 'Subtotal',
      width: pixel(130),
      renderCell: (o) => (
        <Text weight="semibold" size="sm" hasTabularNumbers>
          {formatINR(o.subtotal_minor)}
        </Text>
      ),
    },
    {
      key: 'updated_at',
      header: 'Updated',
      width: proportional(1, { minWidth: 150 }),
      renderCell: (o) => <Text size="sm" color="secondary">{formatUnixDateTimeIST(o.updated_at)}</Text>,
    },
    {
      key: 'id',
      header: 'Actions',
      width: pixel(180),
      renderCell: (o) => (
        <HStack gap={1}>
          <Button label="Details" size="sm" variant="ghost" onClick={() => void openOrderDrawer(o.id)} />
          <Button label="Open POS" size="sm" variant="secondary" onClick={() => onOpenOrder(o.id)} />
        </HStack>
      ),
    },
  ];

  const invColumns: TableColumn<InvoiceRecord & Record<string, unknown>>[] = [
    {
      key: 'invoice_number',
      header: 'Invoice',
      width: pixel(185),
      renderCell: (i) => (
        <VStack gap={0.5}>
          <Text weight="semibold" size="sm">{i.invoice_number}</Text>
          <Text type="supporting" size="xsm" color="secondary">
            {i.table_code ? `Table ${i.table_code}` : getChannelLabel(i.order_channel_code ?? 'TAKEAWAY')}
          </Text>
        </VStack>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      width: pixel(145),
      renderCell: (i) => {
        const d = getInvoiceStatusDisplay(i.status);
        return (
          <HStack gap={1} vAlign="center">
            <Badge label={d.label} variant={d.variant} />
            {i.reprint_count > 0 && <Badge label={`R#${i.reprint_count}`} variant="warning" />}
          </HStack>
        );
      },
    },
    {
      key: 'grand_total_minor',
      header: 'Total',
      width: pixel(130),
      renderCell: (i) => (
        <Text weight="semibold" size="sm" hasTabularNumbers>
          {formatINR(i.grand_total_minor)}
        </Text>
      ),
    },
    {
      key: 'created_at',
      header: 'Date',
      width: proportional(1, { minWidth: 150 }),
      renderCell: (i) => <Text size="sm" color="secondary">{formatUnixDateTimeIST(i.created_at)}</Text>,
    },
    {
      key: 'id',
      header: 'Actions',
      width: pixel(260),
      renderCell: (i) => (
        <HStack gap={1}>
          <Button
            label="Print"
            size="sm"
            variant="ghost"
            icon={<Icon icon={Printer} size="sm" />}
            onClick={() => {
              const canPrint = !i.original_printed_at
                ? hasPermission(session, 'pos.settle') || hasPermission(session, 'pos.reprint')
                : hasPermission(session, 'pos.reprint');
              if (!canPrint) {
                setPinAction({
                  title: `Authorize Reprint (${i.invoice_number})`,
                  requiredPermission: 'pos.reprint',
                  run: (token) => runReprint(i, token),
                });
              } else {
                void runReprint(i);
              }
            }}
          />
          {i.status !== 'PAID' && i.status !== 'CANCELLED' && i.invoice_type !== 'CREDIT_NOTE' && (
            <Button
              label="Settle"
              size="sm"
              variant="primary"
              icon={<Icon icon={CreditCard} size="sm" />}
              onClick={() => setSettleInv(i)}
            />
          )}
          {i.status === 'UNPAID' && i.paid_minor === 0 && i.invoice_type !== 'CREDIT_NOTE' && (
            <Button
              label="Cancel"
              size="sm"
              variant="ghost"
              icon={<Icon icon={Ban} size="sm" />}
              onClick={() => {
                setCancelReason('');
                setCancelInv(i);
              }}
            />
          )}
          {i.invoice_type !== 'CREDIT_NOTE' && i.status !== 'CANCELLED' && i.paid_minor > (i.refunded_minor ?? 0) && (
            <Button
              label="Refund"
              size="sm"
              variant="ghost"
              onClick={() => setRefundInv(i)}
            />
          )}
        </HStack>
      ),
    },
  ];

  return (
    <VStack gap={4}>
      <HStack justify="between" vAlign="center" wrap="wrap" gap={3}>
        <HStack gap={2} wrap="wrap" vAlign="center">
          <SegmentedControl
            label="View"
            value={tab}
            onChange={(v) => {
              setTab(v as 'orders' | 'invoices');
              setPage(1);
            }}
          >
            <SegmentedControlItem label={`Orders (${orders.length})`} value="orders" />
            <SegmentedControlItem label={`Invoices (${invoices.length})`} value="invoices" />
          </SegmentedControl>
          <TextInput
            label="Search orders"
            isLabelHidden
            type="search"
            placeholder="Order #, invoice #, table, guest..."
            value={search}
            onChange={(v) => {
              setSearch(v);
              setPage(1);
            }}
            startIcon={Search}
            size="sm"
            hasClear
            width={260}
          />
        </HStack>
        <HStack gap={2}>
          <Button
            label="New Takeaway"
            size="sm"
            variant="secondary"
            icon={<Icon icon={ShoppingBag} size="sm" />}
            onClick={() => onNewChannelOrder('TAKEAWAY')}
          />
          <Button
            label="New Delivery"
            size="sm"
            variant="primary"
            icon={<Icon icon={Truck} size="sm" />}
            onClick={() => onNewChannelOrder('DELIVERY')}
          />
        </HStack>
      </HStack>

      {tab === 'orders' && (
        <SegmentedControl
          label="Order status filter"
          size="sm"
          value={statusFilter}
          onChange={(v) => {
            setStatusFilter(v as OrderTabFilter);
            setPage(1);
          }}
        >
          <SegmentedControlItem label="All" value="all" />
          <SegmentedControlItem label="Open" value="open" />
          <SegmentedControlItem label="Hold" value="hold" />
          <SegmentedControlItem label="Billed" value="billed" />
          <SegmentedControlItem label="Settled" value="closed" />
        </SegmentedControl>
      )}

      {tab === 'orders' ? (
        filteredOrders.length === 0 ? (
          <EmptyState
            title="No Matching Orders"
            description="Tap a table on Dining Tables or start a Takeaway / Delivery order."
            icon={<Icon icon={ClipboardList} size="lg" />}
          />
        ) : (
          <Section variant="section" padding={0}>
            <Table data={pagedOrders} columns={orderColumns} idKey="id" hasHover />
            <TablePagination
              page={safePage}
              pageSize={pageSize}
              totalItems={filteredOrders.length}
              onPageChange={setPage}
              onPageSizeChange={(n) => {
                setPageSize(n);
                setPage(1);
              }}
            />
          </Section>
        )
      ) : filteredInvoices.length === 0 ? (
        <EmptyState
          title="No Invoices Yet"
          description="Generate a bill inside an active order to issue a tax invoice."
          icon={<Icon icon={ClipboardList} size="lg" />}
        />
      ) : (
        <Section variant="section" padding={0}>
          <Table data={pagedInvoices} columns={invColumns} idKey="id" hasHover />
          <TablePagination
            page={safePage}
            pageSize={pageSize}
            totalItems={filteredInvoices.length}
            onPageChange={setPage}
            onPageSizeChange={(n) => {
              setPageSize(n);
              setPage(1);
            }}
          />
        </Section>
      )}

      <SidePane
        isOpen={Boolean(drawerOrder)}
        onOpenChange={(open) => !open && setDrawerOrder(null)}
        title={drawerOrder ? drawerOrder.order_number : 'Order'}
        subtitle={
          drawerOrder
            ? `${drawerOrder.table_code ? `Table ${drawerOrder.table_code}` : getChannelLabel(drawerOrder.order_channel_code)}${drawerOrder.guest_name ? ` · ${drawerOrder.guest_name}` : ''}`
            : ''
        }
        headerEndContent={
          drawerOrder && (
            <Badge
              label={getOrderStatusDisplay(drawerOrder.status).label}
              variant={getOrderStatusDisplay(drawerOrder.status).variant}
            />
          )
        }
        footer={
          drawerOrder && (
            <HStack justify="end" gap={2} width="100%">
              <Button label="Close" variant="ghost" onClick={() => setDrawerOrder(null)} />
              <Button
                label="Open in POS"
                variant="primary"
                icon={<Icon icon={ExternalLink} size="sm" />}
                onClick={() => {
                  const id = drawerOrder.id;
                  setDrawerOrder(null);
                  onOpenOrder(id);
                }}
              />
            </HStack>
          )
        }
      >
        {drawerOrder && (
          <VStack gap={4} width="100%">
            <VStack gap={2} width="100%">
              <Heading level={5}>Items ({drawerOrder.items.filter((i) => i.kitchen_status !== 'VOID').length})</Heading>
              {drawerOrder.items
                .filter((i) => i.kitchen_status !== 'VOID')
                .map((it) => (
                  <HStack key={it.id} justify="between" vAlign="center" width="100%">
                    <VStack gap={0}>
                      <Text size="sm" weight="medium">
                        {formatQty(it.quantity_thousandths)} × {it.item_name}
                        {it.is_complimentary ? ' (COMP)' : ''}
                      </Text>
                      <Text type="supporting" size="xsm" color="secondary">
                        {it.kitchen_status}
                        {it.note ? ` · ${it.note}` : ''}
                      </Text>
                    </VStack>
                    <Text size="sm" weight="semibold" hasTabularNumbers>
                      {formatINR(it.is_complimentary ? 0 : Math.round((it.unit_price_minor * it.quantity_thousandths) / 1000))}
                    </Text>
                  </HStack>
                ))}
            </VStack>

            {drawerOrder.invoices.length > 0 && (
              <>
                <Divider />
                <VStack gap={2} width="100%">
                  <Heading level={5}>Invoices ({drawerOrder.invoices.length})</Heading>
                  {drawerOrder.invoices.map((inv) => {
                    const disp = getInvoiceStatusDisplay(inv.status);
                    return (
                      <Card key={inv.id} variant="muted" padding={3}>
                        <HStack justify="between" vAlign="center" wrap="wrap" gap={2}>
                          <VStack gap={0.5}>
                            <HStack gap={1.5} vAlign="center">
                              <Text size="sm" weight="semibold">{inv.invoice_number}</Text>
                              <Badge label={disp.label} variant={disp.variant} />
                            </HStack>
                            <Text type="supporting" size="xsm" color="secondary" hasTabularNumbers>
                              {formatINR(inv.grand_total_minor)} · Paid {formatINR(inv.paid_minor)}
                            </Text>
                          </VStack>
                          <HStack gap={1}>
                            <Button
                              label="Print"
                              size="sm"
                              variant="ghost"
                              icon={<Icon icon={Printer} size="sm" />}
                              onClick={() => {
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
                              }}
                            />
                            {inv.status !== 'PAID' && inv.status !== 'CANCELLED' && inv.invoice_type !== 'CREDIT_NOTE' && (
                              <Button
                                label="Settle"
                                size="sm"
                                variant="primary"
                                onClick={() => setSettleInv(inv)}
                              />
                            )}
                            {inv.status === 'UNPAID' && inv.paid_minor === 0 && inv.invoice_type !== 'CREDIT_NOTE' && (
                              <Button
                                label="Cancel"
                                size="sm"
                                variant="ghost"
                                onClick={() => {
                                  setCancelReason('');
                                  setCancelInv(inv);
                                }}
                              />
                            )}
                          </HStack>
                        </HStack>
                      </Card>
                    );
                  })}
                </VStack>
              </>
            )}
          </VStack>
        )}
      </SidePane>

      <ReceiptPreviewDialog invoice={previewInv} outletName={outletName} gstin={gstin} onClose={() => setPreviewInv(null)} />
      <SettlePaymentDialog
        invoice={settleInv}
        customers={customers}
        paymentMethods={paymentMethods}
        isSettling={settlingBusy}
        onClose={() => {
          if (!settlingBusy) setSettleInv(null);
        }}
        onConfirm={async (payload) => {
          if (!electron || !settleInv || settlingBusy) return;
          setSettlingBusy(true);
          try {
            const res = await electron.bridge(`/local/invoices/${settleInv.id}/settle`, {
              method: 'POST',
              body: { ...payload, actor_name: actorName },
            });
            if (!res.ok) {
              toast({ type: 'error', body: res.error?.message || 'Settlement failed' });
              return;
            }
            setSettleInv(null);
            await loadInvoices();
            if (drawerOrder) void openOrderDrawer(drawerOrder.id);
            onRefresh();
            toast({ type: 'info', body: 'Invoice settled.' });
          } finally {
            setSettlingBusy(false);
          }
        }}
      />

      <FormDialog
        isOpen={Boolean(cancelInv)}
        onClose={() => {
          setCancelInv(null);
          setCancelReason('');
        }}
        title={`Cancel ${cancelInv?.invoice_number ?? 'Invoice'}?`}
        subtitle="Only unpaid bills can be cancelled; the order reopens for edits."
        width={420}
        submitLabel="Cancel Invoice"
        submitVariant="destructive"
        isSubmitting={cancelBusy}
        isSubmitDisabled={cancelReason.trim().length < 2}
        onSubmit={() => {
          if (!cancelInv) return;
          if (!hasPermission(session, 'pos.cancel_bill')) {
            const target = cancelInv;
            const reason = cancelReason;
            setCancelInv(null);
            setPinAction({
              title: `Authorize Cancel (${target.invoice_number})`,
              requiredPermission: 'pos.cancel_bill',
              run: (token) => runCancelInvoice(target, reason, token),
            });
            return;
          }
          void runCancelInvoice(cancelInv, cancelReason);
        }}
      >
        <Banner
          status="warning"
          title="GST invoice number preserved"
          description="Per GST Rule 46(b), the cancelled number stays in sequence. Use Refund for paid bills."
        />
        <TextInput
          label="Cancellation Reason"
          placeholder="e.g. Wrong table, guest modified order"
          value={cancelReason}
          onChange={setCancelReason}
          isRequired
        />
      </FormDialog>

      <RefundCreditNoteDialog
        invoice={refundInv}
        paymentMethods={paymentMethods}
        isBusy={refundBusy}
        onClose={() => setRefundInv(null)}
        onConfirm={async (payload) => {
          if (!electron || !refundInv) return;
          const target = refundInv;
          const runRefund = async (approvalToken?: string) => {
            setRefundBusy(true);
            try {
              const res = await electron.bridge(`/local/invoices/${target.id}/refund`, {
                method: 'POST',
                body: { ...payload, approval_token: approvalToken },
              });
              if (!res.ok) {
                toast({ type: 'error', body: res.error?.message || 'Refund failed' });
                return;
              }
              setRefundInv(null);
              await loadInvoices();
              if (drawerOrder) void openOrderDrawer(drawerOrder.id);
              onRefresh();
              toast({ type: 'info', body: 'Credit note issued & queued for Cloud sync.' });
            } finally {
              setRefundBusy(false);
            }
          };
          if (!hasPermission(session, 'pos.refund')) {
            setRefundInv(null);
            setPinAction({
              title: `Authorize Refund (${target.invoice_number})`,
              requiredPermission: 'pos.refund',
              run: runRefund,
            });
            return;
          }
          await runRefund();
        }}
      />

      <ManagerApprovalDialog
        isOpen={Boolean(pinAction)}
        title={pinAction?.title}
        requiredPermission={pinAction?.requiredPermission ?? 'pos.reprint'}
        onClose={() => setPinAction(null)}
        onApproved={(res) => {
          const fn = pinAction?.run;
          setPinAction(null);
          if (fn) void fn(res.approvalToken);
        }}
      />
    </VStack>
  );
}
