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
import { Minus, Plus } from '../icons.tsx';
import {
  formatAddonRuleLabel,
  formatINR,
  getApplicableAddonGroups,
  getEffectiveMinChoices,
  isScheduleIdActiveNow,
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

const MAX_REPEAT_QTY = 10;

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
  const [addonQty, setAddonQty] = useState<Record<string, number>>({});
  const [openPriceStr, setOpenPriceStr] = useState('');
  const [note, setNote] = useState('');

  const variations = useMemo(
    () =>
      item && item.has_variations
        ? menu.menu_item_variations
            .filter((v) => v.menu_item_id === item.id && v.is_active && isScheduleIdActiveNow(menu, v.schedule_id))
            .sort((a, b) => a.display_order - b.display_order)
        : [],
    [item, menu],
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

    // Pre-select default add-on options
    const nextAddons: Record<string, number> = {};
    const groups = getApplicableAddonGroups(menu, item.id, defaultVar ? defaultVar.id : null);
    for (const g of groups) {
      const defaults = menu.addon_options.filter(
        (a) => a.addon_group_id === g.id && a.is_active && a.is_available && a.is_default,
      );
      let added = 0;
      for (const d of defaults) {
        if (g.max_choices !== null && added >= g.max_choices) break;
        nextAddons[d.id] = 1;
        added += 1;
      }
    }
    setAddonQty(nextAddons);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.id, initialQty, initialVariationId]);

  const addonGroups = useMemo(
    () => (item ? getApplicableAddonGroups(menu, item.id, variationId) : []),
    [item, menu, variationId],
  );

  const handleSelectVariation = (vid: string) => {
    setVariationId(vid);
    if (!item) return;
    const prevValidGroupIds = new Set(getApplicableAddonGroups(menu, item.id, variationId).map((g) => g.id));
    const nextGroups = getApplicableAddonGroups(menu, item.id, vid);
    const nextGroupIds = new Set(nextGroups.map((g) => g.id));
    setAddonQty((prev) => {
      const next: Record<string, number> = {};
      for (const [oid, q] of Object.entries(prev)) {
        const ao = menu.addon_options.find((a) => a.id === oid);
        if (ao && nextGroupIds.has(ao.addon_group_id)) next[oid] = q;
      }
      // Pre-select default options for newly applicable variation-specific groups.
      for (const g of nextGroups) {
        if (prevValidGroupIds.has(g.id)) continue;
        const defaults = menu.addon_options.filter(
          (a) => a.addon_group_id === g.id && a.is_active && a.is_available && a.is_default,
        );
        for (const d of defaults) {
          if (g.max_choices === 1 && !g.allow_repeat) {
            next[d.id] = 1;
            break;
          }
          next[d.id] = 1;
        }
      }
      return next;
    });
  };

  const groupSelectedCount = (groupId: string) =>
    menu.addon_options
      .filter((a) => a.addon_group_id === groupId)
      .reduce((sum, a) => sum + (addonQty[a.id] ?? 0), 0);

  const setAddonCount = (
    groupId: string,
    optionId: string,
    nextVal: number,
    maxChoices: number | null,
    allowRepeat: boolean,
    maxQtyPerOption?: number | null,
  ) => {
    const perOptLimit = Math.max(1, maxQtyPerOption ?? MAX_REPEAT_QTY);
    setAddonQty((prev) => {
      const next = { ...prev };
      const curr = prev[optionId] ?? 0;
      if (maxChoices === 1 && !allowRepeat) {
        for (const a of menu.addon_options) {
          if (a.addon_group_id === groupId) delete next[a.id];
        }
        if (nextVal > 0) next[optionId] = 1;
        return next;
      }
      const clamped = Math.max(0, Math.min(allowRepeat ? perOptLimit : 1, nextVal));
      const othersTotal = menu.addon_options
        .filter((a) => a.addon_group_id === groupId && a.id !== optionId)
        .reduce((sum, a) => sum + (prev[a.id] ?? 0), 0);
      if (maxChoices !== null && othersTotal + clamped > maxChoices && clamped > curr) {
        return prev;
      }
      if (clamped === 0) delete next[optionId];
      else next[optionId] = clamped;
      return next;
    });
  };

  const chosenModifiers = useMemo<SelectedModifier[]>(() => {
    const out: SelectedModifier[] = [];
    for (const g of addonGroups) {
      const opts = menu.addon_options.filter((a) => a.addon_group_id === g.id && a.is_active);
      for (const a of opts) {
        const q = addonQty[a.id] ?? 0;
        if (q > 0) {
          out.push({
            addon_option_id: a.id,
            group_id: g.id,
            group_name: g.name,
            name: a.name,
            price_delta_minor: a.price_minor,
            qty: q,
          });
        }
      }
    }
    return out;
  }, [addonGroups, addonQty, menu.addon_options]);

  if (!item) return null;

  const rawQtyNum = qtyStr.trim() === '' ? NaN : Number(qtyStr);
  const qtyValid =
    Number.isFinite(rawQtyNum) &&
    rawQtyNum > 0 &&
    (item.allow_decimals || Number.isInteger(rawQtyNum));
  const qtyThousandths = qtyValid ? Math.round(rawQtyNum * 1000) : 0;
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
    const minReq = getEffectiveMinChoices(g);
    if (minReq > 0 && count < minReq) return false;
    if (g.max_choices !== null && count > g.max_choices) return false;
    return true;
  });
  const openPriceValid = !item.is_open_price || (openPriceParsed !== null && openPriceParsed >= 0);

  const canConfirm = variationValid && addonsValid && openPriceValid && qtyValid && qtyThousandths > 0;
  let disabledReason: string | null = null;
  if (!qtyValid) {
    disabledReason = item.allow_decimals ? 'Enter a valid quantity (> 0)' : 'Enter a whole number quantity';
  } else if (!openPriceValid) {
    disabledReason = 'Enter a valid item price';
  } else if (!variationValid) {
    disabledReason = 'Select an available size';
  } else {
    const missingAddon = addonGroups.find((g) => {
      const count = groupSelectedCount(g.id);
      const minReq = getEffectiveMinChoices(g);
      return (minReq > 0 && count < minReq) || (g.max_choices !== null && count > g.max_choices);
    });
    if (missingAddon) {
      const count = groupSelectedCount(missingAddon.id);
      const minReq = getEffectiveMinChoices(missingAddon);
      disabledReason =
        minReq > 0 && count < minReq
          ? `Choose at least ${minReq} in ${missingAddon.name}`
          : `Pick up to ${missingAddon.max_choices} in ${missingAddon.name}`;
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
                      <Text weight="semibold" size="sm">Choose Size</Text>
                      <Badge label="Required" variant="warning" />
                    </HStack>
                    <HStack gap={1.5} wrap="wrap">
                      {variations.map((v) => {
                        const active = variationId === v.id;
                        const vPrice = resolveDisplayPrice(menu, item, v.id, sectionId, channelCode);
                        return (
                          <Button
                            key={v.id}
                            label={v.is_available ? `${v.name} · ${formatINR(vPrice)}` : `${v.name} (Unavailable)`}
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

              {addonGroups.map((g) => {
                const opts = menu.addon_options
                  .filter((a) => a.addon_group_id === g.id && a.is_active)
                  .sort((a, b) => a.display_order - b.display_order);
                const pickedCount = groupSelectedCount(g.id);
                return (
                  <Card key={g.id} variant="muted" padding={3}>
                    <VStack gap={2}>
                      <HStack justify="between" vAlign="center">
                        <VStack gap={0}>
                          <Text weight="semibold" size="sm">{g.name}</Text>
                          {g.description && (
                            <Text type="supporting" size="xsm" color="secondary">{g.description}</Text>
                          )}
                        </VStack>
                        <Badge
                          label={formatAddonRuleLabel(g)}
                          variant={getEffectiveMinChoices(g) > 0 && pickedCount < getEffectiveMinChoices(g) ? 'warning' : 'neutral'}
                        />
                      </HStack>
                      {g.allow_repeat ? (
                        <VStack gap={1.5} width="100%">
                          {opts.map((opt) => {
                            const q = addonQty[opt.id] ?? 0;
                            const optMax = Math.max(1, g.max_qty_per_option ?? MAX_REPEAT_QTY);
                            return (
                              <HStack key={opt.id} justify="between" vAlign="center" width="100%">
                                <HStack gap={1.5} vAlign="center">
                                  <DietaryIcon type={opt.dietary_type} size="xsm" />
                                  <Text size="sm" color={opt.is_available ? 'primary' : 'secondary'}>
                                    {opt.name}
                                    {opt.price_minor > 0 ? ` (+${formatINR(opt.price_minor)})` : ''}
                                    {!opt.is_available ? ' — Unavailable' : ''}
                                  </Text>
                                </HStack>
                                <HStack gap={1} vAlign="center">
                                  <IconButton
                                    icon={<Icon icon={Minus} size="xsm" />}
                                    label={`Remove ${opt.name}`}
                                    size="sm"
                                    variant="secondary"
                                    isDisabled={!opt.is_available || q <= 0}
                                    onClick={() => setAddonCount(g.id, opt.id, q - 1, g.max_choices, true, optMax)}
                                  />
                                  <Text size="sm" weight="semibold" hasTabularNumbers>{q}</Text>
                                  <IconButton
                                    icon={<Icon icon={Plus} size="xsm" />}
                                    label={`Add ${opt.name}`}
                                    size="sm"
                                    variant="secondary"
                                    isDisabled={
                                      !opt.is_available ||
                                      q >= optMax ||
                                      (g.max_choices !== null && pickedCount >= g.max_choices)
                                    }
                                    onClick={() => setAddonCount(g.id, opt.id, q + 1, g.max_choices, true, optMax)}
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
                                label={opt.is_available ? label : `${opt.name} (Unavailable)`}
                                icon={<DietaryIcon type={opt.dietary_type} size="xsm" />}
                                size="sm"
                                variant={active ? 'primary' : 'secondary'}
                                isDisabled={!opt.is_available}
                                onClick={() => setAddonCount(g.id, opt.id, active ? 0 : 1, g.max_choices, false)}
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
                    {cookingPresets.map((preset) => {
                      const tokens = note.split(',').map((s) => s.trim()).filter(Boolean);
                      const isActive = tokens.includes(preset);
                      return (
                        <Button
                          key={preset}
                          label={preset}
                          size="sm"
                          variant={isActive ? 'primary' : 'secondary'}
                          onClick={() =>
                            setNote((prev) => {
                              const parts = prev.split(',').map((s) => s.trim()).filter(Boolean);
                              return parts.includes(preset)
                                ? parts.filter((s) => s !== preset).join(', ')
                                : [...parts, preset].join(', ');
                            })
                          }
                        />
                      );
                    })}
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
                      isDisabled={!Number.isFinite(rawQtyNum) || rawQtyNum <= 1}
                      onClick={() =>
                        setQtyStr(String(Math.max(1, Math.round(Number.isFinite(rawQtyNum) ? rawQtyNum : 1) - 1)))
                      }
                    />
                    <Text weight="bold" hasTabularNumbers>
                      {Number.isFinite(rawQtyNum) && rawQtyNum > 0 ? Math.round(rawQtyNum) : 1}
                    </Text>
                    <IconButton
                      icon={<Icon icon={Plus} size="sm" />}
                      label="Increase quantity"
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        setQtyStr(String(Math.round(Number.isFinite(rawQtyNum) && rawQtyNum > 0 ? rawQtyNum : 0) + 1))
                      }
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
