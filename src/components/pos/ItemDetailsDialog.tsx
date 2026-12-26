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
import { formatINR, type ModifierGroup } from '../../lib/pos-types.ts';
import { DietaryIcon } from '../DietaryIcon.tsx';
import type { LocalMenuItem } from '../MenuPage.tsx';

export type ExtendedMenuItem = LocalMenuItem & { modifiers_json?: ModifierGroup[] };

export function ItemDetailsDialog({
  item,
  isOpen,
  isFavorite,
  onClose,
  onToggleFavorite,
  onAddToOrder,
}: {
  item: ExtendedMenuItem | null;
  isOpen: boolean;
  isFavorite: boolean;
  onClose: () => void;
  onToggleFavorite: (itemId: string) => void;
  onAddToOrder?: (item: ExtendedMenuItem) => void;
}) {
  if (!item) return null;
  const hasCustomizations = Boolean(item.modifiers_json && item.modifiers_json.length > 0);

  return (
    <Dialog
      isOpen={isOpen}
      onOpenChange={(open) => !open && onClose()}
      purpose="info"
      width={460}
      padding={0}
      aria-label={item.name}
    >
      <Layout
        height="auto"
        header={
          <HStack justify="between" vAlign="center" paddingInline={4} paddingBlockStart={4} paddingBlockEnd={1}>
            <HStack gap={1.5} vAlign="center">
              <DietaryIcon type={item.dietary_type} size={16} />
              {item.short_code && <Badge label={item.short_code.toUpperCase()} variant="neutral" />}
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
                    <Heading level={4} weight="bold">
                      {item.name}
                    </Heading>
                    <Text type="body" weight="semibold" hasTabularNumbers>
                      {formatINR(item.effective_price_minor)}
                    </Text>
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
                    <Text type="body" size="sm" weight="medium">{item.kitchen_station || 'MAIN'}</Text>
                  </VStack>
                  <VStack gap={0}>
                    <Text type="supporting" size="xsm" color="secondary">Base Price</Text>
                    <Text type="body" size="sm" weight="medium" hasTabularNumbers>
                      {formatINR(item.base_price_minor)}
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

              {hasCustomizations && (
                <>
                  <Divider />
                  <VStack gap={2} width="100%">
                    <Text type="label" size="xsm" color="secondary" weight="semibold">
                      MODIFIER GROUPS
                    </Text>
                    {(item.modifiers_json ?? []).map((g, gi) => (
                      <VStack key={gi} gap={1} width="100%">
                        <HStack justify="between" vAlign="center">
                          <Text size="sm" weight="semibold">{g.name}</Text>
                          <Text type="supporting" size="xsm" color="secondary">
                            {g.min_select > 0 ? `Required · max ${g.max_select}` : `Optional · max ${g.max_select}`}
                          </Text>
                        </HStack>
                        <Text type="supporting" size="xsm" color="secondary">
                          {g.options
                            .map((o) => (o.price_delta_minor > 0 ? `${o.name} (+${formatINR(o.price_delta_minor)})` : o.name))
                            .join(' · ')}
                        </Text>
                      </VStack>
                    ))}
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
