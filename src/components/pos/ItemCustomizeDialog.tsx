import { useEffect, useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Minus, Plus } from 'lucide-react';
import { formatINR, type ModifierGroup, type SelectedModifier } from '../../lib/pos-types.ts';
import type { LocalMenuItem } from '../MenuPage.tsx';

export interface ItemCustomizeDialogProps {
  item: (LocalMenuItem & { modifiers_json?: ModifierGroup[] }) | null;
  cookingPresets: string[];
  onClose: () => void;
  onConfirm: (qty: number, modifiers: SelectedModifier[], note: string) => void;
}

export function ItemCustomizeDialog({
  item,
  cookingPresets,
  onClose,
  onConfirm,
}: ItemCustomizeDialogProps) {
  const [qty, setQty] = useState(1);
  const [selected, setSelected] = useState<Record<number, string[]>>({});
  const [note, setNote] = useState('');

  useEffect(() => {
    if (!item) return;
    setQty(1);
    setSelected({});
    setNote('');
  }, [item]);

  const groups = useMemo<ModifierGroup[]>(() => item?.modifiers_json ?? [], [item]);

  const toggleOption = (gi: number, optName: string, maxSelect: number) => {
    setSelected((prev) => {
      const curr = prev[gi] ?? [];
      if (curr.includes(optName)) {
        return { ...prev, [gi]: curr.filter((x) => x !== optName) };
      }
      if (maxSelect <= 1) {
        return { ...prev, [gi]: [optName] };
      }
      if (curr.length >= maxSelect) return prev;
      return { ...prev, [gi]: [...curr, optName] };
    });
  };

  const chosenModifiers = useMemo<SelectedModifier[]>(() => {
    const out: SelectedModifier[] = [];
    groups.forEach((g, gi) => {
      const names = selected[gi] ?? [];
      for (const opt of g.options) {
        if (names.includes(opt.name)) {
          out.push({ group_name: g.name, name: opt.name, price_delta_minor: opt.price_delta_minor || 0 });
        }
      }
    });
    return out;
  }, [groups, selected]);

  const meetsMinimums = useMemo(
    () => groups.every((g, gi) => (selected[gi]?.length ?? 0) >= (g.min_select || 0)),
    [groups, selected],
  );

  if (!item) return null;

  const extraMinor = chosenModifiers.reduce((sum, m) => sum + m.price_delta_minor, 0);
  const lineTotalMinor = (item.effective_price_minor + extraMinor) * qty;

  return (
    <Dialog isOpen={Boolean(item)} onOpenChange={(o) => !o && onClose()} width={480} purpose="form">
      <Layout height="auto">
        <DialogHeader
          title={item.name}
          subtitle={`Base price ${formatINR(item.effective_price_minor)}`}
          onOpenChange={(o) => !o && onClose()}
          hasDivider
        />
        <LayoutContent padding={4}>
          <VStack gap={4}>
            {groups.map((g, gi) => {
              const curr = selected[gi] ?? [];
              return (
                <Card key={gi} variant="muted" padding={3}>
                  <VStack gap={2}>
                    <HStack justify="between" vAlign="center">
                      <Text weight="semibold" size="sm">{g.name}</Text>
                      <Badge
                        label={g.min_select > 0 ? `Required · max ${g.max_select}` : `Optional · max ${g.max_select}`}
                        variant={g.min_select > 0 && curr.length < g.min_select ? 'warning' : 'neutral'}
                      />
                    </HStack>
                    <HStack gap={1.5} wrap="wrap">
                      {g.options.map((opt) => {
                        const active = curr.includes(opt.name);
                        const label =
                          opt.price_delta_minor > 0
                            ? `${opt.name} (+${formatINR(opt.price_delta_minor)})`
                            : opt.name;
                        return (
                          <Button
                            key={opt.name}
                            label={label}
                            size="sm"
                            variant={active ? 'primary' : 'secondary'}
                            onClick={() => toggleOption(gi, opt.name, g.max_select || 1)}
                          />
                        );
                      })}
                    </HStack>
                  </VStack>
                </Card>
              );
            })}

            <VStack gap={1.5}>
              <Text type="label" weight="medium">Cooking Instructions</Text>
              {cookingPresets.length > 0 && (
                <HStack gap={1.5} wrap="wrap">
                  {cookingPresets.map((preset) => (
                    <Button
                      key={preset}
                      label={preset}
                      size="sm"
                      variant={note.includes(preset) ? 'primary' : 'secondary'}
                      onClick={() =>
                        setNote((prev) =>
                          prev.includes(preset)
                            ? prev
                                .split(',')
                                .map((s) => s.trim())
                                .filter((s) => s && s !== preset)
                                .join(', ')
                            : [prev.trim(), preset].filter(Boolean).join(', '),
                        )
                      }
                    />
                  ))}
                </HStack>
              )}
              <TextInput
                label="Kitchen Note"
                isOptional
                placeholder="e.g. Less spicy, serve together..."
                value={note}
                onChange={setNote}
                width="100%"
              />
            </VStack>

            <HStack justify="between" vAlign="center">
              <Text weight="semibold">Quantity</Text>
              <HStack gap={2} vAlign="center">
                <IconButton
                  icon={<Icon icon={Minus} size="sm" />}
                  label="Decrease quantity"
                  variant="secondary"
                  size="sm"
                  isDisabled={qty <= 1}
                  onClick={() => setQty((q) => Math.max(1, q - 1))}
                />
                <Text weight="bold">{qty}</Text>
                <IconButton
                  icon={<Icon icon={Plus} size="sm" />}
                  label="Increase quantity"
                  variant="secondary"
                  size="sm"
                  onClick={() => setQty((q) => q + 1)}
                />
              </HStack>
            </HStack>
          </VStack>
        </LayoutContent>
        <LayoutFooter padding={4} hasDivider>
          <HStack justify="end" gap={2} width="100%">
            <Button label="Cancel" variant="ghost" onClick={onClose} />
            <Button
              label={`Add · ${formatINR(lineTotalMinor)}`}
              variant="primary"
              isDisabled={!meetsMinimums}
              onClick={() => onConfirm(qty, chosenModifiers, note.trim())}
            />
          </HStack>
        </LayoutFooter>
      </Layout>
    </Dialog>
  );
}
