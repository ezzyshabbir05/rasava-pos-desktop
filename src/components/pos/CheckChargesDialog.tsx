import { useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Divider } from '@astryxdesign/core/Divider';
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { formatINR, type EstimatePreview } from '../../lib/pos-types.ts';

export type CheckChargeAction =
  | { action: 'toggle_outlet_charge'; charge_id: string; applied: boolean; reason?: string }
  | { action: 'set_packing_waived'; waived: boolean; reason?: string }
  | { action: 'add_manual_charge'; label: string; amount_minor: number; is_taxable: boolean; is_voluntary: boolean }
  | { action: 'remove_manual_charge'; charge_id: string; reason: string };

export function CheckChargesDialog({
  isOpen,
  estimate,
  canWaive,
  isBusy,
  onClose,
  onApply,
}: {
  isOpen: boolean;
  estimate: EstimatePreview | null;
  canWaive: boolean;
  isBusy: boolean;
  onClose: () => void;
  onApply: (payload: CheckChargeAction) => void;
}) {
  const [waiveReason, setWaiveReason] = useState('');
  const [manualLabel, setManualLabel] = useState('');
  const [manualAmountRs, setManualAmountRs] = useState('');
  const [manualTaxable, setManualTaxable] = useState(false);
  const [manualVoluntary, setManualVoluntary] = useState(false);

  const packingLine = estimate?.charges_breakdown.find((c) => c.kind === 'PACKING') ?? null;
  const manualLines = (estimate?.charges_breakdown ?? []).filter((c) => c.kind === 'MANUAL' && !c.waived);
  const templates = estimate?.available_charges ?? [];

  function requireReasonText(fallbackLabel: string): string {
    return waiveReason.trim() || fallbackLabel;
  }

  function handleAddManual() {
    const label = manualLabel.trim();
    const minor = Math.round((Number(manualAmountRs) || 0) * 100);
    if (!label || minor <= 0) return;
    onApply({
      action: 'add_manual_charge',
      label,
      amount_minor: minor,
      is_taxable: manualVoluntary ? false : manualTaxable,
      is_voluntary: manualVoluntary,
    });
    setManualLabel('');
    setManualAmountRs('');
    setManualTaxable(false);
    setManualVoluntary(false);
  }

  return (
    <Dialog isOpen={isOpen} onOpenChange={(o) => !o && onClose()} width={480} purpose="form">
      <Layout
        header={
          <DialogHeader
            title="Check Charges"
            subtitle="Configure optional, packing, or custom charges before issuing the Tax Invoice."
            onOpenChange={(o) => !o && onClose()}
          />
        }
        content={
          <LayoutContent>
            <VStack gap={3}>
              {!canWaive && (
                <Banner
                  status="info"
                  title="Waiving or removing charges needs approval"
                  description="Adding charges is allowed; removing or waiving charges will prompt for manager PIN (pos.waive_charge)."
                />
              )}

              <TextInput
                label="Reason for waiving / removing a charge"
                placeholder="e.g. Guest request"
                value={waiveReason}
                onChange={(v) => setWaiveReason(v)}
              />

              {packingLine && (
                <Card variant="muted" padding={3}>
                  <HStack justify="between" vAlign="center" gap={2}>
                    <VStack gap={0.5}>
                      <HStack gap={1.5} vAlign="center">
                        <Text weight="semibold" size="sm">{packingLine.label}</Text>
                        <Badge label="Taxable" variant="neutral" />
                        {packingLine.waived && <Badge label="Waived" variant="warning" />}
                      </HStack>
                      <Text type="supporting" size="xsm" color="secondary" hasTabularNumbers>
                        {formatINR(packingLine.amount_minor)}
                        {packingLine.tax_minor > 0 ? ` · GST ${formatINR(packingLine.tax_minor)}` : ''}
                      </Text>
                    </VStack>
                    <Button
                      label={packingLine.waived ? 'Restore' : 'Waive'}
                      variant="secondary"
                      size="sm"
                      isDisabled={isBusy}
                      onClick={() =>
                        onApply({
                          action: 'set_packing_waived',
                          waived: !packingLine.waived,
                          reason: !packingLine.waived ? requireReasonText('Guest request') : undefined,
                        })
                      }
                    />
                  </HStack>
                </Card>
              )}

              {templates.length > 0 && (
                <VStack gap={2}>
                  <Text type="label" size="xsm" color="secondary" weight="semibold">
                    Configured Outlet Charges
                  </Text>
                  {templates.map((tpl) => (
                    <Card key={tpl.id} variant="muted" padding={3}>
                      <HStack justify="between" vAlign="center" gap={2}>
                        <VStack gap={0.5}>
                          <HStack gap={1.5} vAlign="center" wrap="wrap">
                            <Text weight="semibold" size="sm">{tpl.label}</Text>
                            {tpl.is_voluntary && <Badge label="Optional" variant="info" />}
                            {tpl.is_taxable && <Badge label="Taxable" variant="neutral" />}
                          </HStack>
                          <Text type="supporting" size="xsm" color="secondary" hasTabularNumbers>
                            {tpl.rate_type === 'PERCENT_BPS'
                              ? `${(tpl.rate_value / 100).toFixed(2)}%`
                              : formatINR(tpl.rate_value)}
                            {` · ${formatINR(tpl.computed_amount_minor)}`}
                          </Text>
                        </VStack>
                        <Button
                          label={tpl.applied ? 'Remove' : 'Add'}
                          variant={tpl.applied ? 'secondary' : 'primary'}
                          size="sm"
                          isDisabled={isBusy}
                          onClick={() =>
                            onApply({
                              action: 'toggle_outlet_charge',
                              charge_id: tpl.id,
                              applied: !tpl.applied,
                              reason: tpl.applied ? requireReasonText('Guest request') : undefined,
                            })
                          }
                        />
                      </HStack>
                    </Card>
                  ))}
                </VStack>
              )}

              {manualLines.length > 0 && (
                <VStack gap={2}>
                  <Text type="label" size="xsm" color="secondary" weight="semibold">
                    Added Custom Charges
                  </Text>
                  {manualLines.map((ln, idx) => (
                    <Card key={`${ln.charge_id ?? idx}`} variant="muted" padding={3}>
                      <HStack justify="between" vAlign="center" gap={2}>
                        <VStack gap={0.5}>
                          <HStack gap={1.5} vAlign="center">
                            <Text weight="semibold" size="sm">{ln.label}</Text>
                            {ln.is_voluntary && <Badge label="Optional" variant="info" />}
                            {ln.is_taxable && <Badge label="Taxable" variant="neutral" />}
                          </HStack>
                          <Text type="supporting" size="xsm" color="secondary" hasTabularNumbers>
                            {formatINR(ln.amount_minor)}
                          </Text>
                        </VStack>
                        <Button
                          label="Remove"
                          variant="secondary"
                          size="sm"
                          isDisabled={isBusy || !ln.charge_id}
                          onClick={() =>
                            ln.charge_id &&
                            onApply({
                              action: 'remove_manual_charge',
                              charge_id: ln.charge_id,
                              reason: requireReasonText('Guest request'),
                            })
                          }
                        />
                      </HStack>
                    </Card>
                  ))}
                </VStack>
              )}

              <Divider />
              <VStack gap={2}>
                <Text type="label" size="xsm" color="secondary" weight="semibold">
                  Add Custom Charge
                </Text>
                <HStack gap={2} width="100%">
                  <TextInput
                    label="Label"
                    placeholder="e.g. Delivery Handling"
                    value={manualLabel}
                    onChange={(v) => setManualLabel(v)}
                  />
                  <TextInput
                    label="Amount (₹)"
                    placeholder="0.00"
                    value={manualAmountRs}
                    onChange={(v) => setManualAmountRs(v)}
                  />
                </HStack>
                <HStack gap={3} vAlign="center" wrap="wrap">
                  <CheckboxInput
                    label="Optional (non-taxable)"
                    value={manualVoluntary}
                    onChange={(checked) => {
                      setManualVoluntary(checked);
                      if (checked) setManualTaxable(false);
                    }}
                  />
                  {!manualVoluntary && (
                    <CheckboxInput
                      label="Taxable (GST at principal rate)"
                      value={manualTaxable}
                      onChange={(checked) => setManualTaxable(checked)}
                    />
                  )}
                </HStack>
                <HStack hAlign="end">
                  <Button
                    label="Add Charge"
                    variant="secondary"
                    size="sm"
                    isDisabled={isBusy || !manualLabel.trim() || !(Number(manualAmountRs) > 0)}
                    onClick={handleAddManual}
                  />
                </HStack>
              </VStack>
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack hAlign="end" gap={2}>
              <Button label="Done" variant="primary" onClick={onClose} />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
