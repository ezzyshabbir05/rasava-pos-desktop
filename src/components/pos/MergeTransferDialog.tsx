import { useEffect, useMemo, useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from '@astryxdesign/core/Layout';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { Minus, Plus } from '../icons.tsx';
import { formatQty, type OrderDetail, type OrderSummary } from '../../lib/pos-types.ts';
import type { LocalFloorplanPayload } from '../TablesPage.tsx';

export function MergeTransferDialog({
  isOpen,
  order,
  allOrders,
  floorplan,
  isBusy = false,
  onClose,
  onMergeOrder,
  onTransferItems,
}: {
  isOpen: boolean;
  order: OrderDetail;
  allOrders: OrderSummary[];
  floorplan: LocalFloorplanPayload;
  isBusy?: boolean;
  onClose: () => void;
  onMergeOrder: (targetOrderId: string) => void;
  onTransferItems: (payload: {
    target_order_id?: string;
    target_table_id?: string;
    items: Array<{ order_item_id: string; quantity_thousandths: number }>;
  }) => void;
}) {
  const [mode, setMode] = useState<'merge' | 'transfer'>('merge');
  const [targetOrderId, setTargetOrderId] = useState('');
  const [targetTableId, setTargetTableId] = useState('');
  const [qtyMap, setQtyMap] = useState<Record<string, number>>({});

  const mergeTargets = useMemo(
    () =>
      allOrders
        .filter((o) => o.id !== order.id && ['OPEN', 'HOLD'].includes(o.status))
        .map((o) => ({
          value: o.id,
          label: `${o.table_code ? `Table ${o.table_code}` : o.order_channel_code} · ${o.order_number}`,
        })),
    [allOrders, order.id],
  );

  const tableOptions = useMemo(
    () =>
      floorplan.tables
        .filter((t) => t.id !== order.table_id)
        .map((t) => {
          const active = allOrders.find((o) => o.table_id === t.id && ['OPEN', 'HOLD', 'BILLED'].includes(o.status));
          const label = !active
            ? `Table ${t.table_code} (empty)`
            : active.status === 'BILLED'
              ? `Table ${t.table_code} (billed · ${active.order_number})`
              : `Table ${t.table_code} (occupied · ${active.order_number})`;
          return { value: t.id, label };
        }),
    [allOrders, floorplan.tables, order.table_id],
  );

  const transferableItems = useMemo(
    () => order.items.filter((i) => i.kitchen_status !== 'VOID' && i.quantity_thousandths > 0),
    [order.items],
  );

  useEffect(() => {
    if (!isOpen) return;
    setMode('merge');
    setTargetOrderId(mergeTargets[0]?.value ?? '');
    setTargetTableId(tableOptions[0]?.value ?? '');
    const init: Record<string, number> = {};
    for (const it of transferableItems) init[it.id] = 0;
    setQtyMap(init);
    // Only reset when the dialog opens or switches to a different order, not on background SSE refreshes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, order.id]);

  const selectedItems = Object.entries(qtyMap)
    .filter(([, q]) => q > 0)
    .map(([order_item_id, quantity_thousandths]) => ({ order_item_id, quantity_thousandths }));

  return (
    <Dialog isOpen={isOpen} onOpenChange={(o) => !o && onClose()} width={480} purpose="form">
      <Layout
        header={
          <DialogHeader
            title="Merge / Transfer"
            subtitle={`From ${order.table_code ? `Table ${order.table_code}` : order.order_number}`}
            onOpenChange={(o) => !o && onClose()}
          />
        }
        content={
          <LayoutContent>
          <VStack gap={3}>
            <SegmentedControl
              label="Action"
              value={mode}
              onChange={(v) => setMode(v as 'merge' | 'transfer')}
              size="sm"
            >
              <SegmentedControlItem value="merge" label="Merge Whole Order" />
              <SegmentedControlItem value="transfer" label="Transfer Items" />
            </SegmentedControl>

            {mode === 'merge' ? (
              mergeTargets.length === 0 ? (
                <Banner
                  status="info"
                  title="No other active orders"
                  description="Open another table or takeaway order first to merge items into it."
                />
              ) : (
                <VStack gap={2}>
                  <Selector
                    label="Merge all items & KOTs into"
                    options={mergeTargets}
                    value={targetOrderId}
                    onChange={(v) => v && setTargetOrderId(v)}
                  />
                  <Text size="sm" color="secondary">
                    Source order {order.order_number} will be closed and linked to the target order in the audit trail.
                  </Text>
                </VStack>
              )
            ) : (
              <VStack gap={3}>
                <Selector
                  label="Destination Table"
                  options={tableOptions}
                  value={targetTableId}
                  onChange={(v) => v && setTargetTableId(v)}
                />
                {transferableItems.map((it) => {
                  const maxTh = it.quantity_thousandths;
                  const curTh = qtyMap[it.id] ?? 0;
                  return (
                    <Card key={it.id} variant="muted" padding={3}>
                      <HStack justify="between" vAlign="center">
                        <VStack gap={0.5}>
                          <Text weight="semibold" size="sm">{it.item_name}</Text>
                          <Text type="supporting" color="secondary">Available: {formatQty(maxTh)}</Text>
                        </VStack>
                        <HStack gap={1.5} vAlign="center">
                          <IconButton
                            icon={<Icon icon={Minus} size="sm" />}
                            label="Less"
                            variant="secondary"
                            size="sm"
                            isDisabled={curTh <= 0}
                            onClick={() => setQtyMap({ ...qtyMap, [it.id]: Math.max(0, curTh - 1000) })}
                          />
                          <Text weight="bold">{formatQty(curTh)}</Text>
                          <IconButton
                            icon={<Icon icon={Plus} size="sm" />}
                            label="More"
                            variant="secondary"
                            size="sm"
                            isDisabled={curTh >= maxTh}
                            onClick={() => setQtyMap({ ...qtyMap, [it.id]: Math.min(maxTh, curTh + 1000) })}
                          />
                        </HStack>
                      </HStack>
                    </Card>
                  );
                })}
              </VStack>
            )}
          </VStack>
        </LayoutContent>
        }
        footer={
        <LayoutFooter>
          <HStack gap={2} hAlign="end">
            <Button label="Cancel" variant="secondary" onClick={onClose} />
            {mode === 'merge' ? (
              <Button
                label="Merge Order"
                variant="primary"
                isLoading={isBusy}
                isDisabled={!targetOrderId || mergeTargets.length === 0}
                onClick={() => onMergeOrder(targetOrderId)}
              />
            ) : (
              <Button
                label={`Transfer ${selectedItems.length} Item(s)`}
                variant="primary"
                isLoading={isBusy}
                isDisabled={!targetTableId || selectedItems.length === 0}
                onClick={() => onTransferItems({ target_table_id: targetTableId, items: selectedItems })}
              />
            )}
          </HStack>
        </LayoutFooter>
        }
      />
    </Dialog>
  );
}
