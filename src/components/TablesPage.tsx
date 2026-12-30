import { useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Section } from '@astryxdesign/core/Section';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Token } from '@astryxdesign/core/Token';
import { Search, UtensilsCrossed } from './icons.tsx';
import type { OrderSummary, TableSession } from '../lib/pos-types.ts';
import type { NormalizedTableStatus } from '../lib/presenters.ts';
import { TableCard, type LocalDiningTable } from './TableCard.tsx';

export interface LocalFloorSection {
  id: string;
  outlet_id: string;
  name: string;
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
  tableSessions = [],
  onSelectTable,
  onEditGuest,
  onReleaseTable,
}: {
  floorplan: LocalFloorplanPayload;
  orders: OrderSummary[];
  tableSessions?: TableSession[];
  onSelectTable: (table: LocalDiningTable) => void;
  onEditGuest?: (table: LocalDiningTable) => void;
  onReleaseTable?: (table: LocalDiningTable) => void;
}) {
  const [selectedSection, setSelectedSection] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const activeOrdersByTable = useMemo(() => {
    const map = new Map<string, OrderSummary[]>();
    for (const o of orders) {
      if (o.table_id && ['OPEN', 'BILLED', 'HOLD'].includes(o.status)) {
        const list = map.get(o.table_id) ?? [];
        list.push(o);
        map.set(o.table_id, list);
      }
    }
    return map;
  }, [orders]);

  const sessionByTable = useMemo(() => {
    const map = new Map<string, TableSession>();
    for (const s of tableSessions) {
      map.set(s.table_id, s);
    }
    return map;
  }, [tableSessions]);

  const deriveStatus = (ord?: OrderSummary, sess?: TableSession): NormalizedTableStatus => {
    if (ord) {
      if (ord.status === 'BILLED') return 'billed';
      if (ord.cooking_count > 0) return 'in_kitchen';
      if (ord.ready_count > 0 || ord.served_count > 0) return 'served';
      return 'occupied';
    }
    if (sess) return 'occupied';
    return 'vacant';
  };

  const GENERAL_SECTION_ID = '__general__';
  const ungroupedTables = useMemo(
    () => floorplan.tables.filter((t) => !t.section_id),
    [floorplan.tables],
  );
  const hasUngrouped = ungroupedTables.length > 0;

  const visibleSections = useMemo(
    () =>
      selectedSection === 'all'
        ? floorplan.sections
        : selectedSection === GENERAL_SECTION_ID
          ? []
          : floorplan.sections.filter((s) => s.id === selectedSection),
    [floorplan.sections, selectedSection],
  );

  if (floorplan.sections.length === 0 && floorplan.tables.length === 0) {
    return (
      <EmptyState
        title="No tables configured"
        description="Add zones and tables in Rasava Meridian to start taking dine-in checks."
        icon={<Icon icon={UtensilsCrossed} size="lg" />}
      />
    );
  }

  const q = searchQuery.trim().toLowerCase();

  const renderTableGrid = (tablesToShow: LocalDiningTable[]) => (
    <Grid columns={{ minWidth: 156, max: 6, repeat: 'fill' }} gap={3}>
      {tablesToShow.map((table) => {
        const tableOrds = activeOrdersByTable.get(table.id) ?? [];
        const ord = tableOrds.find((o) => o.status !== 'BILLED') ?? tableOrds[0];
        const sess = sessionByTable.get(table.id);
        const totalMinor = tableOrds.reduce((sum, o) => sum + o.subtotal_minor, 0);
        const anyBilled = tableOrds.some((o) => o.status === 'BILLED');
        const status =
          tableOrds.length > 0 && anyBilled && tableOrds.every((o) => o.status === 'BILLED')
            ? 'billed'
            : deriveStatus(ord, sess);
        const enriched: LocalDiningTable = {
          ...table,
          status,
          running_total_minor: tableOrds.length > 0 ? totalMinor : undefined,
          order_number: ord?.order_number ?? null,
          active_order_count: tableOrds.length,
          guest_name: ord?.guest_name || sess?.guest_name || null,
          guest_phone: ord?.guest_phone || sess?.guest_phone || null,
          party_size: sess?.party_size ?? null,
          opened_at: ord?.created_at ?? sess?.seated_at ?? null,
          is_hold: tableOrds.length === 1 && ord?.status === 'HOLD',
        };
        return (
          <TableCard
            key={table.id}
            table={enriched}
            onSelect={onSelectTable}
            onEditGuest={onEditGuest}
            onReleaseTable={onReleaseTable}
          />
        );
      })}
    </Grid>
  );

  const matchingUngrouped = ungroupedTables.filter((t) => {
    if (!q) return true;
    const tableOrds = activeOrdersByTable.get(t.id) ?? [];
    const sess = sessionByTable.get(t.id);
    return (
      t.table_code.toLowerCase().includes(q) ||
      'general'.includes(q) ||
      tableOrds.some(
        (ord) =>
          (ord.guest_name?.toLowerCase().includes(q) ?? false) ||
          ord.order_number.toLowerCase().includes(q),
      ) ||
      (sess?.guest_name?.toLowerCase().includes(q) ?? false) ||
      (sess?.guest_phone?.toLowerCase().includes(q) ?? false)
    );
  });

  return (
    <VStack gap={4}>
      <HStack justify="between" vAlign="center" wrap="wrap" gap={3}>
        <HStack gap={2} vAlign="center" wrap="wrap">
          {floorplan.sections.length > 0 ? (
            <SegmentedControl
              label="Zone filter"
              value={selectedSection}
              onChange={(v) => setSelectedSection(v)}
            >
              <SegmentedControlItem label={`All (${floorplan.tables.length})`} value="all" />
              {floorplan.sections.map((s) => {
                const cnt = floorplan.tables.filter((t) => t.section_id === s.id).length;
                return <SegmentedControlItem key={s.id} label={`${s.name} (${cnt})`} value={s.id} />;
              })}
              {hasUngrouped ? (
                <SegmentedControlItem
                  label={`General (${ungroupedTables.length})`}
                  value={GENERAL_SECTION_ID}
                />
              ) : null}
            </SegmentedControl>
          ) : null}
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
          const tableOrds = activeOrdersByTable.get(t.id) ?? [];
          const sess = sessionByTable.get(t.id);
          return (
            t.table_code.toLowerCase().includes(q) ||
            sec.name.toLowerCase().includes(q) ||
            tableOrds.some(
              (ord) =>
                (ord.guest_name?.toLowerCase().includes(q) ?? false) ||
                ord.order_number.toLowerCase().includes(q),
            ) ||
            (sess?.guest_name?.toLowerCase().includes(q) ?? false) ||
            (sess?.guest_phone?.toLowerCase().includes(q) ?? false)
          );
        });
        if (q && secTables.length === 0) return null;

        return (
          <Section key={sec.id} variant="section" padding={4}>
            <VStack gap={3}>
              <HStack gap={2} vAlign="center">
                <Heading level={4}>{sec.name}</Heading>
                <Badge label={`${secTables.length} tables`} variant="neutral" />
              </HStack>
              {secTables.length === 0 ? (
                <Text color="secondary" size="sm">
                  No tables configured in this zone yet.
                </Text>
              ) : (
                renderTableGrid(secTables)
              )}
            </VStack>
          </Section>
        );
      })}

      {(selectedSection === 'all' || selectedSection === GENERAL_SECTION_ID) &&
      hasUngrouped &&
      (!q || matchingUngrouped.length > 0) ? (
        floorplan.sections.length > 0 ? (
          <Section variant="section" padding={4}>
            <VStack gap={3}>
              <HStack gap={2} vAlign="center">
                <Heading level={4}>General</Heading>
                <Badge label={`${matchingUngrouped.length} tables`} variant="neutral" />
              </HStack>
              {renderTableGrid(matchingUngrouped)}
            </VStack>
          </Section>
        ) : (
          renderTableGrid(matchingUngrouped)
        )
      ) : null}
    </VStack>
  );
}
