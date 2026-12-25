import { ClickableCard } from '@astryxdesign/core/ClickableCard';
import { ContextMenu, type ContextMenuOption } from '@astryxdesign/core/ContextMenu';
import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { Heading, Text } from '@astryxdesign/core/Text';
import { UserPlus } from 'lucide-react';
import { TABLE_STATUS_CONFIG, type NormalizedTableStatus } from '../lib/presenters.ts';

export interface LocalDiningTable {
  id: string;
  outlet_id: string;
  section_id: string;
  table_code: string;
  capacity: number;
  display_order: number;
  is_active: boolean;
  version: number;
  status?: NormalizedTableStatus;
}

export interface TableCardProps {
  table: LocalDiningTable;
  onSelect: (table: LocalDiningTable) => void;
}

export function TableCard({ table, onSelect }: TableCardProps) {
  const statusKey: NormalizedTableStatus = table.status ?? 'vacant';
  const config = TABLE_STATUS_CONFIG[statusKey];

  const menuItems: DropdownMenuOption[] = [
    {
      id: 'seat',
      label: 'Seat Walk-in Party (Milestone 2C)',
      icon: <Icon icon={UserPlus} size="sm" />,
      onClick: () => onSelect(table),
    },
  ];

  const contextItems: ContextMenuOption[] = menuItems.map((item) => item as ContextMenuOption);

  return (
    <ContextMenu items={contextItems} style={{ width: '100%' }} label={`Table ${table.table_code} Actions`}>
      <ClickableCard
        label={`Table ${table.table_code}`}
        padding={2}
        width="100%"
        elevation="none"
        style={{
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          minHeight: '94px',
          height: '94px',
          cursor: 'pointer',
          backgroundColor: config.bgTone,
          border: `1.5px solid ${config.borderTone}`,
          borderRadius: '10px',
          transition: 'transform 0.12s ease, box-shadow 0.12s ease',
          userSelect: 'none',
        }}
        onClick={() => onSelect(table)}
      >
        <HStack justify="between" vAlign="start" width="100%">
          <VStack gap={0.5}>
            <Heading level={3} weight="bold" style={{ lineHeight: 1.15 }}>
              {table.table_code}
            </Heading>
            <Text
              type="supporting"
              weight="semibold"
              style={{ color: config.textColor, marginTop: '2px', letterSpacing: '0.01em' }}
            >
              {config.label}
            </Text>
          </VStack>
          <HStack
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <MoreMenu
              items={menuItems}
              label={`Table ${table.table_code} actions`}
              size="sm"
              variant="ghost"
              placement="below"
              alignment="end"
            />
          </HStack>
        </HStack>

        <HStack justify="between" vAlign="center" width="100%">
          <Text type="supporting" color="secondary">
            {table.capacity} seats
          </Text>
          <Text type="supporting" color="secondary" weight="medium">
            Floorplan synced
          </Text>
        </HStack>
      </ClickableCard>
    </ContextMenu>
  );
}
