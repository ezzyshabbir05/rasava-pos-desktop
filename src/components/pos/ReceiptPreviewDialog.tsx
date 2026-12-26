import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Divider } from '@astryxdesign/core/Divider';
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from '@astryxdesign/core/Layout';
import { Heading, Text } from '@astryxdesign/core/Text';
import { Printer } from 'lucide-react';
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
  if (!invoice) return null;

  return (
    <Dialog isOpen={Boolean(invoice)} onOpenChange={(o) => !o && onClose()} width={400} purpose="info">
      <Layout height="auto">
        <DialogHeader
          title={invoice.invoice_number}
          subtitle={invoice.invoice_type.replace(/_/g, ' ')}
          onOpenChange={(o) => !o && onClose()}
          hasDivider
        />
        <LayoutContent padding={4}>
          <VStack gap={3}>
            {invoice.reprint_count > 0 && (
              <Banner
                status="warning"
                title={`DUPLICATE BILL — REPRINT #${invoice.reprint_count}`}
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
                    {invoice.table_code ? ` · Table ${invoice.table_code}` : ` · ${invoice.channel_code}`}
                  </Text>
                </VStack>
                <Divider />
                {invoice.lines_json.map((ln, idx) => (
                  <HStack key={idx} justify="between" vAlign="center">
                    <Text size="sm">
                      {formatQty(ln.qty_thousandths)} × {ln.item_name}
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
                {invoice.charges_minor > 0 && (
                  <HStack justify="between"><Text size="sm" color="secondary">Service Charge</Text><Text size="sm">{formatINR(invoice.charges_minor)}</Text></HStack>
                )}
                {invoice.tax_breakdown_json.map((tb, idx) => (
                  <HStack key={idx} justify="between">
                    <Text size="sm" color="secondary">{tb.name} ({(tb.rate_bps / 100).toFixed(2)}%)</Text>
                    <Text size="sm">{formatINR(tb.amount_minor)}</Text>
                  </HStack>
                ))}
                {invoice.round_off_minor !== 0 && (
                  <HStack justify="between"><Text size="sm" color="secondary">Round Off</Text><Text size="sm">{formatINR(invoice.round_off_minor)}</Text></HStack>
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
        <LayoutFooter padding={4} hasDivider>
          <HStack justify="end" gap={2} width="100%">
            <Button label="Close" variant="ghost" onClick={onClose} />
            <Button
              label="Print Thermal"
              variant="primary"
              icon={<Icon icon={Printer} size="sm" />}
              onClick={() => window.print()}
            />
          </HStack>
        </LayoutFooter>
      </Layout>
    </Dialog>
  );
}
