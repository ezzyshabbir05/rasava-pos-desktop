import { useEffect, useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from '@astryxdesign/core/Layout';
import { NumberInput } from '@astryxdesign/core/NumberInput';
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
  onConfirm: (payload: { refund_amount_minor: number; tender_type: string; reason: string }) => void;
}) {
  const refundableMinor = invoice ? Math.max(0, invoice.paid_minor - (invoice.refunded_minor ?? 0)) : 0;
  const maxRs = Number((refundableMinor / 100).toFixed(2));
  const [amountRs, setAmountRs] = useState<number>(maxRs);
  const [tender, setTender] = useState<string>('CASH');
  const [reason, setReason] = useState<string>('');

  useEffect(() => {
    if (!invoice) return;
    setAmountRs(Number((Math.max(0, invoice.paid_minor - (invoice.refunded_minor ?? 0)) / 100).toFixed(2)));
    setTender('CASH');
    setReason('');
  }, [invoice]);

  const tenderOptions =
    paymentMethods && paymentMethods.some((m) => m.is_active)
      ? paymentMethods.filter((m) => m.is_active).map((m) => ({ value: m.code, label: m.name }))
      : DEFAULT_TENDERS;

  const amountMinor = Math.round((amountRs || 0) * 100);
  const invalid = !invoice || amountMinor <= 0 || amountMinor > refundableMinor || !reason.trim();

  return (
    <Dialog isOpen={Boolean(invoice)} onOpenChange={(o) => !o && onClose()} width={440} purpose="form">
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
            <Banner
              status="info"
              title="GST Credit Note"
              description={`Generates a linked Credit Note (CN/FY/...) with proportional tax reversal. Refundable balance: ${formatINR(refundableMinor)}.`}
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
              onClick={() => onConfirm({ refund_amount_minor: amountMinor, tender_type: tender, reason: reason.trim() })}
            />
          </HStack>
        </LayoutFooter>
        }
      />
    </Dialog>
  );
}
