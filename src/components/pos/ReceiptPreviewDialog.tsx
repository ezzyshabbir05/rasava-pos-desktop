import { useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Divider } from '@astryxdesign/core/Divider';
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from '@astryxdesign/core/Layout';
import { Heading, Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import { Printer } from '../icons.tsx';
import { Icon } from '@astryxdesign/core/Icon';
import { formatUnixDateTimeIST } from '../../lib/format.ts';
import { formatINR, formatQty, type InvoiceRecord } from '../../lib/pos-types.ts';

export function ReceiptPreviewDialog({
  invoice,
  outletName,
  gstin,
  onClose,
}: {
  invoice: InvoiceRecord | null;
  outletName: string;
  gstin?: string | null;
  onClose: () => void;
}) {
  const toast = useToast();
  const [printing, setPrinting] = useState(false);

  if (!invoice) return null;

  async function handlePrintEscPos() {
    const electron = window.rasavaElectron;
    if (!electron || !invoice) {
      window.print();
      return;
    }
    setPrinting(true);
    try {
      const res = await electron.bridge(`/local/invoices/${invoice.id}/print`, { method: 'POST', body: {} });
      if (!res.ok) {
        toast({ type: 'error', body: res.error?.message || 'No receipt printer configured.' });
        return;
      }
      toast({ type: 'info', body: 'Receipt queued on thermal printer.' });
    } finally {
      setPrinting(false);
    }
  }

  return (
    <Dialog isOpen={Boolean(invoice)} onOpenChange={(o) => !o && onClose()} width={400} purpose="info">
      <Layout
        header={
          <DialogHeader
            title={invoice.invoice_number}
            subtitle={invoice.invoice_type.replace(/_/g, ' ')}
            onOpenChange={(o) => !o && onClose()}
          />
        }
        content={
          <LayoutContent>
          <VStack gap={3}>
            {invoice.reprint_count > 0 && (
              <Banner
                status="warning"
                title="DUPLICATE COPY"
                description="Copy logged in POS Audit Trail."
              />
            )}
            <Card variant="muted" padding={4}>
              <VStack gap={2}>
                <VStack hAlign="center" gap={0.5}>
                  <Heading level={5}>{outletName}</Heading>
                  {gstin && <Text type="supporting" color="secondary">GSTIN: {gstin}</Text>}
                  <Text type="supporting" color="secondary">
                    {formatUnixDateTimeIST(invoice.created_at)}
                    {invoice.table_code ? ` · Table ${invoice.table_code}` : ` · ${invoice.order_channel_code}`}
                  </Text>
                </VStack>
                <Divider />
                {invoice.line_items.map((ln, idx) => (
                  <HStack key={idx} justify="between" vAlign="center">
                    <Text size="sm">
                      {formatQty(ln.quantity_thousandths)} × {ln.item_name}
                      {ln.is_complimentary ? ' (COMP)' : ''}
                    </Text>
                    <Text size="sm" weight="medium">{formatINR(ln.amount_minor)}</Text>
                  </HStack>
                ))}
                <Divider />
                <HStack justify="between"><Text size="sm" color="secondary">Subtotal</Text><Text size="sm">{formatINR(invoice.subtotal_minor)}</Text></HStack>
                {invoice.discount_minor > 0 && (
                  <HStack justify="between"><Text size="sm" color="secondary">Discount</Text><Text size="sm">-{formatINR(invoice.discount_minor)}</Text></HStack>
                )}
                {(invoice.charges_breakdown ?? []).filter((c) => !c.waived && c.amount_minor > 0).length > 0 ? (
                  (invoice.charges_breakdown ?? [])
                    .filter((c) => !c.waived && c.amount_minor > 0)
                    .map((c, idx) => (
                      <HStack key={`${c.charge_id ?? c.kind}-${idx}`} justify="between">
                        <Text size="sm" color="secondary">
                          {c.is_voluntary ? `${c.label} (Optional)` : c.label}
                        </Text>
                        <Text size="sm">{formatINR(c.amount_minor)}</Text>
                      </HStack>
                    ))
                ) : (
                  invoice.charges_minor > 0 && (
                    <HStack justify="between">
                      <Text size="sm" color="secondary">Additional Charges</Text>
                      <Text size="sm">{formatINR(invoice.charges_minor)}</Text>
                    </HStack>
                  )
                )}
                {invoice.tax_breakdown.map((tb, idx) => (
                  <HStack key={idx} justify="between">
                    <Text size="sm" color="secondary">{tb.name} ({(tb.rate_bps / 100).toFixed(2)}%)</Text>
                    <Text size="sm">{formatINR(tb.amount_minor)}</Text>
                  </HStack>
                ))}
                {invoice.round_off_minor !== 0 && (
                  <HStack justify="between">
                    <Text size="sm" color="secondary">Round Off</Text>
                    <Text size="sm">
                      {invoice.round_off_minor > 0 ? `+${formatINR(invoice.round_off_minor)}` : formatINR(invoice.round_off_minor)}
                    </Text>
                  </HStack>
                )}
                <Divider />
                <HStack justify="between">
                  <Heading level={5}>Grand Total</Heading>
                  <Heading level={5}>{formatINR(invoice.grand_total_minor)}</Heading>
                </HStack>
                <HStack justify="between">
                  <Text size="sm" color="secondary">Paid ({invoice.status})</Text>
                  <Text size="sm" weight="semibold">{formatINR(invoice.paid_minor)}</Text>
                </HStack>
              </VStack>
            </Card>
          </VStack>
        </LayoutContent>
        }
        footer={
        <LayoutFooter>
          <HStack gap={2} hAlign="end">
            <Button label="Close" variant="secondary" onClick={onClose} />
            <Button
              label="PDF / Browser"
              variant="secondary"
              onClick={() => window.print()}
            />
            <Button
              label="Print Thermal"
              variant="primary"
              isLoading={printing}
              icon={<Icon icon={Printer} size="sm" />}
              onClick={() => void handlePrintEscPos()}
            />
          </HStack>
        </LayoutFooter>
        }
      />
    </Dialog>
  );
}
