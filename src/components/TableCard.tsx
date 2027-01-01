import { useEffect, useMemo, useState } from 'react';
import { ClickableCard } from '@astryxdesign/core/ClickableCard';
import { ContextMenu, type ContextMenuOption } from '@astryxdesign/core/ContextMenu';
import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { Heading, Text } from '@astryxdesign/core/Text';
import {
  ArrowRightLeft,
  CreditCard,
  GitMerge,
  LogOut,
  Printer,
  RotateCcw,
  Scissors,
  SlidersHorizontal,
  UserPen,
  UserPlus,
  UtensilsCrossed,
} from './icons.tsx';
import { formatINR } from '../lib/pos-types.ts';
import {
  formatDurationMinutes,
  TABLE_STATUS_CONFIG,
  type NormalizedTableStatus,
} from '../lib/presenters.ts';

export interface LocalDiningTable {
  id: string;
  outlet_id: string;
  section_id: string | null;
  table_code: string;
  seat_capacity: number | null;
  display_order: number;
  is_active: boolean;
  version: number;
  status?: NormalizedTableStatus;
  running_total_minor?: number;
  order_number?: string | null;
  active_order_count?: number;
  guest_name?: string | null;
  guest_phone?: string | null;
  party_size?: number | null;
  opened_at?: number | null;
}

export interface TableCardProps {
  table: LocalDiningTable;
  hasVacantTables?: boolean;
  onSelect: (table: LocalDiningTable) => void;
  onEditGuest?: (table: LocalDiningTable) => void;
  onReleaseTable?: (table: LocalDiningTable) => void;
  onMoveTable?: (table: LocalDiningTable) => void;
  onMergeTransfer?: (table: LocalDiningTable) => void;
  onSplitOrder?: (table: LocalDiningTable) => void;
  onManageCharges?: (table: LocalDiningTable) => void;
  onPrintEstimate?: (table: LocalDiningTable) => void;
  onSettleBill?: (table: LocalDiningTable) => void;
  onReopenOrder?: (table: LocalDiningTable) => void;
}

