import { useMemo, useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Section } from '@astryxdesign/core/Section';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Switch } from '@astryxdesign/core/Switch';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Token } from '@astryxdesign/core/Token';
import { useToast } from '@astryxdesign/core/Toast';
import { BookOpenText, Search } from 'lucide-react';
import { DietaryIcon } from './DietaryIcon.tsx';

export interface LocalMenuCategory {
  id: string;
  name: string;
  display_order: number;
}

export interface LocalMenuItem extends Record<string, unknown> {
  id: string;
  category_id: string;
  category_name: string;
  name: string;
  short_code: string | null;
  dietary_type: string;
  base_price_minor: number;
  effective_price_minor: number;
  kitchen_station: string;
  is_available: boolean;
  has_override: boolean;
}

export interface LocalMenuPayload {
  categories: LocalMenuCategory[];
  items: LocalMenuItem[];
  price_overrides: Array<{
    id: string;
    item_id: string;
    section_id: string | null;
    channel_code: string | null;
    price_minor: number;
  }>;
}

function formatINR(paise: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
  }).format((paise || 0) / 100);
}

export function MenuPage({
  menu,
  onSyncNow,
  onToggleAvailability,
}: {
  menu: LocalMenuPayload;
  onSyncNow: () => void;
  onToggleAvailability: (itemId: string, nextAvail: boolean) => Promise<void>;
}) {
  const toast = useToast();
  const [selectedCat, setSelectedCat] = useState('all');
  const [stockFilter, setStockFilter] = useState<'all' | 'available' | 'unavailable'>('all');
  const [search, setSearch] = useState('');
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

  if (menu.items.length === 0) {
    return (
      <EmptyState
        title="No Menu Items Synced Yet"
        description="Build your Master Menu on app.rasava.in — dishes, modifiers, and outlet prices sync here automatically."
        icon={<Icon icon={BookOpenText} size="lg" />}
        actions={<Button label="Sync Now" variant="secondary" clickAction={onSyncNow} />}
      />
    );
  }

  const columns: TableColumn<LocalMenuItem>[] = [
    {
      key: 'name',
      header: 'Dish',
      width: proportional(1.5, { minWidth: 220 }),
      renderCell: (i) => {
        const overrideCount = menu.price_overrides.filter((p) => p.item_id === i.id).length;
        return (
          <VStack gap={0.5}>
            <HStack gap={2} vAlign="center">
              <DietaryIcon type={i.dietary_type} size={15} />
              <Text weight="semibold">{i.name}</Text>
              {i.short_code && <Text type="code" size="sm">#{i.short_code}</Text>}
              {overrideCount > 0 && <Token label={`${overrideCount} area/ch`} color="blue" size="sm" />}
            </HStack>
            <Text type="supporting" color="secondary">{i.category_name} · {i.kitchen_station}</Text>
          </VStack>
        );
      },
    },
    {
      key: 'effective_price_minor',
      header: 'Price',
      width: pixel(130),
      renderCell: (i) => <Text weight="semibold">{formatINR(i.effective_price_minor)}</Text>,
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
              await onToggleAvailability(i.id, checked);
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
        description="Edit dishes, prices, and modifiers in the Cloud Owner Dashboard. You can toggle 86 (Out of Stock) anytime right here, even offline."
      />

      <Grid columns={{ minWidth: 200, max: 3, repeat: 'fit' }} gap={3}>
        <TextInput label="Search" placeholder="Name or #short code" value={search} onChange={setSearch} startIcon={Search} />
        <Selector
          label="Category"
          options={[
            { value: 'all', label: `All Categories (${menu.categories.length})` },
            ...menu.categories.map((c) => ({ value: c.id, label: c.name })),
          ]}
          value={selectedCat}
          onChange={(v) => setSelectedCat(v || 'all')}
        />
        <VStack gap={1}>
          <Text size="sm" weight="medium">Availability</Text>
          <SegmentedControl label="Stock filter" value={stockFilter} onChange={(v) => setStockFilter(v as 'all' | 'available' | 'unavailable')}>
            <SegmentedControlItem label="All" value="all" />
            <SegmentedControlItem label="In Stock" value="available" />
            <SegmentedControlItem label="86'd" value="unavailable" />
          </SegmentedControl>
        </VStack>
      </Grid>

      <Section variant="section" padding={4}>
        <Table<LocalMenuItem> data={filtered} columns={columns} idKey="id" hasHover />
      </Section>
    </VStack>
  );
}
