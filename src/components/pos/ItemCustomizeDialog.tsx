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
import {
  formatINR,
  getApplicableAddonGroups,
  resolveDisplayPrice,
  type LocalMenuItem,
  type LocalMenuPayload,
  type SelectedModifier,
} from '../../lib/pos-types.ts';
import { DietaryIcon } from '../DietaryIcon.tsx';

export interface ItemCustomizeConfirm {
  variationId: string | null;
  openPriceMinor: number | null;
  qtyThousandths: number;
  modifiers: SelectedModifier[];
  note: string;
}

export interface ItemCustomizeDialogProps {
  item: LocalMenuItem | null;
  menu: LocalMenuPayload;
  sectionId: string | null;
  channelCode: string;
  cookingPresets: string[];
  initialQty?: number;
  initialVariationId?: string | null;
  onClose: () => void;
  onConfirm: (payload: ItemCustomizeConfirm) => void;
}

export function ItemCustomizeDialog({
  item,
  menu,
  sectionId,
  channelCode,
  cookingPresets,
  initialQty,
  initialVariationId,
  onClose,
  onConfirm,
}: ItemCustomizeDialogProps) {
  const [qtyStr, setQtyStr] = useState('1');
  const [variationId, setVariationId] = useState<string | null>(null);
  // addon_id -> selected qty
  const [addonQty, setAddonQty] = useState<Record<string, number>>({});
  // combo_group_id -> selected combo_group_item ids
  const [comboSel, setComboSel] = useState<Record<string, string[]>>({});
  const [openPriceStr, setOpenPriceStr] = useState('');
  const [note, setNote] = useState('');

  const variations = useMemo(
    () =>
      item && item.has_variations
        ? menu.menu_item_variations
            .filter((v) => v.menu_item_id === item.id && v.is_active)
            .sort((a, b) => a.display_order - b.display_order)
        : [],
    [item, menu.menu_item_variations],
  );

  const comboGroups = useMemo(
    () =>
      item && item.item_type === 'COMBO'
        ? menu.menu_item_combo_groups
            .filter((g) => g.combo_menu_item_id === item.id)
            .sort((a, b) => a.display_order - b.display_order)
        : [],
    [item, menu.menu_item_combo_groups],
  );

  useEffect(() => {
    if (!item) return;
    setQtyStr(String(initialQty && initialQty > 0 ? initialQty : 1));
    setNote('');
    setOpenPriceStr(item.is_open_price ? '' : String(item.base_price_minor / 100));
    const vars = item.has_variations
      ? menu.menu_item_variations
          .filter((v) => v.menu_item_id === item.id && v.is_active)
          .sort((a, b) => a.display_order - b.display_order)
      : [];
    const requestedVar = initialVariationId
      ? vars.find((v) => v.id === initialVariationId && v.is_available)
      : undefined;
    const defaultVar =
      requestedVar ??
      vars.find((v) => v.is_default && v.is_available) ??
      vars.find((v) => v.is_available) ??
      vars[0];
    setVariationId(defaultVar ? defaultVar.id : null);

    // Pre-select default add-on items
    const nextAddons: Record<string, number> = {};
    const groups = getApplicableAddonGroups(menu, item.id, defaultVar ? defaultVar.id : null);
    for (const g of groups) {
      const defaults = menu.addon_items.filter((a) => a.addon_group_id === g.id && a.is_active && a.is_available && a.is_default);
      for (const d of defaults) {
        if (g.max_select > 0 && Object.keys(nextAddons).filter((id) => menu.addon_items.find((a) => a.id === id)?.addon_group_id === g.id).length >= g.max_select) break;
        nextAddons[d.id] = 1;
      }
    }
    setAddonQty(nextAddons);

    // Pre-select default combo items
    const nextCombo: Record<string, string[]> = {};
    for (const cg of menu.menu_item_combo_groups.filter((g) => g.combo_menu_item_id === item.id)) {
      const opts = menu.menu_item_combo_options.filter((ci) => ci.combo_group_id === cg.id).sort((a, b) => a.display_order - b.display_order);
      const defs = opts.filter((ci) => ci.is_default).slice(0, cg.max_select || 1).map((ci) => ci.id);
      nextCombo[cg.id] = defs;
    }
    setComboSel(nextCombo);
  }, [item, menu, initialQty, initialVariationId]);

  const addonGroups = useMemo(
    () => (item ? getApplicableAddonGroups(menu, item.id, variationId) : []),
    [item, menu, variationId],
  );

  const handleSelectVariation = (vid: string) => {
    setVariationId(vid);
    if (!item || !item.has_variation_addons) return;
    const validGroupIds = new Set(getApplicableAddonGroups(menu, item.id, vid).map((g) => g.id));
    setAddonQty((prev) => {
      const next: Record<string, number> = {};
      for (const [aid, q] of Object.entries(prev)) {
        const ai = menu.addon_items.find((a) => a.id === aid);
        if (ai && validGroupIds.has(ai.addon_group_id)) next[aid] = q;
      }
      return next;
    });
  };

  const groupSelectedCount = (groupId: string) =>
    menu.addon_items
      .filter((a) => a.addon_group_id === groupId)
      .reduce((sum, a) => sum + (addonQty[a.id] ?? 0), 0);

  const setAddonCount = (groupId: string, addonId: string, nextVal: number, maxSelect: number, allowMultiple: boolean, maxQtyPerOpt: number) => {
    setAddonQty((prev) => {
      const next = { ...prev };
      const curr = prev[addonId] ?? 0;
      if (maxSelect === 1 && !allowMultiple) {
        // Radio behavior
        for (const a of menu.addon_items) {
          if (a.addon_group_id === groupId) delete next[a.id];
        }
        if (nextVal > 0) next[addonId] = 1;
        return next;
      }
      const clamped = Math.max(0, Math.min(allowMultiple ? maxQtyPerOpt : 1, nextVal));
      const othersTotal = menu.addon_items
        .filter((a) => a.addon_group_id === groupId && a.id !== addonId)
        .reduce((sum, a) => sum + (prev[a.id] ?? 0), 0);
      if (maxSelect > 0 && othersTotal + clamped > maxSelect && clamped > curr) {
        return prev;
      }
      if (clamped === 0) delete next[addonId];
      else next[addonId] = clamped;
      return next;
    });
  };

  const toggleComboOption = (groupId: string, optionId: string, maxSelect: number) => {
    setComboSel((prev) => {
      const curr = prev[groupId] ?? [];
      if (curr.includes(optionId)) return { ...prev, [groupId]: curr.filter((x) => x !== optionId) };
      if (maxSelect <= 1) return { ...prev, [groupId]: [optionId] };
      if (curr.length >= maxSelect) return prev;
      return { ...prev, [groupId]: [...curr, optionId] };
    });
  };

  const chosenModifiers = useMemo<SelectedModifier[]>(() => {
    const out: SelectedModifier[] = [];
    for (const g of addonGroups) {
      const items = menu.addon_items.filter((a) => a.addon_group_id === g.id && a.is_active);
      for (const a of items) {
        const q = addonQty[a.id] ?? 0;
        if (q > 0) {
          out.push({
            addon_id: a.id,
            group_id: g.id,
            group_name: g.name,
            name: a.name,
            price_delta_minor: a.price_minor,
            qty: q,
          });
        }
      }
    }
    for (const cg of comboGroups) {
      const picked = comboSel[cg.id] ?? [];
      for (const cid of picked) {
        const ci = menu.menu_item_combo_options.find((x) => x.id === cid);
        if (!ci) continue;
        const baseItem = menu.items.find((i) => i.id === ci.menu_item_id);
        const baseVar = ci.menu_item_variation_id ? menu.menu_item_variations.find((v) => v.id === ci.menu_item_variation_id) : undefined;
        const label = baseVar ? `${baseItem?.name ?? 'Item'} (${baseVar.name})` : baseItem?.name ?? 'Item';
        out.push({
          combo_group_id: cg.id,
          combo_group_item_id: ci.id,
          group_name: cg.name,
          name: label,
          price_delta_minor: ci.price_delta_minor,
          qty: 1,
        });
      }
    }
    return out;
  }, [addonGroups, addonQty, comboGroups, comboSel, menu]);

  if (!item) return null;

  const qtyNum = Math.max(item.allow_decimals ? 0.01 : 1, Number(qtyStr) || 1);
  const qtyThousandths = item.allow_decimals ? Math.round(qtyNum * 1000) : Math.max(1000, Math.round(qtyNum) * 1000);
  const rawOpenPrice = openPriceStr.trim();
  const parsedOpenNum = rawOpenPrice === '' ? NaN : Number(rawOpenPrice);
  const openPriceParsed =
    item.is_open_price && Number.isFinite(parsedOpenNum) && parsedOpenNum >= 0
      ? Math.round(parsedOpenNum * 100)
      : null;
  const resolvedBaseMinor = item.is_open_price
    ? Math.max(0, openPriceParsed ?? 0)
    : resolveDisplayPrice(menu, item, variationId, sectionId, channelCode);
  const extraMinor = chosenModifiers.reduce((sum, m) => sum + m.price_delta_minor * (m.qty ?? 1), 0);
  const lineTotalMinor = Math.round(((resolvedBaseMinor + extraMinor) * qtyThousandths) / 1000);

  const selectedVar = variationId ? variations.find((v) => v.id === variationId) : undefined;
  const variationValid = !item.has_variations || Boolean(selectedVar && selectedVar.is_available);
  const addonsValid = addonGroups.every((g) => {
    const count = groupSelectedCount(g.id);
    if (g.min_select > 0 && count < g.min_select) return false;
    if (g.max_select > 0 && count > g.max_select) return false;
    return true;
  });
  const combosValid = comboGroups.every((cg) => {
    const count = (comboSel[cg.id] ?? []).length;
    return count >= cg.min_select && (cg.max_select === 0 || count <= cg.max_select);
  });
  const openPriceValid = !item.is_open_price || (openPriceParsed !== null && openPriceParsed >= 0);

  const canConfirm = variationValid && addonsValid && combosValid && openPriceValid && qtyThousandths > 0;
  let disabledReason: string | null = null;
  if (!openPriceValid) {
    disabledReason = 'Enter a valid item price';
  } else if (!variationValid) {
    disabledReason = 'Select an available size / variant';
  } else {
    const missingCombo = comboGroups.find((cg) => {
      const count = (comboSel[cg.id] ?? []).length;
      return count < cg.min_select || (cg.max_select > 0 && count > cg.max_select);
    });
    if (missingCombo) {
      const count = (comboSel[missingCombo.id] ?? []).length;
      disabledReason =
        count < missingCombo.min_select
          ? `Pick at least ${missingCombo.min_select} in ${missingCombo.name}`
          : `Pick at most ${missingCombo.max_select} in ${missingCombo.name}`;
    } else {
      const missingAddon = addonGroups.find((g) => {
        const count = groupSelectedCount(g.id);
        return (g.min_select > 0 && count < g.min_select) || (g.max_select > 0 && count > g.max_select);
      });
      if (missingAddon) {
        const count = groupSelectedCount(missingAddon.id);
        disabledReason =
          missingAddon.min_select > 0 && count < missingAddon.min_select
            ? `Pick at least ${missingAddon.min_select} in ${missingAddon.name}`
            : `Pick at most ${missingAddon.max_select} in ${missingAddon.name}`;
      }
    }
  }

  return (
    <Dialog isOpen={Boolean(item)} onOpenChange={(o) => !o && onClose()} width={520} purpose="form">
      <Layout
        header={
          <DialogHeader
            title={item.name}
            subtitle={item.is_open_price ? 'Enter price for this item' : `Base ${formatINR(resolvedBaseMinor)}`}
            onOpenChange={(o) => !o && onClose()}
          />
        }
        content={
          <LayoutContent>
          <VStack gap={4}>
            {item.is_open_price && (
              <TextInput
                label="Item Price (₹)"
                placeholder="e.g. 450"
                value={openPriceStr}
                onChange={setOpenPriceStr}
                width="100%"
              />
            )}

            {variations.length > 0 && (
              <Card variant="muted" padding={3}>
                <VStack gap={2}>
                  <HStack justify="between" vAlign="center">
                    <Text weight="semibold" size="sm">Choose Size / Variant</Text>
                    <Badge label="Required" variant="warning" />
                  </HStack>
                  <HStack gap={1.5} wrap="wrap">
                    {variations.map((v) => {
                      const active = variationId === v.id;
                      const vPrice = resolveDisplayPrice(menu, item, v.id, sectionId, channelCode);
                      return (
                        <Button
                          key={v.id}
                          label={v.is_available ? `${v.name} · ${formatINR(vPrice)}` : `${v.name} (Out)`}
                          size="sm"
                          variant={active ? 'primary' : 'secondary'}
                          isDisabled={!v.is_available}
                          onClick={() => handleSelectVariation(v.id)}
                        />
                      );
                    })}
                  </HStack>
                </VStack>
              </Card>
            )}

            {comboGroups.map((cg) => {
              const opts = menu.menu_item_combo_options
                .filter((ci) => ci.combo_group_id === cg.id)
                .sort((a, b) => a.display_order - b.display_order);
              const picked = comboSel[cg.id] ?? [];
              return (
                <Card key={cg.id} variant="muted" padding={3}>
                  <VStack gap={2}>
                    <HStack justify="between" vAlign="center">
                      <Text weight="semibold" size="sm">{cg.name}</Text>
                      <Badge
                        label={cg.min_select > 0 ? `Pick ${cg.min_select}${cg.max_select > cg.min_select ? `–${cg.max_select}` : ''}` : `Optional`}
                        variant={picked.length < cg.min_select ? 'warning' : 'neutral'}
                      />
                    </HStack>
                    <HStack gap={1.5} wrap="wrap">
                      {opts.map((ci) => {
                        const baseItem = menu.items.find((i) => i.id === ci.menu_item_id);
                        const baseVar = ci.menu_item_variation_id ? menu.menu_item_variations.find((v) => v.id === ci.menu_item_variation_id) : undefined;
                        const choiceOut =
                          !baseItem || !baseItem.is_available || Boolean(baseVar && !baseVar.is_available);
                        const label = `${baseItem?.name ?? 'Item'}${baseVar ? ` (${baseVar.name})` : ''}${ci.price_delta_minor > 0 ? ` +${formatINR(ci.price_delta_minor)}` : ''}${choiceOut ? ' (Out)' : ''}`;
                        const active = picked.includes(ci.id);
                        return (
                          <Button
                            key={ci.id}
                            label={label}
                            size="sm"
                            variant={active ? 'primary' : 'secondary'}
                            isDisabled={choiceOut}
                            onClick={() => toggleComboOption(cg.id, ci.id, cg.max_select || 1)}
                          />
                        );
                      })}
                    </HStack>
                  </VStack>
                </Card>
              );
            })}

            {addonGroups.map((g) => {
              const opts = menu.addon_items
                .filter((a) => a.addon_group_id === g.id && a.is_active)
                .sort((a, b) => a.display_order - b.display_order);
              const pickedCount = groupSelectedCount(g.id);
              const limitLabel =
                g.min_select > 0
                  ? `Required · min ${g.min_select}${g.max_select > 0 ? `, max ${g.max_select}` : ''}`
                  : g.max_select > 0
                    ? `Optional · max ${g.max_select}`
                    : 'Optional';
              return (
                <Card key={g.id} variant="muted" padding={3}>
                  <VStack gap={2}>
                    <HStack justify="between" vAlign="center">
                      <Text weight="semibold" size="sm">{g.name}</Text>
                      <Badge
                        label={limitLabel}
                        variant={g.min_select > 0 && pickedCount < g.min_select ? 'warning' : 'neutral'}
                      />
                    </HStack>
                    {g.allow_multiple_per_option ? (
                      <VStack gap={1.5} width="100%">
                        {opts.map((opt) => {
                          const q = addonQty[opt.id] ?? 0;
                          return (
                            <HStack key={opt.id} justify="between" vAlign="center" width="100%">
                              <HStack gap={1.5} vAlign="center">
                                <DietaryIcon type={opt.dietary_type} size="xsm" />
                                <Text size="sm" color={opt.is_available ? 'primary' : 'secondary'}>
                                  {opt.name}{opt.price_minor > 0 ? ` (+${formatINR(opt.price_minor)})` : ''}{!opt.is_available ? ' — Out' : ''}
                                </Text>
                              </HStack>
                              <HStack gap={1} vAlign="center">
                                <IconButton
                                  icon={<Icon icon={Minus} size="xsm" />}
                                  label={`Remove ${opt.name}`}
                                  size="sm"
                                  variant="secondary"
                                  isDisabled={!opt.is_available || q <= 0}
                                  onClick={() => setAddonCount(g.id, opt.id, q - 1, g.max_select, true, g.max_quantity_per_option)}
                                />
                                <Text size="sm" weight="semibold" hasTabularNumbers>{q}</Text>
                                <IconButton
                                  icon={<Icon icon={Plus} size="xsm" />}
                                  label={`Add ${opt.name}`}
                                  size="sm"
                                  variant="secondary"
                                  isDisabled={!opt.is_available || q >= g.max_quantity_per_option || (g.max_select > 0 && pickedCount >= g.max_select)}
                                  onClick={() => setAddonCount(g.id, opt.id, q + 1, g.max_select, true, g.max_quantity_per_option)}
                                />
                              </HStack>
                            </HStack>
                          );
                        })}
                      </VStack>
                    ) : (
                      <HStack gap={1.5} wrap="wrap">
                        {opts.map((opt) => {
                          const active = (addonQty[opt.id] ?? 0) > 0;
                          const label = opt.price_minor > 0 ? `${opt.name} (+${formatINR(opt.price_minor)})` : opt.name;
                          return (
                            <Button
                              key={opt.id}
                              label={opt.is_available ? label : `${opt.name} (Out)`}
                              size="sm"
                              variant={active ? 'primary' : 'secondary'}
                              isDisabled={!opt.is_available}
                              onClick={() => setAddonCount(g.id, opt.id, active ? 0 : 1, g.max_select, false, 1)}
                            />
                          );
                        })}
                      </HStack>
                    )}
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
              <Text weight="semibold">Quantity ({item.unit_label || 'pcs'})</Text>
              {item.allow_decimals ? (
                <TextInput
                  label="Weight / Qty"
                  isLabelHidden
                  value={qtyStr}
                  onChange={setQtyStr}
                  width={120}
                />
              ) : (
                <HStack gap={2} vAlign="center">
                  <IconButton
                    icon={<Icon icon={Minus} size="sm" />}
                    label="Decrease quantity"
                    variant="secondary"
                    size="sm"
                    isDisabled={qtyNum <= 1}
                    onClick={() => setQtyStr(String(Math.max(1, Math.round(qtyNum) - 1)))}
                  />
                  <Text weight="bold" hasTabularNumbers>{Math.round(qtyNum)}</Text>
                  <IconButton
                    icon={<Icon icon={Plus} size="sm" />}
                    label="Increase quantity"
                    variant="secondary"
                    size="sm"
                    onClick={() => setQtyStr(String(Math.round(qtyNum) + 1))}
                  />
                </HStack>
              )}
            </HStack>
          </VStack>
        </LayoutContent>
        }
        footer={
        <LayoutFooter>
          <HStack gap={2} justify="between" vAlign="center" width="100%">
            <Text size="xsm" color="secondary">
              {disabledReason ?? ''}
            </Text>
            <HStack gap={2} hAlign="end">
              <Button label="Cancel" variant="secondary" onClick={onClose} />
              <Button
                label={`Add · ${formatINR(lineTotalMinor)}`}
                variant="primary"
                isDisabled={!canConfirm}
                onClick={() =>
                  onConfirm({
                    variationId,
                    openPriceMinor: item.is_open_price ? Math.max(0, openPriceParsed ?? 0) : null,
                    qtyThousandths,
                    modifiers: chosenModifiers,
                    note: note.trim(),
                  })
                }
              />
            </HStack>
          </HStack>
        </LayoutFooter>
        }
      />
    </Dialog>
  );
}
