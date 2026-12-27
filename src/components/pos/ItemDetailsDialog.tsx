import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Dialog } from '@astryxdesign/core/Dialog';
import { Divider } from '@astryxdesign/core/Divider';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { HStack, Layout, LayoutContent, StackItem, VStack } from '@astryxdesign/core/Layout';
import { Heading, Text } from '@astryxdesign/core/Text';
import { Plus, SlidersHorizontal, Star, X } from 'lucide-react';
import {
  computeAutoRestorePreset,
  formatINR,
  getApplicableAddonGroups,
  getItemPriceLabel,
  type LocalMenuItem,
  type LocalMenuPayload,
} from '../../lib/pos-types.ts';
import { DietaryIcon } from '../DietaryIcon.tsx';

export type ExtendedMenuItem = LocalMenuItem;

export function ItemDetailsDialog({
  item,
  menu,
  isOpen,
  isFavorite,
  onClose,
  onToggleFavorite,
  onToggleStock,
  onAddToOrder,
}: {
  item: LocalMenuItem | null;
  menu: LocalMenuPayload;
  isOpen: boolean;
  isFavorite: boolean;
  onClose: () => void;
  onToggleFavorite: (itemId: string) => void;
  onToggleStock?: (item: LocalMenuItem, nextAvail: boolean, autoTurnOnAt: string | null) => void;
  onAddToOrder?: (item: LocalMenuItem) => void;
}) {
  if (!item) return null;
  const variations = item.has_variations
    ? menu.item_variations.filter((v) => v.item_id === item.id && v.is_active)
    : [];
  const addonGroups = getApplicableAddonGroups(menu, item.id, variations[0]?.id ?? null);
  const hasCustomizations = item.has_variations || item.item_type === 'COMBO' || addonGroups.length > 0 || item.is_open_price;
  const priceLabel = getItemPriceLabel(menu, item, null, 'DINE_IN');

  return (
    <Dialog
      isOpen={isOpen}
      onOpenChange={(open) => !open && onClose()}
      purpose="info"
      width={480}
      padding={0}
      aria-label={item.name}
    >
      <Layout
        height="auto"
        header={
          <HStack justify="between" vAlign="center" paddingInline={4} paddingBlockStart={4} paddingBlockEnd={1}>
            <HStack gap={1.5} vAlign="center">
              <DietaryIcon type={item.dietary_type} size="sm" />
              {item.short_code && <Badge label={item.short_code.toUpperCase()} variant="neutral" />}
              {item.item_type === 'COMBO' && <Badge label="COMBO" variant="info" />}
            </HStack>
            <HStack gap={1} vAlign="center">
              <IconButton
                icon={<Icon icon={Star} size="sm" color={isFavorite ? 'accent' : 'secondary'} />}
                label={isFavorite ? 'Remove from Favourites' : 'Mark as Favourite'}
                variant="ghost"
                size="sm"
                onClick={() => onToggleFavorite(item.id)}
              />
              <IconButton
                icon={<Icon icon={X} size="sm" />}
                label="Close item details"
                variant="ghost"
                size="sm"
                onClick={onClose}
              />
            </HStack>
          </HStack>
        }
        content={
          <LayoutContent padding={4} isScrollable>
            <VStack gap={3} width="100%">
              <HStack justify="between" vAlign="start" width="100%" gap={3}>
                <StackItem size="fill">
                  <VStack gap={0.5} width="100%">
                    <Heading level={4} weight="bold">{item.name}</Heading>
                    <Text type="body" weight="semibold" hasTabularNumbers>{priceLabel}</Text>
                    {item.description && (
                      <Text type="supporting" size="sm" color="secondary">{item.description}</Text>
                    )}
                  </VStack>
                </StackItem>

                {!item.is_available ? (
                  <Badge label="Out of Stock" variant="error" />
                ) : (
                  onAddToOrder && (
                    <Button
                      label={hasCustomizations ? 'Customise' : 'ADD'}
                      variant="primary"
                      size="sm"
                      icon={<Icon icon={hasCustomizations ? SlidersHorizontal : Plus} size="xsm" />}
                      onClick={() => {
                        onAddToOrder(item);
                        onClose();
                      }}
                    />
                  )
                )}
              </HStack>

              {item.tags.length > 0 && (
                <HStack gap={1.5} wrap="wrap">
                  {item.tags.map((tag) => (
                    <Badge key={tag} label={tag.replace('_', ' ')} variant="neutral" />
                  ))}
                </HStack>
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
                    <Text type="supporting" size="xsm" color="secondary">Unit / Prep</Text>
                    <Text type="body" size="sm" weight="medium">
                      {item.unit_label}{item.prep_time_min ? ` · ${item.prep_time_min} min` : ''}
                    </Text>
                  </VStack>
                  <VStack gap={0}>
                    <Text type="supporting" size="xsm" color="secondary">Packing Charge</Text>
                    <Text type="body" size="sm" weight="medium" hasTabularNumbers>
                      {item.container_charge_minor > 0
                        ? `${formatINR(item.container_charge_minor)} (${item.container_charge_mode === 'FLAT' ? 'flat' : 'per item'})`
                        : 'None'}
                    </Text>
                  </VStack>
                  <VStack gap={0}>
                    <Text type="supporting" size="xsm" color="secondary">Order Types</Text>
                    <Text type="body" size="sm" weight="medium">
                      {item.order_types.map((t) => t.replace('_', ' ')).join(', ')}
                    </Text>
                  </VStack>
                  <VStack gap={0}>
                    <Text type="supporting" size="xsm" color="secondary">Availability</Text>
                    <Text type="body" size="sm" weight="medium">
                      {item.is_available ? 'In Stock' : 'Out of Stock (86)'}
                    </Text>
                  </VStack>
                </Grid>
              </VStack>

              {onToggleStock && (
                <>
                  <Divider />
                  <VStack gap={1.5} width="100%">
                    <Text type="label" size="xsm" color="secondary" weight="semibold">
                      QUICK STOCK CONTROL
                    </Text>
                    {item.is_available ? (
                      <HStack gap={1.5} wrap="wrap">
                        <Button label="86 for 2h" size="sm" variant="secondary" onClick={() => { onToggleStock(item, false, computeAutoRestorePreset('2h')); onClose(); }} />
                        <Button label="86 for 4h" size="sm" variant="secondary" onClick={() => { onToggleStock(item, false, computeAutoRestorePreset('4h')); onClose(); }} />
                        <Button label="Until Tomorrow 6 AM" size="sm" variant="secondary" onClick={() => { onToggleStock(item, false, computeAutoRestorePreset('tomorrow6am')); onClose(); }} />
                        <Button label="86 Manually" size="sm" variant="secondary" onClick={() => { onToggleStock(item, false, null); onClose(); }} />
                      </HStack>
                    ) : (
                      <Button label="Mark Back In Stock" size="sm" variant="primary" onClick={() => { onToggleStock(item, true, null); onClose(); }} />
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
                          {v.name}{v.is_default ? ' (Default)' : ''}{!v.is_available ? ' — 86' : ''}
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
                      const opts = menu.addon_items.filter((a) => a.group_id === g.id && a.is_active);
                      return (
                        <VStack key={g.id} gap={0.5} width="100%">
                          <HStack justify="between" vAlign="center">
                            <Text size="sm" weight="semibold">{g.name}</Text>
                            <Text type="supporting" size="xsm" color="secondary">
                              {g.min_select > 0 ? `Required · max ${g.max_select || '∞'}` : `Optional · max ${g.max_select || '∞'}`}
                            </Text>
                          </HStack>
                          <Text type="supporting" size="xsm" color="secondary">
                            {opts
                              .map((o) => `${o.name}${o.price_minor > 0 ? ` (+${formatINR(o.price_minor)})` : ''}${!o.is_available ? ' [86]' : ''}`)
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
