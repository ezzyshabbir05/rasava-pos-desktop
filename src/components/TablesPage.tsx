import { useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Section } from '@astryxdesign/core/Section';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Token } from '@astryxdesign/core/Token';
import { Search, UtensilsCrossed } from 'lucide-react';
import type { OrderSummary } from '../lib/pos-types.ts';
import type { NormalizedTableStatus } from '../lib/presenters.ts';
import { TableCard, type LocalDiningTable } from './TableCard.tsx';

export interface LocalFloorSection {
  id: string;
  outlet_id: string;
  name: string;
  service_charge_enabled: boolean;
  service_charge_bps: number;
  display_order: number;
  is_active: boolean;
  version: number;
}

export interface LocalFloorplanPayload {
  sections: LocalFloorSection[];
  tables: LocalDiningTable[];
}

export function TablesPage({
  floorplan,
  orders,
  onSyncNow,
  onSelectTable,
}: {
  floorplan: LocalFloorplanPayload;
  orders: OrderSummary[];
  onSyncNow: () => void;
  onSelectTable: (table: LocalDiningTable) => void;
}) {
  const [selectedSection, setSelectedSection] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const activeOrderByTable = useMemo(() => {
    const map = new Map<string, OrderSummary>();
    for (const o of orders) {
      if (o.table_id && ['OPEN', 'BILLED', 'HOLD'].includes(o.status) && !map.has(o.table_id)) {
        map.set(o.table_id, o);
      }
    }
    return map;
  }, [orders]);

  const deriveStatus = (ord?: OrderSummary): NormalizedTableStatus => {
    if (!ord) return 'vacant';
    if (ord.status === 'BILLED') return 'billed';
    if (ord.cooking_count > 0) return 'in_kitchen';
    if (ord.ready_count > 0 || ord.served_count > 0) return 'served';
    return 'occupied';
  };

  const visibleSections = useMemo(
    () =>
      selectedSection === 'all'
        ? floorplan.sections
        : floorplan.sections.filter((s) => s.id === selectedSection),
    [floorplan.sections, selectedSection],
  );

  if (floorplan.sections.length === 0) {
    return (
      <EmptyState
        title="No Dining Areas Synced Yet"
        description="Add floor areas (AC Dining, Rooftop) and tables on app.rasava.in — they appear here automatically over Live Sync."
        icon={<Icon icon={UtensilsCrossed} size="lg" />}
        actions={<Button label="Sync Now" variant="secondary" clickAction={onSyncNow} />}
      />
    );
  }

  const q = searchQuery.trim().toLowerCase();

  return (
    <VStack gap={4}>
      <HStack justify="between" vAlign="center" wrap="wrap" gap={3}>
        <HStack gap={2} vAlign="center" wrap="wrap">
          <SegmentedControl
            label="Floor area filter"
            value={selectedSection}
            onChange={(v) => setSelectedSection(v)}
          >
            <SegmentedControlItem label={`All (${floorplan.tables.length})`} value="all" />
            {floorplan.sections.map((s) => {
              const cnt = floorplan.tables.filter((t) => t.section_id === s.id).length;
              return <SegmentedControlItem key={s.id} label={`${s.name} (${cnt})`} value={s.id} />;
            })}
          </SegmentedControl>
          <TextInput
            label="Search tables"
            isLabelHidden
            type="search"
            placeholder="Table code or guest..."
            value={searchQuery}
            onChange={setSearchQuery}
            startIcon={Search}
            size="sm"
            hasClear
            width={220}
          />
        </HStack>

        <HStack gap={1.5} wrap="wrap">
          <Token label="Vacant" color="green" size="sm" />
          <Token label="Occupied" color="yellow" size="sm" />
          <Token label="In Kitchen" color="orange" size="sm" />
          <Token label="Served" color="blue" size="sm" />
          <Token label="Billed" color="red" size="sm" />
        </HStack>
      </HStack>

      {visibleSections.map((sec) => {
        const secTables = floorplan.tables.filter((t) => {
          if (t.section_id !== sec.id) return false;
          if (!q) return true;
          const ord = activeOrderByTable.get(t.id);
          return (
            t.table_code.toLowerCase().includes(q) ||
            sec.name.toLowerCase().includes(q) ||
            (ord?.guest_name?.toLowerCase().includes(q) ?? false) ||
            (ord?.order_number?.toLowerCase().includes(q) ?? false)
          );
        });
        if (q && secTables.length === 0) return null;

        return (
          <Section key={sec.id} variant="section" padding={4}>
            <VStack gap={3}>
              <HStack gap={2} vAlign="center">
                <Heading level={4}>{sec.name}</Heading>
                <Badge label={`${secTables.length} tables`} variant="neutral" />
                {sec.service_charge_enabled && (
                  <Badge
                    label={`Service Chg ${(sec.service_charge_bps / 100).toFixed(1)}%`}
                    variant="info"
                  />
                )}
              </HStack>
              {secTables.length === 0 ? (
                <Text color="secondary" size="sm">
                  No tables configured in this area yet.
                </Text>
              ) : (
                <Grid columns={{ minWidth: 156, max: 6, repeat: 'fill' }} gap={3}>
                  {secTables.map((table) => {
                    const ord = activeOrderByTable.get(table.id);
                    const enriched: LocalDiningTable = {
                      ...table,
                      status: deriveStatus(ord),
                      running_total_minor: ord?.subtotal_minor,
                      order_number: ord?.order_number ?? null,
                      guest_name: ord?.guest_name || null,
                      opened_at: ord?.created_at ?? null,
                      is_hold: ord?.status === 'HOLD',
                    };
                    return <TableCard key={table.id} table={enriched} onSelect={onSelectTable} />;
                  })}
                </Grid>
              )}
            </VStack>
          </Section>
        );
      })}
    </VStack>
  );
}
