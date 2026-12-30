import { useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Divider } from '@astryxdesign/core/Divider';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Section } from '@astryxdesign/core/Section';
import { Switch } from '@astryxdesign/core/Switch';
import { paginateData, pixel, proportional, Table, type TableColumn } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { Plus, Search, Users, Wallet } from '../icons.tsx';
import { formatUnixDateTimeIST } from '../../lib/format.ts';
import { formatINR, type CustomerDto, type CustomerLedgerEntry } from '../../lib/pos-types.ts';
import { FormDialog } from '../ui/FormDialog.tsx';
import { SidePane } from '../ui/SidePane.tsx';
import { TablePagination } from '../ui/TablePagination.tsx';

export function CustomersPage({
  customers,
  actorName,
  onChanged,
}: {
  customers: CustomerDto[];
  actorName: string;
  onChanged: () => void;
}) {
  const toast = useToast();
  const electron = window.rasavaElectron;

  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  const [addOpen, setAddOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [gstin, setGstin] = useState('');
  const [creditAllowed, setCreditAllowed] = useState(true);
  const [limitRs, setLimitRs] = useState(5000);

  const [ledgerCust, setLedgerCust] = useState<CustomerDto | null>(null);
  const [entries, setEntries] = useState<CustomerLedgerEntry[]>([]);
  const [payRs, setPayRs] = useState(0);
  const [payNote, setPayNote] = useState('');

  async function openLedger(c: CustomerDto) {
    setLedgerCust(c);
    setEntries([]);
    setPayRs(Math.max(0, c.credit_balance_minor / 100));
    setPayNote('');
    if (!electron) return;
    const res = await electron.bridge<{ entries: CustomerLedgerEntry[] }>(`/local/customers/${c.id}/ledger`);
    if (res.ok && res.data) setEntries(res.data.entries);
  }

  async function handleSaveCustomer() {
    if (!electron || !name.trim() || !phone.trim()) return;
    setSaving(true);
    try {
      const res = await electron.bridge('/local/customers', {
        method: 'POST',
        body: {
          display_name: name.trim(),
          phone: phone.trim(),
          gstin: gstin.trim() || null,
          is_credit_allowed: creditAllowed,
          credit_limit_minor: Math.round((limitRs || 0) * 100),
        },
      });
      if (!res.ok) {
        toast({ type: 'error', body: res.error?.message || 'Save failed' });
        return;
      }
      setAddOpen(false);
      setName('');
      setPhone('');
      setGstin('');
      onChanged();
      toast({ type: 'info', body: 'Customer saved & queued for Cloud sync.' });
    } finally {
      setSaving(false);
    }
  }

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return customers.filter((c) => {
      if (!q) return true;
      return (
        c.display_name.toLowerCase().includes(q) ||
        c.phone.toLowerCase().includes(q) ||
        (c.gstin?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [customers, search]);

  const safePage = Math.min(page, Math.max(1, Math.ceil(filtered.length / pageSize)));
  const paged = useMemo(
    () => paginateData(filtered as Array<CustomerDto & Record<string, unknown>>, safePage, pageSize),
    [filtered, pageSize, safePage],
  );

  const columns: TableColumn<CustomerDto & Record<string, unknown>>[] = [
    {
      key: 'display_name',
      header: 'Customer',
      width: proportional(1.4, { minWidth: 200 }),
      renderCell: (c) => (
        <VStack gap={0.5}>
          <Text weight="semibold" size="sm">{c.display_name}</Text>
          <Text type="supporting" size="xsm" color="secondary">{c.phone}</Text>
        </VStack>
      ),
    },
    {
      key: 'credit_balance_minor',
      header: 'Khata Balance',
      width: pixel(150),
      renderCell: (c) => (
        <Badge
          label={formatINR(c.credit_balance_minor)}
          variant={c.credit_balance_minor > 0 ? 'warning' : 'success'}
        />
      ),
    },
    {
      key: 'credit_limit_minor',
      header: 'Credit Limit',
      width: pixel(140),
      renderCell: (c) => (
        <Text size="sm" hasTabularNumbers>
          {c.is_credit_allowed ? formatINR(c.credit_limit_minor) : 'Disabled'}
        </Text>
      ),
    },
    {
      key: 'id',
      header: 'Ledger',
      width: pixel(130),
      renderCell: (c) => (
        <Button
          label="Khata"
          size="sm"
          variant="secondary"
          icon={<Icon icon={Wallet} size="sm" />}
          onClick={() => void openLedger(c)}
        />
      ),
    },
  ];

  return (
    <VStack gap={4}>
      <HStack justify="between" vAlign="center" wrap="wrap" gap={3}>
        <TextInput
          label="Search customers"
          isLabelHidden
          type="search"
          placeholder="Search name, phone, or GSTIN..."
          value={search}
          onChange={(v) => {
            setSearch(v);
            setPage(1);
          }}
          startIcon={Search}
          size="sm"
          hasClear
          width={280}
        />
        <Button
          label="Add Customer"
          variant="primary"
          size="sm"
          icon={<Icon icon={Plus} size="sm" />}
          onClick={() => setAddOpen(true)}
        />
      </HStack>

      {filtered.length === 0 ? (
        <EmptyState
          title="No Customers Yet"
          description="Add repeat guests or credit (Khata) accounts to track balances offline."
          icon={<Icon icon={Users} size="lg" />}
        />
      ) : (
        <Section variant="section" padding={0}>
          <Table data={paged} columns={columns} idKey="id" hasHover />
          <TablePagination
            page={safePage}
            pageSize={pageSize}
            totalItems={filtered.length}
            onPageChange={setPage}
            onPageSizeChange={(n) => {
              setPageSize(n);
              setPage(1);
            }}
          />
        </Section>
      )}

      <FormDialog
        isOpen={addOpen}
        onClose={() => setAddOpen(false)}
        title="Add Customer"
        width={420}
        submitLabel="Save Customer"
        isSubmitting={saving}
        isSubmitDisabled={!name.trim() || !phone.trim()}
        onSubmit={() => void handleSaveCustomer()}
      >
        <TextInput label="Full Name" isRequired value={name} onChange={setName} />
        <TextInput label="Phone Number" isRequired value={phone} onChange={setPhone} />
        <TextInput label="GSTIN (Optional)" isOptional value={gstin} onChange={(v) => setGstin(v.toUpperCase())} />
        <Switch label="Allow Credit / Khata" value={creditAllowed} onChange={setCreditAllowed} />
        {creditAllowed && (
          <NumberInput label="Credit Limit (₹)" value={limitRs} onChange={(v) => setLimitRs(v ?? 0)} min={0} />
        )}
      </FormDialog>

      <SidePane
        isOpen={Boolean(ledgerCust)}
        onOpenChange={(open) => !open && setLedgerCust(null)}
        title={`Khata — ${ledgerCust?.display_name ?? ''}`}
        subtitle={`Current Balance: ${formatINR(ledgerCust?.credit_balance_minor)}`}
        headerEndContent={
          ledgerCust && (
            <Badge
              label={ledgerCust.credit_balance_minor > 0 ? 'Due' : 'Settled'}
              variant={ledgerCust.credit_balance_minor > 0 ? 'warning' : 'success'}
            />
          )
        }
      >
        <VStack gap={4} width="100%">
          <Card variant="muted" padding={3}>
            <VStack gap={2}>
              <Text type="label" size="xsm" color="secondary" weight="semibold">
                COLLECT PAYMENT
              </Text>
              <HStack gap={2} vAlign="end">
                <NumberInput label="Amount (₹)" value={payRs} onChange={(v) => setPayRs(v ?? 0)} min={0} />
                <TextInput label="Note" isOptional value={payNote} onChange={setPayNote} placeholder="UPI / Cash" />
              </HStack>
              <Button
                label="Record Payment"
                variant="primary"
                size="sm"
                isDisabled={(payRs || 0) <= 0}
                clickAction={async () => {
                  if (!electron || !ledgerCust) return;
                  const res = await electron.bridge(`/local/customers/${ledgerCust.id}/payments`, {
                    method: 'POST',
                    body: { amount_minor: Math.round((payRs || 0) * 100), notes: payNote, actor_name: actorName },
                  });
                  if (!res.ok) {
                    toast({ type: 'error', body: res.error?.message || 'Failed to record Khata payment.' });
                    return;
                  }
                  toast({ type: 'info', body: 'Payment recorded in Khata.' });
                  onChanged();
                  setLedgerCust(null);
                }}
              />
            </VStack>
          </Card>

          <Divider />

          <VStack gap={2} width="100%">
            <Text type="label" size="xsm" color="secondary" weight="semibold">
              LEDGER HISTORY ({entries.length})
            </Text>
            {entries.length === 0 ? (
              <Text color="secondary" size="sm">No ledger entries yet.</Text>
            ) : (
              entries.map((en) => (
                <HStack key={en.id} justify="between" vAlign="center" width="100%">
                  <VStack gap={0.5}>
                    <Text size="sm" weight="medium">{en.notes || en.entry_type}</Text>
                    <Text type="supporting" size="xsm" color="secondary">
                      {formatUnixDateTimeIST(en.created_at)} · {en.created_by_name}
                    </Text>
                  </VStack>
                  <Badge
                    label={`${en.entry_type === 'CREDIT_PAYMENT' ? '-' : '+'}${formatINR(en.amount_minor)}`}
                    variant={en.entry_type === 'CREDIT_PAYMENT' ? 'success' : 'warning'}
                  />
                </HStack>
              ))
            )}
          </VStack>
        </VStack>
      </SidePane>
    </VStack>
  );
}
