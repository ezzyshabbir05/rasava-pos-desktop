import { useEffect, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Minus, Plus } from '../icons.tsx';
import { formatINR, formatQty, type OrderItem } from '../../lib/pos-types.ts';

export function SplitBillDialog({
  isOpen,
  items,
  onClose,
  onConfirm,
}: {
  isOpen: boolean;
  items: OrderItem[];
  onClose: () => void;
  onConfirm: (label: string, lines: Array<{ order_item_id: string; quantity_thousandths: number }>) => void;
}) {
  const unbilled = items.filter((i) => i.kitchen_status !== 'VOID' && i.quantity_thousandths > i.invoiced_quantity_thousandths);
  const [label, setLabel] = useState('Split 1');
  const [qtyMap, setQtyMap] = useState<Record<string, number>>({});

  useEffect(() => {
    if (!isOpen) return;
    setLabel('Split 1');
    const init: Record<string, number> = {};
    for (const i of unbilled) {
      init[i.id] = 0;
    }
    setQtyMap(init);
  }, [isOpen]);

  const selectedLines = Object.entries(qtyMap)
    .filter(([, q]) => q > 0)
    .map(([order_item_id, quantity_thousandths]) => ({ order_item_id, quantity_thousandths }));

  const estimatedMinor = selectedLines.reduce((sum, l) => {
    const it = unbilled.find((x) => x.id === l.order_item_id);
    if (!it || it.is_complimentary) return sum;
    return sum + Math.round((it.unit_price_minor * l.quantity_thousandths) / 1000);
  }, 0);

  return (
    <Dialog isOpen={isOpen} onOpenChange={(o) => !o && onClose()} width={480} purpose="form">
      <Layout
        header={
          <DialogHeader
            title="Split Bill (Item-wise)"
            subtitle="Select unbilled item quantities for this invoice."
            onOpenChange={(o) => !o && onClose()}
          />
        }
        content={
          <LayoutContent>
          <VStack gap={3}>
            <TextInput label="Split Label" value={label} onChange={setLabel} width="100%" placeholder="Guest A / Seat 1" />
            {unbilled.map((it) => {
              const maxTh = it.quantity_thousandths - it.invoiced_quantity_thousandths;
              const curTh = qtyMap[it.id] ?? 0;
              return (
                <Card key={it.id} variant="muted" padding={3}>
                  <HStack justify="between" vAlign="center">
                    <VStack gap={0.5}>
                      <Text weight="semibold" size="sm">{it.item_name}</Text>
                      <Text type="supporting" color="secondary">
                        Unbilled: {formatQty(maxTh)} × {formatINR(it.unit_price_minor)}
                      </Text>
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
        </LayoutContent>
        }
        footer={
        <LayoutFooter>
          <HStack justify="between" vAlign="center" width="100%">
            <Text weight="bold">Est. {formatINR(estimatedMinor)}</Text>
            <HStack gap={2}>
              <Button label="Cancel" variant="secondary" onClick={onClose} />
              <Button
                label="Generate Split Bill"
                variant="primary"
                isDisabled={selectedLines.length === 0}
                onClick={() => onConfirm(label.trim() || 'Split', selectedLines)}
              />
            </HStack>
          </HStack>
        </LayoutFooter>
        }
      />
    </Dialog>
  );
}
