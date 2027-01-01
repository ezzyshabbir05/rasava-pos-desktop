import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Divider } from '@astryxdesign/core/Divider';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Section } from '@astryxdesign/core/Section';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { paginateData, pixel, proportional, Table, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Token } from '@astryxdesign/core/Token';
import { useToast } from '@astryxdesign/core/Toast';
import { Calculator, FileCheck2, Printer } from './icons.tsx';
import { formatUnixDateTimeIST } from '../lib/format.ts';
import { formatINR } from '../lib/pos-types.ts';
import { TablePagination } from './ui/TablePagination.tsx';

interface OpenShiftDto {
  id: string;
  opened_by_name: string;
  opening_cash_minor: number;
  cash_events: Array<{ id: string; kind: string; amount_minor: number; reason: string; created_at: number }>;
  net_cash_events_minor: number;
  cash_sales_minor: number;
  expected_cash_minor: number;
  bill_count: number;
  total_sales_minor: number;
  tax_total_minor: number;
  discount_total_minor: number;
  tender_breakdown: Record<string, number>;
  opened_at: number;
}

interface DayEndReportDto extends Record<string, unknown> {
  id: string;
  business_date: string;
  bill_count: number;
  bill_seq_min: string | null;
  bill_seq_max: string | null;
  grand_total_sum_minor: number;
  tax_total_minor: number;
  discount_total_minor: number;
  expected_cash_minor: number;
  counted_cash_minor: number;
  variance_minor: number;
  closed_by_name: string;
  created_at: number;
}

const DENOMINATIONS = [500, 200, 100, 50, 20, 10, 5, 2, 1];

