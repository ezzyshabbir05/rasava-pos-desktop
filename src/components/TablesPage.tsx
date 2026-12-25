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
import { Token } from '@astryxdesign/core/Token';
import { useToast } from '@astryxdesign/core/Toast';
import { UtensilsCrossed } from 'lucide-react';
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
  onSyncNow,
}: {
  floorplan: LocalFloorplanPayload;
  onSyncNow: () => void;
}) {
  const toast = useToast();
  const [selectedSection, setSelectedSection] = useState<string>('all');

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

  return (
    <VStack gap={4}>
      <HStack justify="between" vAlign="center" wrap="wrap" gap={3}>
        <SegmentedControl label="Floor area filter" value={selectedSection} onChange={(v) => setSelectedSection(v)}>
          <SegmentedControlItem label={`All (${floorplan.tables.length})`} value="all" />
          {floorplan.sections.map((s) => {
            const cnt = floorplan.tables.filter((t) => t.section_id === s.id).length;
            return <SegmentedControlItem key={s.id} label={`${s.name} (${cnt})`} value={s.id} />;
          })}
        </SegmentedControl>

        <HStack gap={1.5} wrap="wrap">
          <Token label="Vacant" color="green" size="sm" />
          <Token label="Occupied" color="yellow" size="sm" />
          <Token label="In Kitchen" color="orange" size="sm" />
          <Token label="Served" color="blue" size="sm" />
          <Token label="Billed" color="red" size="sm" />
        </HStack>
      </HStack>

      {visibleSections.map((sec) => {
        const secTables = floorplan.tables.filter((t) => t.section_id === sec.id);
        return (
          <Section key={sec.id} variant="section" padding={4}>
            <VStack gap={3}>
              <HStack gap={2} vAlign="center">
                <Heading level={4}>{sec.name}</Heading>
                <Badge label={`${secTables.length} tables`} variant="neutral" />
                {sec.service_charge_enabled && (
                  <Badge label={`Service Chg ${(sec.service_charge_bps / 100).toFixed(1)}%`} variant="info" />
                )}
              </HStack>
              {secTables.length === 0 ? (
                <Text color="secondary" size="sm">No tables configured in this area yet.</Text>
              ) : (
                <Grid columns={{ minWidth: 150, max: 6, repeat: 'fill' }} gap={3}>
                  {secTables.map((table) => (
                    <TableCard
                      key={table.id}
                      table={table}
                      onSelect={(t) =>
                        toast({
                          type: 'info',
                          body: `Table ${t.table_code} ready — Dine-In order punching arrives in Milestone 2C.`,
                        })
                      }
                    />
                  ))}
                </Grid>
              )}
            </VStack>
          </Section>
        );
      })}
    </VStack>
  );
}
