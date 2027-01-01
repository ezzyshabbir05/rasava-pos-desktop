import { useEffect, useMemo, useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Divider } from '@astryxdesign/core/Divider';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from '@astryxdesign/core/Layout';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { CreditCard, Plus, Trash2 } from '../icons.tsx';
import { formatINR, type CustomerDto, type EstimatePreview, type InvoiceRecord } from '../../lib/pos-types.ts';

const METHODS = [
  { value: 'CASH', label: 'Cash' },
  { value: 'UPI', label: 'UPI / QR' },
  { value: 'CARD', label: 'Card / EDC' },
  { value: 'CREDIT', label: 'Credit Account' },
];

interface SplitTender {
  id: string;
  tenderType: string;
  amountRs: number;
  pspRef: string;
}

export function SettlePaymentDialog({
  invoice,
  estimate,
  customers,
  paymentMethods,
  defaultCustomerId,
  isSettling = false,
  onClose,
  onConfirm,
}: {
  invoice: InvoiceRecord | null;
  estimate?: EstimatePreview | null;
  customers: CustomerDto[];
  paymentMethods?: Array<{
    code: string;
    name: string;
    is_credit_account: boolean;
    requires_reference: boolean;
    requires_customer: boolean;
    is_active: boolean;
  }>;
  defaultCustomerId?: string | null;
  isSettling?: boolean;
  onClose: () => void;
  onConfirm: (payload: {
    customer_id?: string | null;
    supply_type: 'B2C' | 'B2B';
    buyer_gstin?: string | null;
    tenders: Array<{
      tender_type: string;
      amount_minor: number;
      tendered_minor?: number;
      tip_minor: number;
      psp_ref?: string;
      customer_id?: string | null;
    }>;
  }) => void;
}) {
  const [mode, setMode] = useState<'single' | 'split'>('single');
  const [method, setMethod] = useState('CASH');
  const [pspRef, setPspRef] = useState('');
  const [cashTenderedRs, setCashTenderedRs] = useState<number | undefined>(undefined);
  const [customerId, setCustomerId] = useState<string>('');
  const [isB2b, setIsB2b] = useState(false);
  const [buyerGstin, setBuyerGstin] = useState('');
  const [splits, setSplits] = useState<SplitTender[]>([]);

  const isOpen = Boolean(invoice || estimate);
  const dueMinor = invoice
    ? Math.max(0, invoice.grand_total_minor - invoice.paid_minor)
    : estimate
      ? Math.max(0, estimate.grand_total_minor)
      : 0;
  const dueRs = Number((dueMinor / 100).toFixed(2));

  const targetKey = invoice?.id ?? (estimate ? `est:${estimate.order_id}` : null);
  useEffect(() => {
    if (!isOpen) return;
    setMode('single');
    setMethod('CASH');
    setPspRef('');
    setCashTenderedRs(undefined);
    setCustomerId(invoice?.customer_id || defaultCustomerId || '');
    setIsB2b(invoice?.supply_type === 'B2B');
    setBuyerGstin(invoice?.buyer_gstin || '');
    const half = Math.round(dueMinor / 2) / 100;
    const rest = Number(((dueMinor - Math.round(dueMinor / 2)) / 100).toFixed(2));
    setSplits([
      { id: 's1', tenderType: 'CASH', amountRs: half, pspRef: '' },
      { id: 's2', tenderType: 'UPI', amountRs: rest, pspRef: '' },
    ]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey]);

  const selectedCustomer = useMemo(
    () => customers.find((c) => c.id === customerId) ?? null,
    [customerId, customers],
  );

  const creditMinor = useMemo(() => {
    if (mode === 'single') return method === 'CREDIT' ? dueMinor : 0;
    return splits.reduce((sum, s) => (s.tenderType === 'CREDIT' ? sum + Math.round((s.amountRs || 0) * 100) : sum), 0);
  }, [dueMinor, method, mode, splits]);

  const creditError = useMemo(() => {
    if (creditMinor <= 0) return null;
    if (!selectedCustomer) return 'Select a customer for Credit Account.';
    if (selectedCustomer.is_blocked) return `${selectedCustomer.display_name} is blocked from credit.`;
    if (!selectedCustomer.is_credit_allowed) return `Credit is disabled for ${selectedCustomer.display_name}.`;
    if (
      selectedCustomer.credit_limit_minor > 0 &&
      selectedCustomer.credit_balance_minor + creditMinor > selectedCustomer.credit_limit_minor
    ) {
      return `Exceeds credit limit (${formatINR(selectedCustomer.credit_limit_minor)}).`;
    }
    return null;
  }, [creditMinor, selectedCustomer]);

  const splitSumMinor = splits.reduce((sum, s) => sum + Math.round((s.amountRs || 0) * 100), 0);
  const splitRemainingMinor = dueMinor - splitSumMinor;
  const splitValid =
    mode !== 'split' ||
    (splits.length >= 2 &&
      splits.every((s) => Math.round((s.amountRs || 0) * 100) > 0) &&
      splitRemainingMinor === 0);
  const cashUnderpaid =
    mode === 'single' &&
    method === 'CASH' &&
    cashTenderedRs !== undefined &&
    Math.round(cashTenderedRs * 100) < dueMinor;
  const cashChangeMinor =
    mode === 'single' && method === 'CASH' && cashTenderedRs !== undefined
      ? Math.max(0, Math.round(cashTenderedRs * 100) - dueMinor)
      : 0;

  const availableMethods = useMemo(() => {
    const active = (paymentMethods ?? []).filter((m) => m.is_active);
    if (active.length > 0) {
      return active.map((m) => ({
        value: m.code.toUpperCase(),
        label: m.name,
        requiresReference: m.requires_reference,
      }));
    }
    return METHODS.map((m) => ({
      ...m,
      requiresReference: m.value === 'UPI' || m.value === 'CARD',
    }));
  }, [paymentMethods]);

  if (!invoice && !estimate) return null;

  const activeMethodMeta = availableMethods.find((m) => m.value === method);

  const refValid =
    mode === 'single'
      ? !activeMethodMeta?.requiresReference || pspRef.trim().length > 0
      : splits.every((s) => {
          const meta = availableMethods.find((m) => m.value === s.tenderType);
          return !meta?.requiresReference || s.pspRef.trim().length > 0;
        });

  return (
    <Dialog isOpen={isOpen} onOpenChange={(o) => !o && onClose()} width={500} purpose="form">
      <Layout
        header={
          <DialogHeader
            title={invoice ? `Settle ${invoice.invoice_number}` : `Settle ${estimate!.order_number}`}
            subtitle={
              invoice
                ? `Balance due: ${formatINR(dueMinor)}`
                : `Issues Tax Invoice on confirm · Due ${formatINR(dueMinor)}`
            }
            onOpenChange={(o) => !o && onClose()}
          />
        }
        content={
          <LayoutContent>
          <VStack gap={4}>
            <Card variant="muted" padding={3}>
              <HStack justify="between" vAlign="center">
                <Text weight="semibold">Amount Due</Text>
                <Text weight="bold" size="lg">{formatINR(dueMinor)}</Text>
              </HStack>
            </Card>

            <SegmentedControl label="Payment mode" value={mode} onChange={(v) => setMode(v as 'single' | 'split')}>
              <SegmentedControlItem label="Single Tender" value="single" />
              <SegmentedControlItem label="Split Tenders" value="split" />
            </SegmentedControl>

            {mode === 'single' ? (
              <VStack gap={3}>
                <HStack gap={1.5} wrap="wrap">
                  {availableMethods.map((m) => (
                    <Button
                      key={m.value}
                      label={m.label}
                      size="sm"
                      variant={method === m.value ? 'primary' : 'secondary'}
                      onClick={() => setMethod(m.value)}
                    />
                  ))}
                </HStack>
                {method === 'CASH' && (
                  <HStack gap={3} vAlign="end">
                    <NumberInput
                      label="Cash Received (₹)"
                      value={cashTenderedRs}
                      onChange={setCashTenderedRs}
                      min={0}
                      placeholder={String(dueRs)}
                    />
                    {cashChangeMinor > 0 && (
                      <Text size="sm" weight="semibold" hasTabularNumbers>
                        Change: {formatINR(cashChangeMinor)}
                      </Text>
                    )}
                  </HStack>
                )}
                {method !== 'CASH' && method !== 'CREDIT' && (
                  <TextInput
                    label="Reference / UTR / Last 4"
                    isOptional={!activeMethodMeta?.requiresReference}
                    isRequired={Boolean(activeMethodMeta?.requiresReference)}
                    value={pspRef}
                    onChange={setPspRef}
                    width="100%"
                  />
                )}
              </VStack>
            ) : (
              <VStack gap={2}>
                <HStack justify="between" vAlign="center" wrap="wrap" gap={2}>
                  <Text type="supporting" size="xsm" color="secondary" weight="semibold">
                    Split equally on this invoice
                  </Text>
                  <HStack gap={1}>
                    {[2, 3, 4].map((n) => (
                      <Button
                        key={n}
                        label={`${n}-way`}
                        size="sm"
                        variant={splits.length === n ? 'secondary' : 'ghost'}
                        onClick={() => {
                          const base = Math.floor(dueMinor / n);
                          const defaultTypes = ['CASH', 'UPI', 'CARD', 'CASH'];
                          const next: SplitTender[] = Array.from({ length: n }, (_, idx) => {
                            const amtMinor = idx === n - 1 ? dueMinor - base * (n - 1) : base;
                            const fallback = defaultTypes[idx % defaultTypes.length]!;
                            const chosen = availableMethods.some((m) => m.value === fallback)
                              ? fallback
                              : (availableMethods[0]?.value ?? 'CASH');
                            return {
                              id: `eq-${n}-${idx}-${Date.now()}`,
                              tenderType: splits[idx]?.tenderType || chosen,
                              amountRs: Number((amtMinor / 100).toFixed(2)),
                              pspRef: splits[idx]?.pspRef || '',
                            };
                          });
                          setSplits(next);
                        }}
                      />
                    ))}
                  </HStack>
                </HStack>
                {splits.map((s) => (
                  <HStack key={s.id} gap={2} vAlign="end">
                    <Selector
                      label="Mode"
                      options={availableMethods}
                      value={s.tenderType}
                      onChange={(v) =>
                        v && setSplits(splits.map((x) => (x.id === s.id ? { ...x, tenderType: v } : x)))
                      }
                    />
                    <NumberInput
                      label="Amount (₹)"
                      value={s.amountRs}
                      onChange={(v) =>
                        setSplits(splits.map((x) => (x.id === s.id ? { ...x, amountRs: v ?? 0 } : x)))
                      }
                      min={0}
                    />
                    <TextInput
                      label="Ref"
                      isOptional
                      value={s.pspRef}
                      onChange={(v) =>
                        setSplits(splits.map((x) => (x.id === s.id ? { ...x, pspRef: v } : x)))
                      }
                    />
                    {splits.length > 2 && (
                      <IconButton
                        icon={<Icon icon={Trash2} size="sm" />}
                        label="Remove"
                        variant="ghost"
                        size="sm"
                        onClick={() => setSplits(splits.filter((x) => x.id !== s.id))}
                      />
                    )}
                  </HStack>
                ))}
                <HStack justify="between" vAlign="center">
                  <Button
                    label="Add Tender"
                    size="sm"
                    variant="secondary"
                    icon={<Icon icon={Plus} size="sm" />}
                    onClick={() =>
                      setSplits([...splits, { id: `s-${Date.now()}`, tenderType: 'CASH', amountRs: 0, pspRef: '' }])
                    }
                  />
                  <Text size="sm" weight="semibold">
                    {splitRemainingMinor === 0
                      ? 'Balanced'
                      : `Remaining: ${formatINR(splitRemainingMinor)}`}
                  </Text>
                </HStack>
              </VStack>
            )}

            {creditMinor > 0 && (
              <VStack gap={2}>
                <Selector
                  label="House Credit Guest"
                  options={[
                    { value: '', label: 'Select customer...' },
                    ...customers.map((c) => ({
                      value: c.id,
                      label: `${c.display_name} (${c.phone}) · Bal ${formatINR(c.credit_balance_minor)}`,
                    })),
                  ]}
                  value={customerId}
                  onChange={(v) => setCustomerId(v || '')}
                />
                {creditError && <Banner status="error" title="Credit Check Failed" description={creditError} />}
              </VStack>
            )}

            <Divider />
            <CheckboxInput label="B2B GST Invoice (add buyer GSTIN)" value={isB2b} onChange={setIsB2b} />
            {isB2b && (
              <TextInput
                label="Buyer GSTIN"
                value={buyerGstin}
                onChange={(v) => setBuyerGstin(v.toUpperCase())}
                placeholder="29ABCDE1234F1Z5"
                width="100%"
              />
            )}
          </VStack>
        </LayoutContent>
        }
        footer={
        <LayoutFooter>
          <HStack gap={2} hAlign="end">
            <Button label="Cancel" variant="secondary" onClick={onClose} />
            <Button
              label={`Confirm ${formatINR(dueMinor)}`}
              variant="primary"
              icon={<Icon icon={CreditCard} size="sm" />}
              isLoading={isSettling}
              isDisabled={!splitValid || Boolean(creditError) || cashUnderpaid || !refValid}
              onClick={() =>
                onConfirm({
                  customer_id: customerId || null,
                  supply_type: isB2b ? 'B2B' : 'B2C',
                  buyer_gstin: isB2b ? buyerGstin.trim().toUpperCase() || null : null,
                  tenders:
                    mode === 'single'
                      ? [
                          {
                            tender_type: method,
                            amount_minor: dueMinor,
                            tendered_minor:
                              method === 'CASH' && cashTenderedRs !== undefined
                                ? Math.round(cashTenderedRs * 100)
                                : undefined,
                            tip_minor: 0,
                            psp_ref: pspRef.trim() || undefined,
                            customer_id: method === 'CREDIT' ? customerId || null : null,
                          },
                        ]
                      : splits.map((s) => ({
                          tender_type: s.tenderType,
                          amount_minor: Math.round((s.amountRs || 0) * 100),
                          tip_minor: 0,
                          psp_ref: s.pspRef.trim() || undefined,
                          customer_id: s.tenderType === 'CREDIT' ? customerId || null : null,
                        })),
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
