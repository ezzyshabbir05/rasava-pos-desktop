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
import { Trash2 } from 'lucide-react';
import { FormDialog } from './ui/FormDialog.tsx';

interface LocalMat {
  id: string;
  name: string;
  base_unit_code: string;
  current_stock_thousandths: number;
  reorder_level_thousandths: number;
}

export function LocalWastageBar({ actorName }: { actorName?: string }) {
  const toast = useToast();
  const electron = window.rasavaElectron;
  const [materials, setMaterials] = useState<LocalMat[]>([]);
  const [lowCount, setLowCount] = useState(0);
  const [open, setOpen] = useState(false);
  const [matId, setMatId] = useState('');
  const [qty, setQty] = useState(0.5);
  const [reason, setReason] = useState('SPOILAGE');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!electron) return;
    const [allRes, lowRes] = await Promise.all([
      electron.bridge<{ materials: LocalMat[] }>('/local/inventory/materials'),
      electron.bridge<{ low_stock: LocalMat[] }>('/local/inventory/low-stock'),
    ]);
    if (allRes.ok && allRes.data) setMaterials(allRes.data.materials);
    if (lowRes.ok && lowRes.data) setLowCount(lowRes.data.low_stock.length);
  }, [electron]);

  useEffect(() => {
    void load();
  }, [load]);

  if (materials.length === 0) return null;

  return (
    <>
      {lowCount > 0 ? (
        <Banner
          status="warning"
          title={`${lowCount} raw material(s) at or below reorder level`}
          description="Reorder soon from Rasava Cloud → Suppliers & Purchases."
          endContent={
            <Button
              label="Log Wastage"
              size="sm"
              variant="secondary"
              icon={<Icon icon={Trash2} size="sm" />}
              onClick={() => {
                setMatId(materials[0]?.id ?? '');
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
              setMatId(materials[0]?.id ?? '');
              setOpen(true);
            }}
          />
        </HStack>
      )}

      <FormDialog
        isOpen={open}
        onClose={() => setOpen(false)}
        title="Log Kitchen Wastage"
        subtitle="Deducts stock offline and syncs to Cloud wastage audit."
        submitLabel="Record Wastage"
        submitVariant="destructive"
        isSubmitting={busy}
        isSubmitDisabled={!matId || qty <= 0}
        onSubmit={async () => {
          if (!electron) return;
          setBusy(true);
          try {
            const res = await electron.bridge('/local/inventory/wastage', {
              method: 'POST',
              body: {
                raw_material_id: matId,
                quantity_thousandths: Math.round(qty * 1000),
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
          label="Raw Material"
          options={materials.map((m) => ({
            value: m.id,
            label: `${m.name} (${(m.current_stock_thousandths / 1000).toFixed(2)} ${m.base_unit_code})`,
          }))}
          value={matId}
          onChange={(v) => v && setMatId(v)}
        />
        <NumberInput label="Quantity Wasted" value={qty} onChange={(v) => setQty(v ?? 0)} min={0.01} />
        <Selector
          label="Reason"
          options={['SPOILAGE', 'OVER_PREP', 'DROPPED', 'EXPIRED', 'STAFF_MEAL', 'OTHER'].map((r) => ({
            value: r,
            label: r.replace('_', ' '),
          }))}
          value={reason}
          onChange={(v) => v && setReason(v)}
        />
        <TextInput label="Notes" isOptional value={notes} onChange={setNotes} />
        <Text size="sm" color="secondary">
          Wastage never blocks active orders. Negative stock reconciles on the next physical count.
        </Text>
      </FormDialog>
    </>
  );
}
