import { useCallback, useEffect, useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Section } from '@astryxdesign/core/Section';
import { paginateData, pixel, proportional, Table, type TableColumn } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { CalendarClock, Clock, Plus } from '../icons.tsx';
import { formatUnixDateTimeIST } from '../../lib/format.ts';
import type { ReservationDto, WaitlistDto } from '../../lib/pos-types.ts';
import { FormDialog } from '../ui/FormDialog.tsx';
import { TablePagination } from '../ui/TablePagination.tsx';

export function ReservationsPage({ mode }: { mode: 'reservations' | 'waitlist' }) {
  const toast = useToast();
  const electron = window.rasavaElectron;
  const [reservations, setReservations] = useState<ReservationDto[]>([]);
  const [waitlist, setWaitlist] = useState<WaitlistDto[]>([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  const [addOpen, setAddOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [guestName, setGuestName] = useState('');
  const [guestPhone, setGuestPhone] = useState('');
  const [partySize, setPartySize] = useState(2);
  const [waitMin, setWaitMin] = useState(15);
  const [notes, setNotes] = useState('');

  const load = useCallback(async () => {
    if (!electron) return;
    if (mode === 'reservations') {
      const r = await electron.bridge<{ reservations: ReservationDto[] }>('/local/reservations');
      if (r.ok && r.data) setReservations(r.data.reservations);
    } else {
      const r = await electron.bridge<{ waitlist: WaitlistDto[] }>('/local/waitlist');
      if (r.ok && r.data) setWaitlist(r.data.waitlist);
    }
  }, [electron, mode]);

  useEffect(() => {
    setPage(1);
    void load();
  }, [load]);

  async function handleSave() {
    if (!electron || !guestName.trim()) return;
    setSaving(true);
    try {
      const url = mode === 'reservations' ? '/local/reservations' : '/local/waitlist';
      const res = await electron.bridge(url, {
        method: 'POST',
        body: {
          guest_name: guestName.trim(),
          guest_phone: guestPhone.trim(),
          party_size: partySize,
          quoted_wait_minutes: mode === 'waitlist' ? waitMin : undefined,
          notes: notes.trim(),
        },
      });
      if (!res.ok) {
        toast({ type: 'error', body: res.error?.message || 'Save failed' });
        return;
      }
      setAddOpen(false);
      setGuestName('');
      setGuestPhone('');
      setNotes('');
      await load();
      toast({ type: 'info', body: mode === 'reservations' ? 'Reservation saved.' : 'Added to waitlist.' });
    } finally {
      setSaving(false);
    }
  }

  async function setStatus(id: string, status: string) {
    if (!electron) return;
    const url = mode === 'reservations' ? `/local/reservations/${id}/status` : `/local/waitlist/${id}/status`;
    const res = await electron.bridge(url, { method: 'POST', body: { status } });
    if (!res.ok) {
      toast({ type: 'error', body: res.error?.message || 'Failed to update status.' });
      return;
    }
    await load();
  }

  const totalItems = mode === 'reservations' ? reservations.length : waitlist.length;
  const safePage = Math.min(page, Math.max(1, Math.ceil(totalItems / pageSize)));
  const pagedRes = useMemo(
    () => paginateData(reservations as Array<ReservationDto & Record<string, unknown>>, safePage, pageSize),
    [pageSize, reservations, safePage],
  );
  const pagedWait = useMemo(
    () => paginateData(waitlist as Array<WaitlistDto & Record<string, unknown>>, safePage, pageSize),
    [pageSize, safePage, waitlist],
  );

  const resCols: TableColumn<ReservationDto & Record<string, unknown>>[] = [
    {
      key: 'guest_name',
      header: 'Guest',
      width: proportional(1.2, { minWidth: 180 }),
      renderCell: (r) => (
        <VStack gap={0.5}>
          <Text weight="semibold" size="sm">{r.guest_name}</Text>
          <Text type="supporting" size="xsm" color="secondary">{r.guest_phone || '—'}</Text>
        </VStack>
      ),
    },
    { key: 'party_size', header: 'Party', width: pixel(80), renderCell: (r) => <Text size="sm" hasTabularNumbers>{r.party_size}</Text> },
    { key: 'reserved_for', header: 'Time', width: pixel(170), renderCell: (r) => <Text size="sm">{formatUnixDateTimeIST(r.reserved_for)}</Text> },
    {
      key: 'status',
      header: 'Status',
      width: pixel(115),
      renderCell: (r) => (
        <Badge
          label={r.status}
          variant={r.status === 'SEATED' ? 'success' : r.status === 'CANCELLED' ? 'error' : 'info'}
        />
      ),
    },
    {
      key: 'id',
      header: 'Actions',
      width: pixel(190),
      renderCell: (r) =>
        r.status === 'BOOKED' ? (
          <HStack gap={1}>
            <Button label="Seat" size="sm" variant="primary" onClick={() => void setStatus(r.id, 'SEATED')} />
            <Button label="Cancel" size="sm" variant="ghost" onClick={() => void setStatus(r.id, 'CANCELLED')} />
          </HStack>
        ) : <Text type="supporting" color="secondary">—</Text>,
    },
  ];

  const waitCols: TableColumn<WaitlistDto & Record<string, unknown>>[] = [
    {
      key: 'guest_name',
      header: 'Guest',
      width: proportional(1.2, { minWidth: 180 }),
      renderCell: (w) => (
        <VStack gap={0.5}>
          <Text weight="semibold" size="sm">{w.guest_name}</Text>
          <Text type="supporting" size="xsm" color="secondary">{w.guest_phone || '—'}</Text>
        </VStack>
      ),
    },
    { key: 'party_size', header: 'Party', width: pixel(80), renderCell: (w) => <Text size="sm" hasTabularNumbers>{w.party_size}</Text> },
    { key: 'quoted_wait_minutes', header: 'Wait', width: pixel(105), renderCell: (w) => <Text size="sm" hasTabularNumbers>{w.quoted_wait_minutes} min</Text> },
    {
      key: 'status',
      header: 'Status',
      width: pixel(115),
      renderCell: (w) => (
        <Badge
          label={w.status}
          variant={w.status === 'SEATED' ? 'success' : w.status === 'WAITING' ? 'warning' : 'neutral'}
        />
      ),
    },
    {
      key: 'id',
      header: 'Actions',
      width: pixel(190),
      renderCell: (w) =>
        w.status === 'WAITING' ? (
          <HStack gap={1}>
            <Button label="Seat" size="sm" variant="primary" onClick={() => void setStatus(w.id, 'SEATED')} />
            <Button label="Left" size="sm" variant="ghost" onClick={() => void setStatus(w.id, 'LEFT')} />
          </HStack>
        ) : <Text type="supporting" color="secondary">—</Text>,
    },
  ];

  return (
    <VStack gap={4}>
      <HStack justify="end">
        <Button
          label={mode === 'reservations' ? 'New Reservation' : 'Add Walk-in'}
          variant="primary"
          size="sm"
          icon={<Icon icon={Plus} size="sm" />}
          onClick={() => setAddOpen(true)}
        />
      </HStack>

      {totalItems === 0 ? (
        <EmptyState
          title={mode === 'reservations' ? 'No Reservations' : 'Waitlist Empty'}
          description={mode === 'reservations' ? 'Book tables for upcoming guests.' : 'Track walk-in parties and quoted wait times.'}
          icon={<Icon icon={mode === 'reservations' ? CalendarClock : Clock} size="lg" />}
        />
      ) : (
        <Section variant="section" padding={0}>
          {mode === 'reservations' ? (
            <Table data={pagedRes} columns={resCols} idKey="id" hasHover />
          ) : (
            <Table data={pagedWait} columns={waitCols} idKey="id" hasHover />
          )}
          <TablePagination
            page={safePage}
            pageSize={pageSize}
            totalItems={totalItems}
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
        title={mode === 'reservations' ? 'New Reservation' : 'Add to Waitlist'}
        width={400}
        submitLabel="Save"
        isSubmitting={saving}
        isSubmitDisabled={!guestName.trim()}
        onSubmit={() => void handleSave()}
      >
        <TextInput label="Guest Name" isRequired value={guestName} onChange={setGuestName} />
        <TextInput label="Phone" isOptional value={guestPhone} onChange={setGuestPhone} />
        <NumberInput label="Party Size" value={partySize} onChange={(v) => setPartySize(v ?? 2)} min={1} max={40} />
        {mode === 'waitlist' && (
          <NumberInput label="Quoted Wait (min)" value={waitMin} onChange={(v) => setWaitMin(v ?? 15)} min={0} max={240} />
        )}
        <TextInput label="Notes" isOptional value={notes} onChange={setNotes} />
      </FormDialog>
    </VStack>
  );
}
