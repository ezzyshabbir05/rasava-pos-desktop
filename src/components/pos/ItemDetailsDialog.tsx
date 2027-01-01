import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Divider } from '@astryxdesign/core/Divider';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, Layout, LayoutContent, StackItem, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { Plus, SlidersHorizontal } from '../icons.tsx';
import {
  computeAutoRestorePreset,
  formatAddonRuleLabel,
  formatINR,
  getApplicableAddonGroups,
  getItemPriceLabel,
  type LocalMenuItem,
  type LocalMenuPayload,
} from '../../lib/pos-types.ts';
import { DietaryIcon } from '../DietaryIcon.tsx';

export function ItemDetailsDialog({
  item,
  menu,
  isOpen,
  onClose,
  onToggleStock,
  onAddToOrder,
}: {
  item: LocalMenuItem | null;
  menu: LocalMenuPayload;
  isOpen: boolean;
  onClose: () => void;
  onToggleStock?: (item: LocalMenuItem, nextAvail: boolean, autoTurnOnAt: string | null) => void;
  onAddToOrder?: (item: LocalMenuItem) => void;
}) {
  if (!item) return null;
  const variations = item.has_variations
    ? menu.menu_item_variations
        .filter((v) => v.menu_item_id === item.id && v.is_active)
        .sort((a, b) => Number(b.is_default) - Number(a.is_default) || a.display_order - b.display_order)
    : [];
  const addonGroups = getApplicableAddonGroups(menu, item.id, variations[0]?.id ?? null);
  const hasCustomizations = item.has_variations || addonGroups.length > 0 || item.is_open_price;
  const priceLabel = getItemPriceLabel(menu, item, null, 'DINE_IN');

  return (
    <Dialog
      isOpen={isOpen}
      onOpenChange={(open) => !open && onClose()}
      purpose="info"
      width={480}
    >
      <Layout
        header={
          <DialogHeader
            title={item.name}
            subtitle={priceLabel}
            startContent={<DietaryIcon type={item.dietary_type} size="sm" />}
            onOpenChange={(open) => !open && onClose()}
          />
        }
        content={
          <LayoutContent>
            <VStack gap={3} width="100%">
              <HStack justify="between" vAlign="start" width="100%" gap={3}>
                <StackItem size="fill">
                  <VStack gap={1} width="100%">
                    {(item.short_code || !item.is_available) && (
                      <Text type="supporting" size="xsm" color="secondary" weight="semibold">
                        {[
                          item.short_code ? `#${item.short_code.toUpperCase()}` : '',
                          !item.is_available ? 'Unavailable' : '',
                        ].filter(Boolean).join(' · ')}
                      </Text>
                    )}
                    {item.description && (
                      <Text type="supporting" size="sm" color="secondary">{item.description}</Text>
                    )}
                  </VStack>
                </StackItem>

                {item.is_available && onAddToOrder && (
                  <Button
                    label={hasCustomizations ? 'Customize' : 'Add'}
                    variant="primary"
                    size="sm"
                    icon={<Icon icon={hasCustomizations ? SlidersHorizontal : Plus} size="xsm" />}
                    onClick={() => {
                      onAddToOrder(item);
                      onClose();
                    }}
                  />
                )}
              </HStack>

              {item.tags.length > 0 && (
                <Text type="supporting" size="xsm" color="secondary">
                  {item.tags.map((tag) => tag.replace('_', ' ')).join(' · ')}
                </Text>
              )}

              <Divider />

              <VStack gap={2} width="100%">
                <Text type="label" size="xsm" color="secondary" weight="semibold">
                  ITEM PROPERTIES
                </Text>
                <Grid columns={2} gap={3} width="100%">
                  <VStack gap={0}>
                    <Text type="supporting" size="xsm" color="secondary">Category</Text>
                    <Text type="body" size="sm" weight="medium">{item.category_name}</Text>
                  </VStack>
                  <VStack gap={0}>
                    <Text type="supporting" size="xsm" color="secondary">Kitchen Station</Text>
                    <Text type="body" size="sm" weight="medium">{item.kitchen_station || 'KITCHEN'}</Text>
                  </VStack>
                  <VStack gap={0}>
                    <Text type="supporting" size="xsm" color="secondary">Prep Time</Text>
                    <Text type="body" size="sm" weight="medium">
                      {item.prep_time_minutes ? `${item.prep_time_minutes} min` : 'Standard'}
                    </Text>
                  </VStack>
                  <VStack gap={0}>
                    <Text type="supporting" size="xsm" color="secondary">Packing Charge</Text>
                    <Text type="body" size="sm" weight="medium" hasTabularNumbers>
                      {item.packing_charge_minor > 0
                        ? `${formatINR(item.packing_charge_minor)} (${item.packing_charge_mode === 'FLAT' ? 'flat' : 'per item'})`
                        : 'None'}
                    </Text>
                  </VStack>
                  <VStack gap={0}>
                    <Text type="supporting" size="xsm" color="secondary">Availability</Text>
                    <Text type="body" size="sm" weight="medium">
                      {item.is_available ? 'Available' : 'Unavailable'}
                    </Text>
                  </VStack>
                </Grid>
              </VStack>

              {onToggleStock && (
                <>
                  <Divider />
                  <VStack gap={1.5} width="100%">
                    <Text type="label" size="xsm" color="secondary" weight="semibold">
                      AVAILABILITY
                    </Text>
                    {item.is_available ? (
                      <HStack gap={1.5} wrap="wrap">
                        <Button label="Pause 30m" size="sm" variant="secondary" onClick={() => { onToggleStock(item, false, computeAutoRestorePreset('30m')); onClose(); }} />
                        <Button label="Pause 1h" size="sm" variant="secondary" onClick={() => { onToggleStock(item, false, computeAutoRestorePreset('1h')); onClose(); }} />
                        <Button label="Pause 2h" size="sm" variant="secondary" onClick={() => { onToggleStock(item, false, computeAutoRestorePreset('2h')); onClose(); }} />
                        <Button label="Pause 4h" size="sm" variant="secondary" onClick={() => { onToggleStock(item, false, computeAutoRestorePreset('4h')); onClose(); }} />
                        <Button label="Until Tomorrow 6 AM" size="sm" variant="secondary" onClick={() => { onToggleStock(item, false, computeAutoRestorePreset('tomorrow6am')); onClose(); }} />
                        <Button label="Mark Unavailable" size="sm" variant="secondary" onClick={() => { onToggleStock(item, false, null); onClose(); }} />
                      </HStack>
                    ) : (
                      <Button label="Mark Available" size="sm" variant="primary" onClick={() => { onToggleStock(item, true, null); onClose(); }} />
                    )}
                  </VStack>
                </>
              )}

              {variations.length > 0 && (
                <>
                  <Divider />
                  <VStack gap={1.5} width="100%">
                    <Text type="label" size="xsm" color="secondary" weight="semibold">
                      VARIATIONS
                    </Text>
                    {variations.map((v) => (
                      <HStack key={v.id} justify="between" vAlign="center" width="100%">
                        <Text size="sm" weight="medium">
                          {v.name}{v.is_default ? ' (Default)' : ''}{!v.is_available ? ' — Unavailable' : ''}
                        </Text>
                        <Text size="sm" hasTabularNumbers>{formatINR(v.price_minor)}</Text>
                      </HStack>
                    ))}
                  </VStack>
                </>
              )}

              {addonGroups.length > 0 && (
                <>
                  <Divider />
                  <VStack gap={2} width="100%">
                    <Text type="label" size="xsm" color="secondary" weight="semibold">
                      ADD-ON GROUPS
                    </Text>
                    {addonGroups.map((g) => {
                      const opts = menu.addon_options.filter((a) => a.addon_group_id === g.id && a.is_active);
                      return (
                        <VStack key={g.id} gap={0.5} width="100%">
                          <HStack justify="between" vAlign="center">
                            <Text size="sm" weight="semibold">{g.name}</Text>
                            <Text type="supporting" size="xsm" color="secondary">
                              {formatAddonRuleLabel(g)}
                            </Text>
                          </HStack>
                          <Text type="supporting" size="xsm" color="secondary">
                            {opts
                              .map((o) => `${o.name}${o.price_minor > 0 ? ` (+${formatINR(o.price_minor)})` : ''}${!o.is_available ? ' (Unavailable)' : ''}`)
                              .join(' · ')}
                          </Text>
                        </VStack>
                      );
                    })}
                  </VStack>
                </>
              )}
            </VStack>
          </LayoutContent>
        }
      />
    </Dialog>
  );
}
