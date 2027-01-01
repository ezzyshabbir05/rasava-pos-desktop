import { useEffect, useMemo, useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { ClickableCard } from '@astryxdesign/core/ClickableCard';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from '@astryxdesign/core/Layout';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import {
  formatINR,
  type CustomerDto,
  type EstimatePreview,
  type InvoiceRecord,
  type LocalMenuPayload,
  type OrderDetail,
  type OrderSummary,
  type TableSession,
} from '../../lib/pos-types.ts';
import { hasPermission, type StaffSession } from '../../lib/permissions.ts';
import { getOrderStatusDisplay } from '../../lib/presenters.ts';
import type { LocalDiningTable } from '../TableCard.tsx';
import type { LocalFloorplanPayload } from '../TablesPage.tsx';
import { FormDialog } from '../ui/FormDialog.tsx';
import { CheckChargesDialog, type CheckChargeAction } from './CheckChargesDialog.tsx';
import { MergeTransferDialog } from './MergeTransferDialog.tsx';
import { SettlePaymentDialog } from './SettlePaymentDialog.tsx';
import { SplitBillDialog } from './SplitBillDialog.tsx';

export type TableMenuActionKind =
  | 'open'
  | 'move'
  | 'merge_transfer'
  | 'split'
  | 'charges'
  | 'estimate'
  | 'settle'
  | 'reopen';

export interface TableActionRequest {
  kind: TableMenuActionKind;
  table: LocalDiningTable;
}

export function TableOrderActions({
  request,
  floorplan,
  menu,
  orders,
  tableSessions,
  customers,
  paymentMethods,
  actorName,
  session,
  onClearRequest,
  onOpenOrder,
  onChanged,
}: {
  request: TableActionRequest | null;
  floorplan: LocalFloorplanPayload;
  menu: LocalMenuPayload;
  orders: OrderSummary[];
  tableSessions: TableSession[];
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
  session: StaffSession | null;
  onClearRequest: () => void;
  onOpenOrder: (orderId: string) => void;
  onChanged: () => void;
}) {
  const toast = useToast();
  const electron = window.rasavaElectron;

  const [busy, setBusy] = useState(false);
  const [pickForKind, setPickForKind] = useState<{ kind: TableMenuActionKind; table: LocalDiningTable } | null>(null);

  const [moveOrder, setMoveOrder] = useState<OrderDetail | null>(null);
  const [moveSessionTable, setMoveSessionTable] = useState<LocalDiningTable | null>(null);
  const [targetTableId, setTargetTableId] = useState('');

  const [mergeOrder, setMergeOrder] = useState<OrderDetail | null>(null);
  const [splitOrder, setSplitOrder] = useState<OrderDetail | null>(null);

  const [chargesOrder, setChargesOrder] = useState<OrderDetail | null>(null);
  const [chargesEstimate, setChargesEstimate] = useState<EstimatePreview | null>(null);

  const [settleOrder, setSettleOrder] = useState<OrderDetail | null>(null);
  const [settleInvoice, setSettleInvoice] = useState<InvoiceRecord | null>(null);
  const [settleEstimate, setSettleEstimate] = useState<EstimatePreview | null>(null);

  const [reopenOrder, setReopenOrder] = useState<OrderDetail | null>(null);
  const [reopenReason, setReopenReason] = useState('');

  const vacantTables = useMemo(() => {
    const busyTableIds = new Set<string>();
    for (const o of orders) {
      if (o.table_id && ['OPEN', 'BILLED', 'HOLD'].includes(o.status)) busyTableIds.add(o.table_id);
    }
    for (const s of tableSessions) {
      busyTableIds.add(s.table_id);
    }
    return floorplan.tables.filter((t) => !busyTableIds.has(t.id));
  }, [floorplan.tables, orders, tableSessions]);

  async function executeForOrder(kind: TableMenuActionKind, orderId: string) {
    if (!electron) return;
    if (kind === 'open') {
      onOpenOrder(orderId);
      return;
    }
    setBusy(true);
    try {
      const res = await electron.bridge<OrderDetail>(`/local/orders/${orderId}`);
      if (!res.ok || !res.data) {
        toast({ type: 'error', body: res.error?.message || 'Could not load order' });
        return;
      }
      const ord = res.data;

      if (kind === 'move') {
        if (ord.status === 'BILLED' || ord.status === 'CLOSED' || ord.status === 'CANCELLED') {
          toast({ type: 'error', body: 'Only open orders can be moved to another table.' });
          return;
        }
        if (vacantTables.length === 0) {
          toast({ type: 'error', body: 'No available tables to move to.' });
          return;
        }
        setTargetTableId(vacantTables[0]?.id ?? '');
        setMoveOrder(ord);
        return;
      }

      if (kind === 'merge_transfer') {
        if (ord.status === 'BILLED' || ord.status === 'CLOSED' || ord.status === 'CANCELLED') {
          toast({ type: 'error', body: 'Only open orders can be merged or transferred.' });
          return;
        }
        setMergeOrder(ord);
        return;
      }

      if (kind === 'split') {
        const fired = ord.items.filter(
          (i) => i.kitchen_status !== 'VOID' && i.kitchen_status !== 'STAGED' && i.quantity_thousandths > 0,
        );
        const totalFiredTh = fired.reduce((sum, i) => sum + i.quantity_thousandths, 0);
        if (fired.length <= 1 && totalFiredTh <= 1000) {
          toast({ type: 'error', body: 'Send at least two items to the kitchen before splitting this order.' });
          return;
        }
        if (ord.status === 'BILLED' || ord.invoices.some((inv) => inv.status !== 'CANCELLED' && inv.invoice_type !== 'CREDIT_NOTE')) {
          toast({ type: 'error', body: 'Reopen the order before splitting items.' });
          return;
        }
        setSplitOrder(ord);
        return;
      }

      if (kind === 'charges') {
        if (ord.status === 'BILLED' || ord.status === 'CLOSED' || ord.status === 'CANCELLED') {
          toast({ type: 'error', body: 'Charges can only be updated before generating the bill.' });
          return;
        }
        const estRes = await electron.bridge<EstimatePreview>(`/local/orders/${ord.id}/estimate`, {
          method: 'POST',
          body: {},
        });
        if (!estRes.ok || !estRes.data) {
          toast({ type: 'error', body: estRes.error?.message || 'Could not load order charges' });
          return;
        }
        setChargesOrder(ord);
        setChargesEstimate(estRes.data);
        return;
      }

      if (kind === 'estimate') {
        const estRes = await electron.bridge<{ ok: boolean }>(`/local/orders/${ord.id}/estimate/print`, {
          method: 'POST',
          body: {},
        });
        if (!estRes.ok) {
          toast({ type: 'error', body: estRes.error?.message || 'Estimate print failed' });
          return;
        }
        toast({ type: 'info', body: 'Printed Estimate (not a Tax Invoice).' });
        onChanged();
        return;
      }

      if (kind === 'settle') {
        const activeInv = ord.invoices.find(
          (inv) => inv.status !== 'CANCELLED' && inv.invoice_type !== 'CREDIT_NOTE',
        );
        if (activeInv) {
          if (activeInv.status === 'PAID') {
            toast({ type: 'info', body: 'This bill is already paid.' });
            return;
          }
          setSettleOrder(ord);
          setSettleEstimate(null);
          setSettleInvoice(activeInv);
          return;
        }
        const staged = ord.items.filter((i) => i.kitchen_status === 'STAGED');
        if (staged.length > 0) {
          toast({ type: 'error', body: 'Send unsent items to the kitchen before settling.' });
          return;
        }
        const estRes = await electron.bridge<EstimatePreview>(`/local/orders/${ord.id}/estimate`, {
          method: 'POST',
          body: {},
        });
        if (!estRes.ok || !estRes.data) {
          toast({ type: 'error', body: estRes.error?.message || 'Could not calculate bill total' });
          return;
        }
        setSettleOrder(ord);
        setSettleInvoice(null);
        setSettleEstimate(estRes.data);
        return;
      }

      if (kind === 'reopen') {
        if (ord.status !== 'BILLED') {
          toast({ type: 'error', body: 'Only billed unpaid orders can be reopened.' });
          return;
        }
        setReopenReason('');
        setReopenOrder(ord);
      }
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!request) return;
    const { kind, table } = request;
    onClearRequest();

    const activeOrds = orders.filter(
      (o) => o.table_id === table.id && ['OPEN', 'BILLED', 'HOLD'].includes(o.status),
    );
    if (activeOrds.length === 0) {
      if (kind === 'move' && tableSessions.some((s) => s.table_id === table.id)) {
        if (vacantTables.length === 0) {
          toast({ type: 'error', body: 'No available tables to move to.' });
          return;
        }
        setTargetTableId(vacantTables[0]?.id ?? '');
        setMoveSessionTable(table);
      }
      return;
    }
    if (activeOrds.length > 1) {
      setPickForKind({ kind, table });
      return;
    }
    void executeForOrder(kind, activeOrds[0]!.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  async function applyCharge(payload: CheckChargeAction) {
    if (!electron || !chargesOrder) return;
    const needsWaive =
      (payload.action === 'toggle_outlet_charge' && !payload.applied) ||
      (payload.action === 'set_packing_waived' && payload.waived) ||
      payload.action === 'remove_manual_charge';
    if (needsWaive && !hasPermission(session, 'pos.waive_charge')) {
      toast({
        type: 'error',
        body: 'Your role cannot waive charges. Ask a manager to switch operator.',
      });
      return;
    }
    setBusy(true);
    try {
      const res = await electron.bridge<{ order: OrderDetail; estimate: EstimatePreview }>(
        `/local/orders/${chargesOrder.id}/charges`,
        { method: 'POST', body: payload },
      );
      if (!res.ok || !res.data) {
        toast({ type: 'error', body: res.error?.message || 'Could not update charges' });
        return;
      }
      setChargesOrder(res.data.order);
      setChargesEstimate(res.data.estimate);
      onChanged();
      toast({ type: 'info', body: 'Order charges updated.' });
    } finally {
      setBusy(false);
    }
  }

  const pickOrders = pickForKind
    ? orders.filter(
        (o) => o.table_id === pickForKind.table.id && ['OPEN', 'BILLED', 'HOLD'].includes(o.status),
      )
    : [];

  return (
    <>
      <Dialog
        isOpen={Boolean(pickForKind)}
        onOpenChange={(open) => !open && setPickForKind(null)}
        width={420}
        purpose="form"
      >
        <Layout
          header={
            <DialogHeader
              title={pickForKind ? `Table ${pickForKind.table.table_code} — Select Order` : 'Select Order'}
              subtitle="Choose an order to continue."
              onOpenChange={(open) => !open && setPickForKind(null)}
            />
          }
          content={
            <LayoutContent>
              <VStack gap={2} width="100%">
                {pickOrders.map((ord) => {
                  const st = getOrderStatusDisplay(ord.status);
                  return (
                    <ClickableCard
                      key={ord.id}
                      label={`Select ${ord.order_number}`}
                      padding={3}
                      width="100%"
                      variant="muted"
                      elevation="none"
                      onClick={() => {
                        const kind = pickForKind!.kind;
                        setPickForKind(null);
                        void executeForOrder(kind, ord.id);
                      }}
                    >
                      <HStack justify="between" vAlign="center" width="100%">
                        <VStack gap={0.5}>
                          <Text weight="semibold" size="sm">{ord.order_number}</Text>
                          <Text type="supporting" size="xsm" color="secondary">
                            {ord.guest_name || 'Walk-in guest'} · {st.label}
                          </Text>
                        </VStack>
                        <Text weight="bold" size="sm" hasTabularNumbers>
                          {formatINR(ord.subtotal_minor)}
                        </Text>
                      </HStack>
                    </ClickableCard>
                  );
                })}
              </VStack>
            </LayoutContent>
          }
          footer={
            <LayoutFooter>
              <HStack gap={2} hAlign="end">
                <Button label="Cancel" variant="secondary" onClick={() => setPickForKind(null)} />
              </HStack>
            </LayoutFooter>
          }
        />
      </Dialog>

      <FormDialog
        isOpen={Boolean(moveOrder || moveSessionTable)}
        onClose={() => {
          setMoveOrder(null);
          setMoveSessionTable(null);
        }}
        title="Move Table"
        width={400}
        submitLabel="Move Table"
        isSubmitting={busy}
        isSubmitDisabled={!targetTableId}
        onSubmit={async () => {
          if (!electron || !targetTableId) return;
          setBusy(true);
          try {
            if (moveSessionTable && !moveOrder) {
              const target = floorplan.tables.find((t) => t.id === targetTableId);
              const moveRes = await electron.bridge<{ ok: boolean }>(
                `/local/tables/${moveSessionTable.id}/move-session`,
                { method: 'POST', body: { target_table_id: targetTableId } },
              );
              if (!moveRes.ok) {
                toast({ type: 'error', body: moveRes.error?.message || 'Move failed' });
                return;
              }
              setMoveSessionTable(null);
              onChanged();
              toast({ type: 'info', body: `Moved to Table ${target?.table_code ?? ''}.` });
              return;
            }
            if (!moveOrder) return;
            const res = await electron.bridge<OrderDetail>(`/local/orders/${moveOrder.id}/move-table`, {
              method: 'POST',
              body: { target_table_id: targetTableId, actor_name: actorName },
            });
            if (!res.ok || !res.data) {
              toast({ type: 'error', body: res.error?.message || 'Move failed' });
              return;
            }
            setMoveOrder(null);
            onChanged();
            toast({ type: 'info', body: `Moved to Table ${res.data.table_code}.` });
          } finally {
            setBusy(false);
          }
        }}
      >
        <Banner
          status="info"
          title="Section pricing updates automatically"
          description="Unbilled items recalculate prices for the destination dining section."
        />
        <Selector
          label="Destination Table"
          options={vacantTables.map((t) => ({
            value: t.id,
            label: t.seat_capacity ? `Table ${t.table_code} (${t.seat_capacity} seats)` : `Table ${t.table_code}`,
          }))}
          value={targetTableId}
          onChange={(v) => v && setTargetTableId(v)}
        />
      </FormDialog>

      {mergeOrder && (
        <MergeTransferDialog
          isOpen
          order={mergeOrder}
          allOrders={orders}
          floorplan={floorplan}
          isBusy={busy}
          onClose={() => setMergeOrder(null)}
          onMergeOrder={async (targetOrderId) => {
            if (!electron) return;
            setBusy(true);
            try {
              const res = await electron.bridge<OrderDetail>(`/local/orders/${mergeOrder.id}/merge`, {
                method: 'POST',
                body: { target_order_id: targetOrderId, actor_name: actorName },
              });
              if (!res.ok || !res.data) {
                toast({ type: 'error', body: res.error?.message || 'Merge failed' });
                return;
              }
              setMergeOrder(null);
              onChanged();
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
                `/local/orders/${mergeOrder.id}/transfer-items`,
                { method: 'POST', body: { ...payload, actor_name: actorName } },
              );
              if (!res.ok || !res.data) {
                toast({ type: 'error', body: res.error?.message || 'Transfer failed' });
                return;
              }
              setMergeOrder(null);
              onChanged();
              toast({
                type: 'info',
                body: `Transferred items to ${res.data.target.table_code ? `Table ${res.data.target.table_code}` : res.data.target.order_number}.`,
              });
            } finally {
              setBusy(false);
            }
          }}
        />
      )}

      {splitOrder && (
        <SplitBillDialog
          isOpen
          items={splitOrder.items}
          menuItems={menu.items}
          onClose={() => setSplitOrder(null)}
          onConfirm={async (lines) => {
            if (!electron) return;
            setBusy(true);
            try {
              const res = await electron.bridge<{ source: OrderDetail; sibling: OrderDetail }>(
                `/local/orders/${splitOrder.id}/split`,
                { method: 'POST', body: { items: lines } },
              );
              if (!res.ok || !res.data) {
                toast({ type: 'error', body: res.error?.message || 'Could not split order' });
                return;
              }
              setSplitOrder(null);
              onChanged();
              toast({
                type: 'info',
                body: `Created split order ${res.data.sibling.order_number}${splitOrder.table_code ? ` on Table ${splitOrder.table_code}` : ''}.`,
              });
            } finally {
              setBusy(false);
            }
          }}
        />
      )}

      <CheckChargesDialog
        isOpen={Boolean(chargesOrder)}
        estimate={chargesEstimate}
        canWaive={hasPermission(session, 'pos.waive_charge')}
        isBusy={busy}
        onClose={() => {
          setChargesOrder(null);
          setChargesEstimate(null);
        }}
        onApply={(payload) => void applyCharge(payload)}
      />

      <SettlePaymentDialog
        invoice={settleInvoice}
        estimate={settleEstimate}
        customers={customers}
        paymentMethods={paymentMethods}
        defaultCustomerId={settleOrder?.customer_id ?? null}
        isSettling={busy}
        onClose={() => {
          setSettleOrder(null);
          setSettleInvoice(null);
          setSettleEstimate(null);
        }}
        onConfirm={async (payload) => {
          if (!electron || !settleOrder) return;
          setBusy(true);
          try {
            if (settleEstimate && !settleInvoice) {
              const res = await electron.bridge<{ invoice_number: string }>(
                `/local/orders/${settleOrder.id}/bill-and-settle`,
                { method: 'POST', body: { ...payload, actor_name: actorName } },
              );
              if (!res.ok || !res.data) {
                toast({ type: 'error', body: res.error?.message || 'Settlement failed' });
                return;
              }
              setSettleOrder(null);
              setSettleEstimate(null);
              onChanged();
              toast({ type: 'info', body: `Issued ${res.data.invoice_number} and recorded payment.` });
              return;
            }
            if (!settleInvoice) return;
            const res = await electron.bridge<OrderDetail>(`/local/invoices/${settleInvoice.id}/settle`, {
              method: 'POST',
              body: { ...payload, actor_name: actorName },
            });
            if (!res.ok) {
              toast({ type: 'error', body: res.error?.message || 'Settlement failed' });
              return;
            }
            setSettleOrder(null);
            setSettleInvoice(null);
            onChanged();
            toast({ type: 'info', body: 'Payment recorded.' });
          } finally {
            setBusy(false);
          }
        }}
      />

      <FormDialog
        isOpen={Boolean(reopenOrder)}
        onClose={() => {
          setReopenOrder(null);
          setReopenReason('');
        }}
        title="Reopen Order?"
        subtitle="Cancels the unpaid tax invoice (preserving its sequential GST number) and unlocks this order for edits."
        width={420}
        submitLabel="Reopen Order"
        submitVariant="destructive"
        isSubmitting={busy}
        isSubmitDisabled={reopenReason.trim().length < 2}
        onSubmit={() => {
          if (!electron || !reopenOrder) return;
          if (!hasPermission(session, 'pos.reopen')) {
            toast({
              type: 'error',
              body: 'Your role cannot reopen orders. Ask a manager to switch operator.',
            });
            return;
          }
          const reason = reopenReason.trim();
          setBusy(true);
          void (async () => {
            try {
              const res = await electron.bridge<OrderDetail>(`/local/orders/${reopenOrder.id}/reopen`, {
                method: 'POST',
                body: { reason },
              });
              if (res.ok) {
                setReopenOrder(null);
                setReopenReason('');
                onChanged();
                toast({ type: 'info', body: 'Order reopened for edits.' });
              } else {
                toast({ type: 'error', body: res.error?.message || 'Could not reopen order' });
              }
            } finally {
              setBusy(false);
            }
          })();
        }}
      >
        <TextInput
          label="Reason for Reopening"
          placeholder="e.g. Guest added more items"
          value={reopenReason}
          onChange={setReopenReason}
          isRequired
        />
      </FormDialog>
    </>
  );
}
