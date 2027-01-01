import { useCallback, useEffect, useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack } from '@astryxdesign/core/Layout';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { Trash2 } from './icons.tsx';
import { FormDialog } from './ui/FormDialog.tsx';

interface LocalInventoryItem {
  id: string;
  name: string;
  base_unit_code: string;
  current_stock_th: number;
  reorder_level_th: number;
  units?: Array<{ unit_code: string; factor_to_base_th: number }>;
}

export function LocalWastageBar({ actorName }: { actorName?: string }) {
  const toast = useToast();
  const electron = window.rasavaElectron;
  const [tracked, setTracked] = useState(false);
  const [items, setItems] = useState<LocalInventoryItem[]>([]);
  const [lowCount, setLowCount] = useState(0);
  const [negCount, setNegCount] = useState(0);
  const [open, setOpen] = useState(false);
  const [itemId, setItemId] = useState('');
  const [unitCode, setUnitCode] = useState('');
  const [qty, setQty] = useState(0.5);
  const [reason, setReason] = useState('SPOILAGE');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!electron) return;
    const res = await electron.bridge<{ inventory_tracked: boolean; items: LocalInventoryItem[] }>(
      '/local/inventory/materials',
    );
    if (!res.ok || !res.data || !res.data.inventory_tracked) {
      setTracked(false);
      setItems([]);
      return;
    }
    setTracked(true);
    setItems(res.data.items);
    setLowCount(res.data.items.filter((i) => i.current_stock_th <= i.reorder_level_th).length);
    setNegCount(res.data.items.filter((i) => i.current_stock_th < 0).length);
  }, [electron]);

  useEffect(() => {
    void load();
  }, [load]);

  // Decoupled: completely hidden when inventory_mode = DISABLED
  if (!tracked || items.length === 0) return null;

  const selected = items.find((i) => i.id === itemId);
  const unitOptions = selected
    ? [
        selected.base_unit_code,
        ...(selected.units ?? []).map((u) => u.unit_code),
      ].filter((u, idx, arr) => arr.indexOf(u) === idx)
    : [];

  return (
    <>
      {lowCount > 0 || negCount > 0 ? (
        <Banner
          status={negCount > 0 ? 'error' : 'warning'}
          title={
            negCount > 0
              ? `${negCount} item(s) negative · ${lowCount} low stock`
              : `${lowCount} inventory item(s) at or below reorder level`
          }
          description="Billing is never blocked. Receive GRN or reconcile from Rasava Meridian → Stock & Recipes."
          endContent={
            <Button
              label="Log Wastage"
              size="sm"
              variant="secondary"
              icon={<Icon icon={Trash2} size="sm" />}
              onClick={() => {
                const first = items[0];
                setItemId(first?.id ?? '');
                setUnitCode(first?.base_unit_code ?? '');
                setOpen(true);
              }}
            />
          }
        />
      ) : (
        <HStack justify="end">
          <Button
            label="Log Wastage"
            size="sm"
            variant="secondary"
            icon={<Icon icon={Trash2} size="sm" />}
            onClick={() => {
              const first = items[0];
              setItemId(first?.id ?? '');
              setUnitCode(first?.base_unit_code ?? '');
              setOpen(true);
            }}
          />
        </HStack>
      )}

      <FormDialog
        isOpen={open}
        onClose={() => setOpen(false)}
        title="Log Kitchen Wastage"
        subtitle="Appends to the offline stock ledger and syncs idempotently to Cloud."
        submitLabel="Record Wastage"
        submitVariant="destructive"
        isSubmitting={busy}
        isSubmitDisabled={!itemId || qty <= 0}
        onSubmit={async () => {
          if (!electron) return;
          setBusy(true);
          try {
            const res = await electron.bridge('/local/inventory/wastage', {
              method: 'POST',
              body: {
                inventory_item_id: itemId,
                unit_code: unitCode || selected?.base_unit_code || '',
                input_qty_th: Math.round(qty * 1000),
                reason,
                notes: notes.trim(),
                actor_name: actorName || 'POS Staff',
              },
            });
            if (!res.ok) {
              toast({ type: 'error', body: res.error?.message || 'Failed to record wastage.' });
              return;
            }
            setOpen(false);
            setNotes('');
            await load();
            toast({ type: 'info', body: 'Wastage recorded & queued for Cloud sync.' });
          } finally {
            setBusy(false);
          }
        }}
      >
        <Selector
          label="Inventory Item"
          options={items.map((m) => ({
            value: m.id,
            label: `${m.name} (${(m.current_stock_th / 1000).toFixed(2)} ${m.base_unit_code})`,
          }))}
          value={itemId}
          onChange={(v) => {
            if (!v) return;
            setItemId(v);
            const found = items.find((x) => x.id === v);
            setUnitCode(found?.base_unit_code ?? '');
          }}
        />
        <HStack gap={2} width="100%">
          <NumberInput label="Quantity Wasted" value={qty} onChange={(v) => setQty(v ?? 0)} min={0.01} />
          <Selector
            label="Unit"
            options={unitOptions.map((u) => ({ value: u, label: u }))}
            value={unitCode}
            onChange={(v) => v && setUnitCode(v)}
          />
        </HStack>
        <Selector
          label="Reason"
          options={['SPOILAGE', 'OVER_PREP', 'DROPPED', 'EXPIRED', 'STAFF_MEAL', 'OTHER'].map((r) => ({
            value: r,
            label: r.replaceAll('_', ' '),
          }))}
          value={reason}
          onChange={(v) => v && setReason(v)}
        />
        <TextInput label="Notes" isOptional value={notes} onChange={setNotes} />
        <Text size="sm" color="secondary">
          Wastage never blocks active orders. Syncing updates from Cloud never overwrites unsynced local entries.
        </Text>
      </FormDialog>
    </>
  );
}
