import { useEffect, useMemo, useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from '@astryxdesign/core/Layout';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Text } from '@astryxdesign/core/Text';
import { Minus, Plus } from '../icons.tsx';
import { formatINR, formatQty, type LocalMenuItem, type OrderItem } from '../../lib/pos-types.ts';

export function SplitBillDialog({
  isOpen,
  items,
  menuItems = [],
  onClose,
  onConfirm,
}: {
  isOpen: boolean;
  items: OrderItem[];
  menuItems?: LocalMenuItem[];
  onClose: () => void;
  onConfirm: (lines: Array<{ order_item_id: string; quantity_thousandths: number }>) => void;
}) {
  const firedItems = useMemo(
    () => items.filter((i) => i.kitchen_status !== 'VOID' && i.kitchen_status !== 'STAGED' && i.quantity_thousandths > 0),
    [items],
  );
  const hasStaged = useMemo(() => items.some((i) => i.kitchen_status === 'STAGED'), [items]);
  const decimalMenuIds = useMemo(
    () => new Set(menuItems.filter((m) => m.allow_decimals).map((m) => m.id)),
    [menuItems],
  );

  const [qtyMap, setQtyMap] = useState<Record<string, number>>({});
  const firedItemKey = useMemo(
    () => firedItems.map((i) => i.id).sort().join(','),
    [firedItems],
  );

  useEffect(() => {
    if (!isOpen) return;
    setQtyMap((prev) => {
      const next: Record<string, number> = {};
      for (const i of firedItems) {
        const existing = prev[i.id] ?? 0;
        next[i.id] = Math.min(existing, i.quantity_thousandths);
      }
      return next;
    });
    // Reset only when dialog opens or the set of fired item IDs changes (not on every SSE refresh).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, firedItemKey]);

  const selectedLines = Object.entries(qtyMap)
    .filter(([, q]) => q > 0)
    .map(([order_item_id, quantity_thousandths]) => ({ order_item_id, quantity_thousandths }));

  const totalMovedTh = selectedLines.reduce((sum, l) => sum + l.quantity_thousandths, 0);
  const totalFiredTh = firedItems.reduce((sum, i) => sum + i.quantity_thousandths, 0);
  const wouldMoveAll = totalMovedTh >= totalFiredTh && !hasStaged;

  const estimatedMinor = selectedLines.reduce((sum, l) => {
    const it = firedItems.find((x) => x.id === l.order_item_id);
    if (!it || it.is_complimentary) return sum;
    return sum + Math.round((it.unit_price_minor * l.quantity_thousandths) / 1000);
  }, 0);

  return (
    <Dialog isOpen={isOpen} onOpenChange={(o) => !o && onClose()} width={480} purpose="form">
      <Layout
        header={
          <DialogHeader
            title="Split Order (Item-wise)"
            subtitle="Each split order stays on this table and gets its own GST bill and payment."
            onOpenChange={(o) => !o && onClose()}
          />
        }
        content={
          <LayoutContent>
            <VStack gap={3}>
              {hasStaged && (
                <Banner
                  status="warning"
                  title="Unfired items stay on this order"
                  description="Fire KOT first if you want to split newly added items."
                />
              )}
              {wouldMoveAll && totalMovedTh > 0 && (
                <Banner
                  status="warning"
                  title="Leave at least one item behind"
                  description="To bill everything together, generate the bill directly instead of splitting."
                />
              )}
              {firedItems.map((it) => {
                const maxTh = it.quantity_thousandths;
                const curTh = qtyMap[it.id] ?? 0;
                const isWeight = Boolean(
                  (it.menu_item_id && decimalMenuIds.has(it.menu_item_id)) || maxTh % 1000 !== 0,
                );
                return (
                  <Card key={it.id} variant="muted" padding={3}>
                    <HStack justify="between" vAlign="center" gap={2}>
                      <VStack gap={0.5}>
                        <Text weight="semibold" size="sm">
                          {it.variation_name ? `${it.item_name} (${it.variation_name})` : it.item_name}
                        </Text>
                        <Text type="supporting" color="secondary">
                          Available: {formatQty(maxTh)} × {formatINR(it.unit_price_minor)}
                        </Text>
                      </VStack>
                      {isWeight ? (
                        <HStack width={116}>
                          <NumberInput
                            label={`Split qty for ${it.item_name}`}
                            isLabelHidden
                            min={0}
                            max={maxTh / 1000}
                            value={curTh / 1000}
                            onChange={(v) => {
                              const nextTh = Math.min(maxTh, Math.max(0, Math.round((v ?? 0) * 1000)));
                              setQtyMap({ ...qtyMap, [it.id]: nextTh });
                            }}
                          />
                        </HStack>
                      ) : (
                        <HStack gap={1.5} vAlign="center">
                          <IconButton
                            icon={<Icon icon={Minus} size="sm" />}
                            label="Less"
                            variant="secondary"
                            size="sm"
                            isDisabled={curTh <= 0}
                            onClick={() => setQtyMap({ ...qtyMap, [it.id]: Math.max(0, curTh - 1000) })}
                          />
                          <Text weight="bold" hasTabularNumbers>{formatQty(curTh)}</Text>
                          <IconButton
                            icon={<Icon icon={Plus} size="sm" />}
                            label="More"
                            variant="secondary"
                            size="sm"
                            isDisabled={curTh >= maxTh}
                            onClick={() => setQtyMap({ ...qtyMap, [it.id]: Math.min(maxTh, curTh + 1000) })}
                          />
                        </HStack>
                      )}
                    </HStack>
                  </Card>
                );
              })}
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack justify="between" vAlign="center" width="100%">
              <Text weight="bold" hasTabularNumbers>Est. {formatINR(estimatedMinor)}</Text>
              <HStack gap={2}>
                <Button label="Cancel" variant="secondary" onClick={onClose} />
                <Button
                  label="Create Split Order"
                  variant="primary"
                  isDisabled={selectedLines.length === 0 || wouldMoveAll}
                  onClick={() => onConfirm(selectedLines)}
                />
              </HStack>
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
