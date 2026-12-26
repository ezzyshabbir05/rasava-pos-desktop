import { useState } from 'react';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { formatINR } from '../../lib/pos-types.ts';

function BreakdownRow({ label, value }: { label: string; value: string }) {
  return (
    <HStack justify="between" vAlign="center" width="100%">
      <Text type="supporting" size="xsm" color="secondary">
        {label}
      </Text>
      <Text type="body" size="xsm" hasTabularNumbers>
        {value}
      </Text>
    </HStack>
  );
}

export function BillBreakdownSection({
  subtotalMinor,
  discountMinor,
  chargesMinor,
  taxMinor = 0,
}: {
  subtotalMinor: number;
  discountMinor: number;
  chargesMinor: number;
  taxMinor?: number;
}) {
  const [isOpen, setIsOpen] = useState(false);

  const collapsedSummary = [
    discountMinor > 0 ? `-${formatINR(discountMinor)} disc` : '',
    chargesMinor > 0 ? `+${formatINR(chargesMinor)} chg` : '',
    taxMinor > 0 ? `+${formatINR(taxMinor)} tax` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <VStack gap={0} width="100%">
      <HStack
        justify="between"
        vAlign="center"
        width="100%"
        paddingInline={3}
        paddingBlock={1.5}
        style={{
          backgroundColor: 'var(--color-background-muted)',
          borderBottom: '1px solid var(--color-border)',
          cursor: 'pointer',
        }}
        onClick={() => setIsOpen((v) => !v)}
      >
        <Text type="label" size="xsm" color="secondary" weight="semibold">
          Charges &amp; Discount
        </Text>
        <HStack gap={1.5} vAlign="center">
          {!isOpen && collapsedSummary && (
            <Text type="supporting" size="xsm" color="secondary" maxLines={1}>
              {collapsedSummary}
            </Text>
          )}
          <Icon icon={isOpen ? ChevronDown : ChevronUp} size="xsm" color="secondary" />
        </HStack>
      </HStack>

      {isOpen && (
        <VStack
          gap={1}
          width="100%"
          paddingInline={3}
          paddingBlock={2}
          style={{ borderBottom: '1px solid var(--color-border)' }}
        >
          <BreakdownRow label="Subtotal" value={formatINR(subtotalMinor)} />
          {discountMinor > 0 && (
            <BreakdownRow label="Order Discount" value={`-${formatINR(discountMinor)}`} />
          )}
          {chargesMinor > 0 && (
            <BreakdownRow label="Service Charge" value={formatINR(chargesMinor)} />
          )}
          {taxMinor > 0 && (
            <BreakdownRow label="Taxes (GST)" value={formatINR(taxMinor)} />
          )}
        </VStack>
      )}
    </VStack>
  );
}
