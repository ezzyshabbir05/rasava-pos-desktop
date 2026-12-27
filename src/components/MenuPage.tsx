import { useMemo, useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, StackItem, VStack } from '@astryxdesign/core/Layout';
import { Section } from '@astryxdesign/core/Section';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Switch } from '@astryxdesign/core/Switch';
import { paginateData, pixel, proportional, Table, type TableColumn } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Token } from '@astryxdesign/core/Token';
import { useToast } from '@astryxdesign/core/Toast';
import { BookOpenText, Search } from 'lucide-react';
import {
  getItemPriceLabel,
  type LocalMenuItem,
  type LocalMenuPayload,
} from '../lib/pos-types.ts';
import { DietaryIcon } from './DietaryIcon.tsx';
import { TablePagination } from './ui/TablePagination.tsx';

export type { LocalMenuCategory, LocalMenuItem, LocalMenuPayload } from '../lib/pos-types.ts';

export function MenuPage({
  menu,
  onSyncNow,
  onToggleAvailability,
}: {
  menu: LocalMenuPayload;
  onSyncNow: () => void;
  onToggleAvailability: (itemId: string, nextAvail: boolean, autoTurnOnAt?: string | null) => Promise<void>;
}) {
  const toast = useToast();
  const [selectedCat, setSelectedCat] = useState('all');
  const [stockFilter, setStockFilter] = useState<'all' | 'available' | 'unavailable'>('all');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return menu.items.filter((i) => {
      if (selectedCat !== 'all' && i.category_id !== selectedCat) return false;
      if (stockFilter === 'available' && !i.is_available) return false;
      if (stockFilter === 'unavailable' && i.is_available) return false;
      if (!q) return true;
      return (
        i.name.toLowerCase().includes(q) ||
        (i.short_code?.toLowerCase().includes(q) ?? false) ||
        i.category_name.toLowerCase().includes(q)
      );
    });
  }, [menu.items, search, selectedCat, stockFilter]);

  const safePage = Math.min(page, Math.max(1, Math.ceil(filtered.length / pageSize)));
  const pagedRows = useMemo(
    () => paginateData(filtered, safePage, pageSize),
    [filtered, pageSize, safePage],
  );

  if (menu.items.length === 0) {
    return (
      <EmptyState
        title="No Menu Items Synced Yet"
        description="Build this outlet's menu on app.rasava.in — dishes, variations, add-ons, and area prices sync here automatically."
        icon={<Icon icon={BookOpenText} size="lg" />}
        actions={<Button label="Sync Now" variant="secondary" clickAction={onSyncNow} />}
      />
    );
  }

  const columns: TableColumn<LocalMenuItem>[] = [
    {
      key: 'name',
      header: 'Dish',
      width: proportional(1.5, { minWidth: 240 }),
      renderCell: (i) => {
        const varCount = menu.item_variations.filter((v) => v.item_id === i.id && v.is_active).length;
        const overrideCount = menu.price_overrides.filter((p) => p.item_id === i.id).length;
        return (
          <HStack gap={2} vAlign="start">
            <DietaryIcon type={i.dietary_type} size="xsm" />
            <StackItem size="fill">
              <VStack gap={0.5} width="100%">
                <HStack gap={1.5} vAlign="center" wrap="wrap">
                  <Text weight="medium" size="sm">{i.name}</Text>
                  {i.short_code && (
                    <Text type="supporting" color="secondary" size="xsm">#{i.short_code}</Text>
                  )}
                  {i.item_type === 'COMBO' && <Token label="Combo" color="purple" size="sm" />}
                  {varCount > 0 && <Token label={`${varCount} var`} color="gray" size="sm" />}
                  {overrideCount > 0 && <Token label={`${overrideCount} price`} color="blue" size="sm" />}
                </HStack>
                <Text type="supporting" color="secondary" size="xsm">
                  {i.kitchen_station} · {i.order_types.map((t) => t.replace('_', ' ')).join(', ')}
                </Text>
              </VStack>
            </StackItem>
          </HStack>
        );
      },
    },
    {
      key: 'category_name',
      header: 'Category',
      width: pixel(160),
      renderCell: (i) => <Text color="secondary" size="sm" maxLines={1}>{i.category_name}</Text>,
    },
    {
      key: 'base_price_minor',
      header: 'Price',
      width: pixel(160),
      renderCell: (i) => (
        <Text weight="semibold" size="sm" hasTabularNumbers>
          {getItemPriceLabel(menu, i, null, 'DINE_IN')}
        </Text>
      ),
    },
    {
      key: 'is_available',
      header: 'Stock (86 Toggle)',
      width: pixel(170),
      renderCell: (i) => (
        <Switch
          label={i.is_available ? 'In Stock' : '86 / Out'}
          value={i.is_available}
          isDisabled={togglingId === i.id}
          onChange={async (checked) => {
            setTogglingId(i.id);
            try {
              await onToggleAvailability(i.id, checked, null);
            } catch (e) {
              toast({ type: 'error', body: e instanceof Error ? e.message : 'Update failed' });
            } finally {
              setTogglingId(null);
            }
          }}
        />
      ),
    },
  ];

  return (
    <VStack gap={4}>
      <Banner
        status="info"
        title="Managed on app.rasava.in"
        description="Edit dishes, variations, add-on groups, and prices in the Cloud Owner Dashboard. You can toggle 86 (Out of Stock) anytime right here, even offline."
      />

      <Grid columns={{ minWidth: 200, max: 3, repeat: 'fit' }} gap={3}>
        <TextInput
          label="Search"
          placeholder="Name or #short code"
          value={search}
          onChange={(v) => {
            setSearch(v);
            setPage(1);
          }}
          startIcon={Search}
          hasClear
        />
        <Selector
          label="Category"
          options={[
            { value: 'all', label: `All Categories (${menu.categories.length})` },
            ...menu.categories.map((c) => ({ value: c.id, label: c.name })),
          ]}
          value={selectedCat}
          onChange={(v) => {
            setSelectedCat(v || 'all');
            setPage(1);
          }}
        />
        <VStack gap={1}>
          <Text size="sm" weight="medium">Availability</Text>
          <SegmentedControl
            label="Stock filter"
            value={stockFilter}
            onChange={(v) => {
              setStockFilter(v as 'all' | 'available' | 'unavailable');
              setPage(1);
            }}
          >
            <SegmentedControlItem label="All" value="all" />
            <SegmentedControlItem label="In Stock" value="available" />
            <SegmentedControlItem label="86'd" value="unavailable" />
          </SegmentedControl>
        </VStack>
      </Grid>

      <Section variant="section" padding={0}>
        <Table<LocalMenuItem> data={pagedRows} columns={columns} idKey="id" hasHover />
        <TablePagination
          page={safePage}
          pageSize={pageSize}
          totalItems={filtered.length}
          onPageChange={setPage}
          onPageSizeChange={(n) => {
            setPageSize(n);
            setPage(1);
          }}
        />
      </Section>
    </VStack>
  );
}