export function TableCard({
  table,
  hasVacantTables = false,
  onSelect,
  onEditGuest,
  onReleaseTable,
  onMoveTable,
  onMergeTransfer,
  onSplitOrder,
  onManageCharges,
  onPrintEstimate,
  onSettleBill,
  onReopenOrder,
}: TableCardProps) {
  const statusKey: NormalizedTableStatus = table.status ?? 'vacant';
  const config = TABLE_STATUS_CONFIG[statusKey];

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (statusKey === 'vacant' || !table.opened_at) return;
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [statusKey, table.opened_at]);

  const elapsedMins = useMemo(() => {
    if (statusKey === 'vacant' || !table.opened_at) return 0;
    return Math.max(0, Math.floor((nowMs / 1000 - table.opened_at) / 60));
  }, [nowMs, statusKey, table.opened_at]);

  const menuItems = useMemo<DropdownMenuOption[]>(() => {
    if (statusKey === 'vacant') {
      return [
        {
          id: 'seat',
          label: 'Seat Guests',
          icon: <Icon icon={UserPlus} size="sm" />,
          onClick: () => onSelect(table),
        },
      ];
    }

    if (!table.order_number) {
      const items: DropdownMenuOption[] = [
        {
          id: 'open-order',
          label: 'New Order',
          icon: <Icon icon={UtensilsCrossed} size="sm" />,
          onClick: () => onSelect(table),
        },
      ];
      if (onEditGuest) {
        items.push({
          id: 'edit-guest',
          label: 'Edit Guest Details',
          icon: <Icon icon={UserPen} size="sm" />,
          onClick: () => onEditGuest(table),
        });
      }
      if (onMoveTable && hasVacantTables) {
        items.push({
          id: 'move-table',
          label: 'Move Table',
          icon: <Icon icon={ArrowRightLeft} size="sm" />,
          onClick: () => onMoveTable(table),
        });
      }
      if (onReleaseTable) {
        items.push({ type: 'divider' });
        items.push({
          id: 'release',
          label: 'Release Table',
          icon: <Icon icon={LogOut} size="sm" />,
          onClick: () => onReleaseTable(table),
        });
      }
      return items;
    }

    if (statusKey === 'billed') {
      const items: DropdownMenuOption[] = [
        {
          id: 'open-order',
          label: 'Open Order',
          icon: <Icon icon={UtensilsCrossed} size="sm" />,
          onClick: () => onSelect(table),
        },
      ];
      if (onSettleBill) {
        items.push({
          id: 'settle',
          label: 'Settle Bill',
          icon: <Icon icon={CreditCard} size="sm" />,
          onClick: () => onSettleBill(table),
        });
      }
      if (onReopenOrder) {
        items.push({
          id: 'reopen',
          label: 'Reopen Order',
          icon: <Icon icon={RotateCcw} size="sm" />,
          onClick: () => onReopenOrder(table),
        });
      }
      return items;
    }

    const items: DropdownMenuOption[] = [
      {
        id: 'open-order',
        label: 'Open Order',
        icon: <Icon icon={UtensilsCrossed} size="sm" />,
        onClick: () => onSelect(table),
      },
    ];
    if (onSettleBill) {
      items.push({
        id: 'settle',
        label: 'Settle Bill',
        icon: <Icon icon={CreditCard} size="sm" />,
        onClick: () => onSettleBill(table),
      });
    }
    const tableOps: DropdownMenuOption[] = [];
    if (onMoveTable && hasVacantTables) {
      tableOps.push({
        id: 'move-table',
        label: 'Move Table',
        icon: <Icon icon={ArrowRightLeft} size="sm" />,
        onClick: () => onMoveTable(table),
      });
    }
    if (onMergeTransfer) {
      tableOps.push({
        id: 'merge-transfer',
        label: 'Merge / Transfer Items',
        icon: <Icon icon={GitMerge} size="sm" />,
        onClick: () => onMergeTransfer(table),
      });
    }
    if (onSplitOrder) {
      tableOps.push({
        id: 'split-order',
        label: 'Split Order',
        icon: <Icon icon={Scissors} size="sm" />,
        onClick: () => onSplitOrder(table),
      });
    }
    if (onManageCharges) {
      tableOps.push({
        id: 'charges',
        label: 'Order Charges',
        icon: <Icon icon={SlidersHorizontal} size="sm" />,
        onClick: () => onManageCharges(table),
      });
    }
    if (onPrintEstimate) {
      tableOps.push({
        id: 'estimate',
        label: 'Print Estimate',
        icon: <Icon icon={Printer} size="sm" />,
        onClick: () => onPrintEstimate(table),
      });
    }
    if (tableOps.length > 0) {
      items.push({ type: 'divider' });
      items.push(...tableOps);
    }
    return items;
  }, [
    hasVacantTables,
    onEditGuest,
    onManageCharges,
    onMergeTransfer,
    onMoveTable,
    onPrintEstimate,
    onReleaseTable,
    onReopenOrder,
    onSelect,
    onSettleBill,
    onSplitOrder,
    statusKey,
    table,
  ]);

  const contextItems = useMemo<ContextMenuOption[]>(
    () => menuItems.map((item) => item as ContextMenuOption),
    [menuItems],
  );

  return (
    <ContextMenu
      items={contextItems}
      style={{ width: '100%' }}
      label={`Table ${table.table_code} Actions`}
    >
      <ClickableCard
        label={`Table ${table.table_code}`}
        padding={2}
        width="100%"
        height={94}
        elevation="none"
        style={{
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          backgroundColor: config.bgTone,
          border: `1.5px solid ${config.borderTone}`,
        }}
        onClick={() => onSelect(table)}
      >
        <HStack justify="between" vAlign="start" width="100%">
          <VStack gap={0.5}>
            <Heading level={3} weight="bold">
              {table.table_code}
            </Heading>
            {statusKey !== 'vacant' && (
              <Text
                type="supporting"
                size="xsm"
                weight="semibold"
                style={{ color: config.textColor }}
              >
                {table.opened_at ? formatDurationMinutes(elapsedMins) : ''}
                {(table.active_order_count ?? 0) > 1
                  ? `${table.opened_at ? ' · ' : ''}${table.active_order_count} orders`
                  : ''}
              </Text>
            )}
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
          {statusKey === 'vacant' ? (
            <>
              <Text type="supporting" color="secondary" size="xsm">
                {table.seat_capacity ? `${table.seat_capacity} seats` : ''}
              </Text>
              <Text type="supporting" color="secondary" size="xsm" weight="medium">
                Tap to seat
              </Text>
            </>
          ) : (
            <>
              <Text type="supporting" color="secondary" size="xsm" maxLines={1}>
                {table.guest_name
                  ? table.guest_name
                  : table.seat_capacity
                    ? `${table.seat_capacity} seats`
                    : ''}
              </Text>
              {table.order_number ? (
                <Text
                  type="body"
                  weight="bold"
                  size="sm"
                  hasTabularNumbers
                  style={statusKey === 'billed' ? { color: config.textColor } : undefined}
                >
                  {formatINR(table.running_total_minor)}
                </Text>
              ) : (
                <Text type="supporting" color="secondary" size="xsm" weight="medium">
                  No order yet
                </Text>
              )}
            </>
          )}
        </HStack>
      </ClickableCard>
    </ContextMenu>
  );
}
