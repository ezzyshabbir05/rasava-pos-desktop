import { useEffect, useMemo, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { LogOut, UserPlus, UtensilsCrossed } from 'lucide-react';
import type { CustomerDto, TableSession } from '../lib/pos-types.ts';
import type { LocalDiningTable } from './TableCard.tsx';
import { FormDialog } from './ui/FormDialog.tsx';

export function SeatTableDialog({
  table,
  session,
  customers,
  onClose,
  onSeated,
  onSeatAndOrder,
  onReleased,
}: {
  table: LocalDiningTable | null;
  session: TableSession | null;
  customers: CustomerDto[];
  onClose: () => void;
  onSeated: (session: TableSession) => void;
  onSeatAndOrder: (table: LocalDiningTable, session: TableSession) => void;
  onReleased: (tableId: string) => void;
}) {
  const electron = window.rasavaElectron;
  const [guestName, setGuestName] = useState('');
  const [guestPhone, setGuestPhone] = useState('');
  const [busy, setBusy] = useState<'seat' | 'order' | 'release' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!table) return;
    setGuestName(session?.guest_name ?? '');
    setGuestPhone(session?.guest_phone ?? '');
    setBusy(null);
    setError(null);
  }, [table, session]);

  const matchedCustomer = useMemo(() => {
    const cleanPhone = guestPhone.replace(/\D/g, '');
    if (cleanPhone.length < 6) return null;
    return customers.find((c) => c.phone.replace(/\D/g, '').endsWith(cleanPhone)) ?? null;
  }, [customers, guestPhone]);

  async function saveSeat(mode: 'seat' | 'order') {
    if (!table || !electron) return;
    setBusy(mode);
    setError(null);
    try {
      const effectiveName = guestName.trim() || matchedCustomer?.display_name || '';
      const res = await electron.bridge<TableSession>(`/local/tables/${table.id}/seat`, {
        method: 'POST',
        body: {
          customer_id: matchedCustomer?.id ?? session?.customer_id ?? null,
          guest_name: effectiveName,
          guest_phone: guestPhone.trim(),
          party_size: session?.party_size ?? table.seat_capacity ?? 2,
          waiter_name: session?.waiter_name ?? '',
          notes: session?.notes ?? '',
        },
      });
      if (!res.ok || !res.data) {
        setError(res.error?.message || 'Could not save table seating.');
        return;
      }
      if (mode === 'order') {
        onSeatAndOrder(table, res.data);
      } else {
        onSeated(res.data);
      }
    } finally {
      setBusy(null);
    }
  }

  async function handleRelease() {
    if (!table || !electron) return;
    setBusy('release');
    setError(null);
    try {
      const res = await electron.bridge<{ ok: boolean }>(`/local/tables/${table.id}/release`, {
        method: 'POST',
      });
      if (!res.ok) {
        setError(res.error?.message || 'Could not release table.');
        return;
      }
      onReleased(table.id);
    } finally {
      setBusy(null);
    }
  }

  const isEditing = Boolean(session);

  return (
    <FormDialog
      isOpen={Boolean(table)}
      onClose={() => !busy && onClose()}
      title={table ? `Table ${table.table_code}` : 'Seat Table'}
      subtitle="Guest details are optional. No order is created until an item is added."
      errorTitle="Could not update table"
      errorMessage={error}
      onDismissError={() => setError(null)}
      footer={
        <HStack justify={isEditing ? 'between' : 'end'} vAlign="center" width="100%" gap={2}>
          {isEditing ? (
            <Button
              label="Release Table"
              variant="destructive"
              icon={<Icon icon={LogOut} size="sm" />}
              isLoading={busy === 'release'}
              isDisabled={busy !== null}
              onClick={() => void handleRelease()}
            />
          ) : (
            <span />
          )}
          <HStack gap={2}>
            <Button
              label={isEditing ? 'Save' : 'Seat'}
              variant="secondary"
              icon={<Icon icon={UserPlus} size="sm" />}
              isLoading={busy === 'seat'}
              isDisabled={busy !== null}
              onClick={() => void saveSeat('seat')}
            />
            <Button
              label="Take Order"
              variant="primary"
              icon={<Icon icon={UtensilsCrossed} size="sm" />}
              isLoading={busy === 'order'}
              isDisabled={busy !== null}
              onClick={() => void saveSeat('order')}
            />
          </HStack>
        </HStack>
      }
    >
      <VStack gap={3} width="100%">
        <TextInput
          label="Guest Name (Optional)"
          placeholder="e.g. Rohan Mehta"
          value={guestName}
          onChange={setGuestName}
          width="100%"
        />
        <TextInput
          label="Mobile Number (Optional)"
          placeholder="10-digit mobile number"
          value={guestPhone}
          onChange={setGuestPhone}
          width="100%"
        />
        {matchedCustomer && !guestName.trim() ? (
          <Text type="supporting" color="secondary" size="xsm">
            Matched customer: {matchedCustomer.display_name}
          </Text>
        ) : null}
      </VStack>
    </FormDialog>
  );
}
