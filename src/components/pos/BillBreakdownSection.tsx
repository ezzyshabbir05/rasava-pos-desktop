import { useState } from 'react';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Section } from '@astryxdesign/core/Section';
import { Text } from '@astryxdesign/core/Text';
import { formatINR, type ChargeBreakdownItem } from '../../lib/pos-types.ts';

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
  chargesBreakdown = [],
  estimatedPackingMinor = 0,
  taxMinor = 0,
  roundOffMinor = 0,
}: {
  subtotalMinor: number;
  discountMinor: number;
  chargesMinor: number;
  chargesBreakdown?: ChargeBreakdownItem[];
  estimatedPackingMinor?: number;
  taxMinor?: number;
  roundOffMinor?: number;
}) {
  const [isOpen, setIsOpen] = useState(false);

  const activeCharges = chargesBreakdown.filter((c) => !c.waived && c.amount_minor > 0);
  const collapsedSummary = [
    discountMinor > 0 ? `-${formatINR(discountMinor)} disc` : '',
    chargesMinor > 0 ? `+${formatINR(chargesMinor)} chg` : '',
    activeCharges.length === 0 && estimatedPackingMinor > 0
      ? `+${formatINR(estimatedPackingMinor)} pack (est.)`
      : '',
    taxMinor > 0 ? `+${formatINR(taxMinor)} tax` : '',
    roundOffMinor !== 0 ? `${roundOffMinor > 0 ? '+' : ''}${formatINR(roundOffMinor)} rnd` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <Section variant="muted" paddingInline={3} paddingBlock={1.5} dividers={['bottom']}>
      <Collapsible
        isOpen={isOpen}
        onOpenChange={setIsOpen}
        trigger={
          <HStack justify="between" vAlign="center" width="100%" gap={2}>
            <Text type="label" size="xsm" color="secondary" weight="semibold">
              Charges &amp; Discount
            </Text>
            {!isOpen && collapsedSummary && (
              <Text type="supporting" size="xsm" color="secondary" maxLines={1}>
                {collapsedSummary}
              </Text>
            )}
          </HStack>
        }
      >
        <VStack gap={1} width="100%" paddingBlockStart={2} paddingBlockEnd={1}>
          <BreakdownRow label="Subtotal" value={formatINR(subtotalMinor)} />
          {discountMinor > 0 && (
            <BreakdownRow label="Order Discount" value={`-${formatINR(discountMinor)}`} />
          )}
          {activeCharges.length > 0 ? (
            activeCharges.map((c, idx) => (
              <BreakdownRow
                key={`${c.charge_id ?? c.kind}-${idx}`}
                label={c.is_voluntary ? `${c.label} (Optional)` : c.label}
                value={formatINR(c.amount_minor)}
              />
            ))
          ) : (
            <>
              {chargesMinor > 0 && (
                <BreakdownRow label="Additional Charges" value={formatINR(chargesMinor)} />
              )}
              {estimatedPackingMinor > 0 && (
                <BreakdownRow label="Packing Charge (est.)" value={formatINR(estimatedPackingMinor)} />
              )}
            </>
          )}
          {taxMinor > 0 && (
            <BreakdownRow label="Taxes (GST)" value={formatINR(taxMinor)} />
          )}
          {roundOffMinor !== 0 && (
            <BreakdownRow label="Round Off" value={`${roundOffMinor > 0 ? '+' : ''}${formatINR(roundOffMinor)}`} />
          )}
        </VStack>
      </Collapsible>
    </Section>
  );
}
