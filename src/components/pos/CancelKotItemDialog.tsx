import { useEffect, useMemo, useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Minus, Plus } from '../icons.tsx';

export interface CancelItemTarget {
  orderId: string;
  orderItemId: string;
  itemName: string;
  maxQty: number;
  kotStatus: string;
}

const FALLBACK_REASONS = [
  'Guest changed mind',
  'Wrong item added',
  'Kitchen out of stock',
  'Delay in preparation',
];

export function CancelKotItemDialog({
  target,
  reasons,
  isAllowedForQty,
  isLoading = false,
  onClose,
  onConfirm,
}: {
  target: CancelItemTarget | null;
  reasons?: string[];
  isAllowedForQty?: (qty: number) => boolean;
  isLoading?: boolean;
  onClose: () => void;
  onConfirm: (payload: { cancelQty: number; reason: string }) => void;
}) {
  const presetList = useMemo(
    () => (reasons && reasons.length > 0 ? reasons : FALLBACK_REASONS),
    [reasons],
  );
  const [cancelQty, setCancelQty] = useState(1);
  const [selectedReason, setSelectedReason] = useState(presetList[0] ?? 'Guest changed mind');
  const [notes, setNotes] = useState('');

  useEffect(() => {
    if (!target) return;
    setCancelQty(target.maxQty);
    setSelectedReason(presetList[0] ?? 'Guest changed mind');
    setNotes('');
  }, [presetList, target]);

  if (!target) return null;

  const isPostCook = ['READY', 'SERVED', 'PREPARING'].includes(target.kotStatus.toUpperCase());
  const blockedByRbac = isAllowedForQty ? !isAllowedForQty(cancelQty) : false;
  const combinedReason = notes.trim() ? `${selectedReason} — ${notes.trim()}` : selectedReason;

  return (
    <Dialog isOpen={Boolean(target)} onOpenChange={(o) => !o && onClose()} width={440} purpose="form">
      <Layout
        header={
          <DialogHeader
            title={`Void ${target.itemName}`}
            subtitle="Logged to Void Kitchen Ticket & Audit Log"
            onOpenChange={(o) => !o && onClose()}
          />
        }
        content={
          <LayoutContent>
            <VStack gap={3}>
              {isPostCook && (
                <Banner
                  status="warning"
                  title="Kitchen preparation already started"
                  description="This item will be recorded as a post-prep void."
                />
              )}

              {blockedByRbac && (
                <Banner
                  status="error"
                  title="Manager sign-in required"
                  description="This void exceeds your role permission or limit. Ask a manager to switch operator and void it."
                />
              )}

              {target.maxQty > 1 && (
                <HStack justify="between" vAlign="center" width="100%">
                  <Text weight="medium">Quantity to Cancel</Text>
                  <HStack gap={1.5} vAlign="center">
                    <IconButton
                      icon={<Icon icon={Minus} size="sm" />}
                      label="Decrease cancel quantity"
                      variant="secondary"
                      size="sm"
                      isDisabled={cancelQty <= 1}
                      onClick={() => setCancelQty((q) => Math.max(1, q - 1))}
                    />
                    <Text weight="semibold">{cancelQty}</Text>
                    <IconButton
                      icon={<Icon icon={Plus} size="sm" />}
                      label="Increase cancel quantity"
                      variant="secondary"
                      size="sm"
                      isDisabled={cancelQty >= target.maxQty}
                      onClick={() => setCancelQty((q) => Math.min(target.maxQty, q + 1))}
                    />
                  </HStack>
                </HStack>
              )}

              <VStack gap={1.5}>
                <Text type="label" weight="medium">Cancellation Reason</Text>
                <HStack gap={1.5} wrap="wrap">
                  {presetList.map((r) => (
                    <Button
                      key={r}
                      label={r}
                      size="sm"
                      variant={selectedReason === r ? 'primary' : 'secondary'}
                      onClick={() => setSelectedReason(r)}
                    />
                  ))}
                </HStack>
              </VStack>

              <TextInput label="Remarks" isOptional value={notes} onChange={setNotes} width="100%" />
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack gap={2} hAlign="end">
              <Button label="Keep Active" variant="secondary" onClick={onClose} />
              <Button
                label={cancelQty < target.maxQty ? `Void ${cancelQty} of ${target.maxQty}` : 'Confirm Void'}
                variant="destructive"
                isLoading={isLoading}
                isDisabled={blockedByRbac}
                onClick={() => onConfirm({ cancelQty, reason: combinedReason })}
              />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