export function ReportsPage({ actorName, onChanged }: { actorName: string; onChanged: () => void }) {
  const toast = useToast();
  const electron = window.rasavaElectron;
  const [tab, setTab] = useState<'shift' | 'dayend'>('shift');
  const [openShift, setOpenShift] = useState<OpenShiftDto | null>(null);
  const [zReports, setZReports] = useState<DayEndReportDto[]>([]);

  const [openingFloatRs, setOpeningFloatRs] = useState(1000);
  const [evKind, setEvKind] = useState<'IN' | 'OUT'>('OUT');
  const [evAmountRs, setEvAmountRs] = useState(0);
  const [evReason, setEvReason] = useState('');
  const [countedCloseRs, setCountedCloseRs] = useState(0);

  const [denoms, setDenoms] = useState<Record<string, number>>({});
  const [confirmDayEnd, setConfirmDayEnd] = useState(false);
  const [zPage, setZPage] = useState(1);
  const [zPageSize, setZPageSize] = useState(10);

  const load = useCallback(async () => {
    if (!electron) return;
    const [sRes, zRes] = await Promise.all([
      electron.bridge<{ open_shift: OpenShiftDto | null }>('/local/shifts/current'),
      electron.bridge<{ reports: DayEndReportDto[] }>('/local/day-end'),
    ]);
    if (sRes.ok && sRes.data) {
      setOpenShift(sRes.data.open_shift);
      // Blind close: intentionally do NOT pre-fill counted cash with expected_cash_minor.
    }
    if (zRes.ok && zRes.data) setZReports(zRes.data.reports);
  }, [electron]);

  useEffect(() => {
    void load();
  }, [load]);

  const countedDenomRs = DENOMINATIONS.reduce((sum, d) => sum + d * (denoms[String(d)] || 0), 0);

  async function handleOpenShift(e: FormEvent) {
    e.preventDefault();
    if (!electron) return;
    const res = await electron.bridge('/local/shifts/open', {
      method: 'POST',
      body: { opening_cash_minor: Math.round((openingFloatRs || 0) * 100), actor_name: actorName },
    });
    if (!res.ok) {
      toast({ type: 'error', body: res.error?.message || 'Failed to open shift' });
      return;
    }
    toast({ type: 'info', body: 'Cash shift opened.' });
    await load();
    onChanged();
  }

  async function handleCashEvent(e: FormEvent) {
    e.preventDefault();
    if (!electron || evAmountRs <= 0) return;
    const res = await electron.bridge('/local/shifts/cash-event', {
      method: 'POST',
      body: { kind: evKind, amount_minor: Math.round(evAmountRs * 100), reason: evReason.trim(), actor_name: actorName },
    });
    if (!res.ok) {
      toast({ type: 'error', body: res.error?.message || 'Failed to record cash event' });
      return;
    }
    setEvAmountRs(0);
    setEvReason('');
    toast({ type: 'info', body: `Recorded Cash ${evKind}.` });
    await load();
  }

  async function handleCloseShift() {
    if (!electron) return;
    const res = await electron.bridge<{ variance_minor: number }>('/local/shifts/close', {
      method: 'POST',
      body: { counted_cash_minor: Math.round((countedCloseRs || 0) * 100), actor_name: actorName },
    });
    if (!res.ok) {
      toast({ type: 'error', body: res.error?.message || 'Close failed' });
      return;
    }
    toast({
      type: 'info',
      body: `Shift closed. Variance: ${formatINR(res.data?.variance_minor ?? 0)}`,
    });
    await load();
    onChanged();
  }

  async function handleRunDayEnd() {
    if (!electron) return;
    const res = await electron.bridge<DayEndReportDto>('/local/day-end', {
      method: 'POST',
      body: {
        cash_denominations: denoms,
        counted_cash_minor: Math.round(countedDenomRs * 100),
        actor_name: actorName,
      },
    });
    if (!res.ok || !res.data) {
      toast({ type: 'error', body: res.error?.message || 'Fiscal Day-Close failed' });
      return;
    }
    setDenoms({});
    toast({ type: 'info', body: `Fiscal Day-Close sealed, print queued & syncing (${res.data.bill_count} invoices).` });
    await load();
    onChanged();
  }

  const zColumns: TableColumn<DayEndReportDto>[] = [
    { key: 'business_date', header: 'Date', width: pixel(120), renderCell: (z) => <Text weight="semibold">{z.business_date}</Text> },
    {
      key: 'bill_count',
      header: 'Checksum',
      width: proportional(1.4, { minWidth: 200 }),
      renderCell: (z) => (
        <VStack gap={0.5}>
          <Text size="sm" weight="medium">{z.bill_count} bills · {formatINR(z.grand_total_sum_minor)}</Text>
          <Text type="code" size="sm">{z.bill_seq_min || '—'} → {z.bill_seq_max || '—'}</Text>
        </VStack>
      ),
    },
    {
      key: 'variance_minor',
      header: 'Cash Variance',
      width: pixel(140),
      renderCell: (z) => (
        <Token
          label={formatINR(z.variance_minor)}
          color={z.variance_minor === 0 ? 'green' : z.variance_minor < 0 ? 'red' : 'yellow'}
          size="sm"
        />
      ),
    },
    { key: 'closed_by_name', header: 'Closed By', width: pixel(130), renderCell: (z) => <Text size="sm">{z.closed_by_name}</Text> },
  ];

  return (
    <VStack gap={4}>
      <SegmentedControl label="Report mode" value={tab} onChange={(v) => setTab(v as 'shift' | 'dayend')}>
        <SegmentedControlItem label="Cash Shift (X-Report)" value="shift" />
        <SegmentedControlItem label={`Fiscal Day-Close (${zReports.length})`} value="dayend" />
      </SegmentedControl>

      {tab === 'shift' ? (
        !openShift ? (
          <Card padding={5} maxWidth={460}>
            <form onSubmit={handleOpenShift}>
              <VStack gap={3}>
                <Heading level={4}>Open Cash Shift</Heading>
                <Text size="sm" color="secondary">Enter the opening cash float in the drawer to track sales and variances.</Text>
                <NumberInput label="Opening Float (₹)" value={openingFloatRs} onChange={(v) => setOpeningFloatRs(v ?? 0)} min={0} />
                <Button type="submit" label="Open Shift" variant="primary" />
              </VStack>
            </form>
          </Card>
        ) : (
          <Grid columns={{ minWidth: 300, max: 2, repeat: 'fit' }} gap={4}>
            <Card padding={5}>
              <VStack gap={3}>
                <HStack justify="between" vAlign="center">
                  <Heading level={4}>Current Shift</Heading>
                  <Badge label="SHIFT OPEN" variant="success" />
                </HStack>
                <MetadataList columns="single">
                  <MetadataListItem label="Opened">{formatUnixDateTimeIST(openShift.opened_at)} by {openShift.opened_by_name}</MetadataListItem>
                  <MetadataListItem label="Opening Float">{formatINR(openShift.opening_cash_minor)}</MetadataListItem>
                  <MetadataListItem label="Cash Sales">{formatINR(openShift.cash_sales_minor)}</MetadataListItem>
                  <MetadataListItem label="Net Petty Cash">{formatINR(openShift.net_cash_events_minor)}</MetadataListItem>
                  <MetadataListItem label="Expected Drawer Cash">
                    <Text size="sm" color="secondary">Hidden for blind close count</Text>
                  </MetadataListItem>
                  <MetadataListItem label="Total Bills / Sales">{openShift.bill_count} bills · {formatINR(openShift.total_sales_minor)}</MetadataListItem>
                </MetadataList>
                <Divider />
                <HStack gap={2} vAlign="end">
                  <NumberInput label="Counted Cash (₹)" value={countedCloseRs} onChange={(v) => setCountedCloseRs(v ?? 0)} min={0} />
                  <Button label="Close Shift" variant="destructive" clickAction={handleCloseShift} />
                </HStack>
              </VStack>
            </Card>

            <Card padding={5}>
              <VStack gap={3}>
                <Heading level={4}>Petty Cash In / Out</Heading>
                <form onSubmit={handleCashEvent}>
                  <VStack gap={2}>
                    <SegmentedControl label="Direction" value={evKind} onChange={(v) => setEvKind(v as 'IN' | 'OUT')}>
                      <SegmentedControlItem label="Cash In" value="IN" />
                      <SegmentedControlItem label="Cash Out" value="OUT" />
                    </SegmentedControl>
                    <NumberInput label="Amount (₹)" value={evAmountRs} onChange={(v) => setEvAmountRs(v ?? 0)} min={0} />
                    <TextInput label="Reason" isRequired placeholder="e.g. Milk / Vegetables / Float top-up" value={evReason} onChange={setEvReason} />
                    <Button type="submit" label="Record Entry" variant="secondary" isDisabled={evAmountRs <= 0} />
                  </VStack>
                </form>
                {openShift.cash_events.length > 0 && (
                  <>
                    <Divider />
                    {openShift.cash_events.map((ev) => (
                      <HStack key={ev.id} justify="between">
                        <Text size="sm">{ev.reason}</Text>
                        <Token label={`${ev.kind === 'OUT' ? '-' : '+'}${formatINR(ev.amount_minor)}`} color={ev.kind === 'OUT' ? 'red' : 'green'} size="sm" />
                      </HStack>
                    ))}
                  </>
                )}
              </VStack>
            </Card>
          </Grid>
        )
      ) : (
        <VStack gap={4}>
          <Card padding={5}>
            <VStack gap={3}>
              <HStack gap={2} vAlign="center">
                <Icon icon={Calculator} />
                <Heading level={4}>Cash Denomination Count</Heading>
              </HStack>
              <Grid columns={{ minWidth: 120, max: 5, repeat: 'fill' }} gap={2}>
                {DENOMINATIONS.map((d) => (
                  <NumberInput
                    key={d}
                    label={`₹${d}`}
                    value={denoms[String(d)] ?? 0}
                    onChange={(v) => setDenoms({ ...denoms, [String(d)]: Math.max(0, Math.floor(v ?? 0)) })}
                    min={0}
                  />
                ))}
              </Grid>
              <HStack justify="between" vAlign="center">
                <Heading level={5}>Counted Cash: {formatINR(countedDenomRs * 100)}</Heading>
                <Button
                  label="Seal Day-Close & Print"
                  variant="primary"
                  icon={<Icon icon={Printer} size="sm" />}
                  onClick={() => {
                    if (openShift) {
                      toast({
                        type: 'error',
                        body: 'Close the active cash shift before sealing Fiscal Day-Close (Z-Close).',
                      });
                      return;
                    }
                    setConfirmDayEnd(true);
                  }}
                />
              </HStack>
            </VStack>
          </Card>

          <AlertDialog
            isOpen={confirmDayEnd}
            onOpenChange={setConfirmDayEnd}
            title="Seal Fiscal Day-Close (Z-Close)?"
            description={`This permanently seals today's Z-Report with counted cash of ${formatINR(countedDenomRs * 100)}. This action cannot be undone.`}
            cancelLabel="Cancel"
            actionLabel="Seal Day-Close"
            onAction={async () => {
              setConfirmDayEnd(false);
              await handleRunDayEnd();
            }}
          />

          <Section variant="section" padding={0}>
            <VStack gap={0}>
              <HStack gap={2} vAlign="center" padding={4}>
                <Icon icon={FileCheck2} />
                <Heading level={4}>Fiscal Day-Close History</Heading>
              </HStack>
              <Table
                data={paginateData(zReports, Math.min(zPage, Math.max(1, Math.ceil(zReports.length / zPageSize))), zPageSize)}
                columns={zColumns}
                idKey="id"
                hasHover
              />
              <TablePagination
                page={Math.min(zPage, Math.max(1, Math.ceil(zReports.length / zPageSize)))}
                pageSize={zPageSize}
                totalItems={zReports.length}
                onPageChange={setZPage}
                onPageSizeChange={(n) => {
                  setZPageSize(n);
                  setZPage(1);
                }}
              />
            </VStack>
          </Section>
        </VStack>
      )}
    </VStack>
  );
}
