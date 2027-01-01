import { useEffect, useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from '@astryxdesign/core/Layout';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { formatINR, type InvoiceRecord } from '../../lib/pos-types.ts';

const DEFAULT_TENDERS = [
  { value: 'CASH', label: 'Cash' },
  { value: 'UPI', label: 'UPI / QR' },
  { value: 'CARD', label: 'Card / EDC' },
  { value: 'CREDIT', label: 'Credit / Khata' },
];

export function RefundCreditNoteDialog({
  invoice,
  paymentMethods,
  isBusy = false,
  onClose,
  onConfirm,
}: {
  invoice: InvoiceRecord | null;
  paymentMethods?: Array<{ code: string; name: string; is_active: boolean }>;
  isBusy?: boolean;
  onClose: () => void;
  onConfirm: (payload: {
    refund_amount_minor: number;
    tender_type: string;
    reason: string;
    is_tax_reversal: boolean;
    restock_order_item_ids?: string[];
    waste_order_item_ids?: string[];
  }) => void;
}) {
  const refundableMinor = invoice ? Math.max(0, invoice.paid_minor - (invoice.refunded_minor ?? 0)) : 0;
  const maxRs = Number((refundableMinor / 100).toFixed(2));
  const [amountRs, setAmountRs] = useState<number>(maxRs);
  const [tender, setTender] = useState<string>('CASH');
  const [reason, setReason] = useState<string>('');
  const [isTaxReversal, setIsTaxReversal] = useState(true);
  const [invTracked, setInvTracked] = useState(false);
  const [restockIds, setRestockIds] = useState<Set<string>>(new Set());
  const [wasteIds, setWasteIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!invoice) return;
    setAmountRs(Number((Math.max(0, invoice.paid_minor - (invoice.refunded_minor ?? 0)) / 100).toFixed(2)));
    setTender('CASH');
    setReason('');
    setIsTaxReversal(true);
    setRestockIds(new Set());
    setWasteIds(new Set());

    const electron = window.rasavaElectron;
    if (!electron) return;
    void electron
      .bridge<{ inventory_tracked: boolean }>('/local/inventory/materials')
      .then((res) => {
        setInvTracked(Boolean(res.ok && res.data?.inventory_tracked));
      })
      .catch(() => setInvTracked(false));
  }, [invoice]);

  const rawTenderOptions =
    paymentMethods && paymentMethods.some((m) => m.is_active)
      ? paymentMethods.filter((m) => m.is_active).map((m) => ({ value: m.code, label: m.name }))
      : DEFAULT_TENDERS;
  const tenderOptions = invoice?.customer_id
    ? rawTenderOptions
    : rawTenderOptions.filter((t) => t.value.toUpperCase() !== 'CREDIT');

  const amountMinor = Math.round((amountRs || 0) * 100);
  const invalid = !invoice || amountMinor <= 0 || amountMinor > refundableMinor || !reason.trim();

  function toggleSet(id: string, kind: 'restock' | 'waste', checked: boolean) {
    if (kind === 'restock') {
      setRestockIds((prev) => {
        const next = new Set(prev);
        if (checked) next.add(id);
        else next.delete(id);
        return next;
      });
      if (checked) {
        setWasteIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    } else {
      setWasteIds((prev) => {
        const next = new Set(prev);
        if (checked) next.add(id);
        else next.delete(id);
        return next;
      });
      if (checked) {
        setRestockIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    }
  }

  return (
    <Dialog isOpen={Boolean(invoice)} onOpenChange={(o) => !o && onClose()} width={480} purpose="form">
      <Layout
        header={
          <DialogHeader
            title="Issue Credit Note / Refund"
            subtitle={invoice ? `${invoice.invoice_number} · Paid ${formatINR(invoice.paid_minor)}` : undefined}
            onOpenChange={(o) => !o && onClose()}
          />
        }
        content={
          <LayoutContent>
            <VStack gap={3}>
              <SegmentedControl
                label="Refund type"
                value={isTaxReversal ? 'tax' : 'non_tax'}
                onChange={(v) => setIsTaxReversal(v === 'tax')}
              >
                <SegmentedControlItem label="Reverse GST" value="tax" />
                <SegmentedControlItem label="No GST Reversal" value="non_tax" />
              </SegmentedControl>
              <Banner
                status="info"
                title={isTaxReversal ? 'GST Tax Credit Note' : 'Non-Tax / Commercial Adjustment'}
                description={
                  isTaxReversal
                    ? `Generates a linked Credit Note (CN/FY/...) with proportional GST reversal. Refundable balance: ${formatINR(refundableMinor)}.`
                    : `Generates a linked Credit Note (CN/FY/...) with ₹0 GST reversed — use for voluntary service charge or non-taxable refunds. Refundable balance: ${formatINR(refundableMinor)}.`
                }
              />
              <NumberInput
                label="Refund Amount (₹)"
                value={amountRs}
                onChange={(v) => setAmountRs(v ?? 0)}
                min={0.01}
                max={maxRs}
                step={1}
                width="100%"
              />
              <Selector
                label="Refund Tender"
                options={tenderOptions}
                value={tender}
                onChange={(v) => v && setTender(v)}
              />
              <TextInput
                label="Refund Reason"
                placeholder="e.g. Wrong dish served / guest complaint"
                value={reason}
                onChange={setReason}
                width="100%"
                isRequired
              />
              {invTracked && invoice && invoice.line_items.length > 0 && (
                <VStack gap={2} width="100%">
                  <Text type="label" size="xsm" color="secondary" weight="semibold">
                    Inventory Action (optional — cooked food should NOT be restocked)
                  </Text>
                  {invoice.line_items.map((ln) => (
                    <HStack key={ln.order_item_id} justify="between" vAlign="center" gap={2} width="100%">
                      <Text size="sm" maxLines={1}>
                        {ln.item_name}
                      </Text>
                      <HStack gap={3} vAlign="center">
                        <CheckboxInput
                          label="Restock"
                          value={restockIds.has(ln.order_item_id)}
                          onChange={(c) => toggleSet(ln.order_item_id, 'restock', c)}
                        />
                        <CheckboxInput
                          label="Wastage"
                          value={wasteIds.has(ln.order_item_id)}
                          onChange={(c) => toggleSet(ln.order_item_id, 'waste', c)}
                        />
                      </HStack>
                    </HStack>
                  ))}
                </VStack>
              )}
              {amountMinor > refundableMinor && (
                <Text size="sm" color="secondary">
                  Amount cannot exceed refundable balance ({formatINR(refundableMinor)}).
                </Text>
              )}
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack gap={2} hAlign="end">
              <Button label="Cancel" variant="secondary" onClick={onClose} />
              <Button
                label={`Refund ${formatINR(Math.max(0, amountMinor))}`}
                variant="destructive"
                isLoading={isBusy}
                isDisabled={invalid}
                onClick={() =>
                  onConfirm({
                    refund_amount_minor: amountMinor,
                    tender_type: tender,
                    reason: reason.trim(),
                    is_tax_reversal: isTaxReversal,
                    restock_order_item_ids: Array.from(restockIds),
                    waste_order_item_ids: Array.from(wasteIds),
                  })
                }
              />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
