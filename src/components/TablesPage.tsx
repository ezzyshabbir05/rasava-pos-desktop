import { useMemo, useState } from 'react';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { VStack } from '@astryxdesign/core/Layout';
import { Section } from '@astryxdesign/core/Section';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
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
  onMoveTable,
  onMergeTransfer,
  onSplitOrder,
  onManageCharges,
  onPrintEstimate,
  onSettleBill,
  onReopenOrder,
}: {
  floorplan: LocalFloorplanPayload;
  orders: OrderSummary[];
  tableSessions?: TableSession[];
  onSelectTable: (table: LocalDiningTable) => void;
  onEditGuest?: (table: LocalDiningTable) => void;
  onReleaseTable?: (table: LocalDiningTable) => void;
  onMoveTable?: (table: LocalDiningTable) => void;
  onMergeTransfer?: (table: LocalDiningTable) => void;
  onSplitOrder?: (table: LocalDiningTable) => void;
  onManageCharges?: (table: LocalDiningTable) => void;
  onPrintEstimate?: (table: LocalDiningTable) => void;
  onSettleBill?: (table: LocalDiningTable) => void;
  onReopenOrder?: (table: LocalDiningTable) => void;
}) {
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

  const hasVacantTables = useMemo(
    () => floorplan.tables.some((t) => !activeOrdersByTable.has(t.id) && !sessionByTable.has(t.id)),
    [activeOrdersByTable, floorplan.tables, sessionByTable],
  );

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

  const ungroupedTables = useMemo(
    () => floorplan.tables.filter((t) => !t.section_id),
    [floorplan.tables],
  );
  const hasUngrouped = ungroupedTables.length > 0;

  if (floorplan.sections.length === 0 && floorplan.tables.length === 0) {
    return (
      <EmptyState
        title="No tables configured"
        description="Add dining sections and tables in Rasava Meridian to start taking dine-in orders."
        icon={<Icon icon={UtensilsCrossed} size="lg" />}
      />
    );
  }

  const q = searchQuery.trim().toLowerCase();

  const renderTableGrid = (tablesToShow: LocalDiningTable[]) => (
    <Grid columns={{ minWidth: 156, max: 6, repeat: 'fill' }} gap={3}>
      {tablesToShow.map((table) => {
        const tableOrds = activeOrdersByTable.get(table.id) ?? [];
        const ord = tableOrds.find((o) => o.status === 'BILLED') ?? tableOrds[0];
        const sess = sessionByTable.get(table.id);
        const totalMinor = tableOrds.reduce((sum, o) => sum + o.subtotal_minor, 0);
        const anyBilled = tableOrds.some((o) => o.status === 'BILLED');
        const status = anyBilled ? 'billed' : deriveStatus(ord, sess);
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
        };
        return (
          <TableCard
            key={table.id}
            table={enriched}
            hasVacantTables={hasVacantTables}
            onSelect={onSelectTable}
            onEditGuest={onEditGuest}
            onReleaseTable={onReleaseTable}
            onMoveTable={onMoveTable}
            onMergeTransfer={onMergeTransfer}
            onSplitOrder={onSplitOrder}
            onManageCharges={onManageCharges}
            onPrintEstimate={onPrintEstimate}
            onSettleBill={onSettleBill}
            onReopenOrder={onReopenOrder}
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

  const visibleSections = floorplan.sections.map((sec) => {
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
    return { sec, secTables };
  }).filter(({ secTables }) => !q || secTables.length > 0);

  const showUngrouped = hasUngrouped && (!q || matchingUngrouped.length > 0);

  return (
    <VStack gap={4}>
      <TextInput
        label="Search tables"
        isLabelHidden
        type="search"
        placeholder="Search by table code, section, guest, or order number..."
        value={searchQuery}
        onChange={setSearchQuery}
        startIcon={Search}
        size="md"
        hasClear
        width={360}
      />

      {q && visibleSections.length === 0 && !showUngrouped ? (
        <EmptyState
          title="No matching tables"
          description="Try a different table code, section, or guest name."
          icon={<Icon icon={Search} size="lg" />}
        />
      ) : null}

      {visibleSections.map(({ sec, secTables }) => (
        <Section key={sec.id} variant="section" padding={4}>
          <VStack gap={3}>
            <Heading level={4}>{sec.name}</Heading>
            {secTables.length === 0 ? (
              <Text color="secondary" size="sm">
                No tables configured in this section yet.
              </Text>
            ) : (
              renderTableGrid(secTables)
            )}
          </VStack>
        </Section>
      ))}

      {showUngrouped ? (
        floorplan.sections.length > 0 ? (
          <Section variant="section" padding={4}>
            <VStack gap={3}>
              <Heading level={4}>General</Heading>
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
