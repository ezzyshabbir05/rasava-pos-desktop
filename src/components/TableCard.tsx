import { useEffect, useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { ClickableCard } from '@astryxdesign/core/ClickableCard';
import { ContextMenu, type ContextMenuOption } from '@astryxdesign/core/ContextMenu';
import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { Heading, Text } from '@astryxdesign/core/Text';
import { CreditCard, LogOut, PauseCircle, Receipt, UserPen, UserPlus, UtensilsCrossed } from './icons.tsx';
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
  is_hold?: boolean;
}

export interface TableCardProps {
  table: LocalDiningTable;
  onSelect: (table: LocalDiningTable) => void;
  onEditGuest?: (table: LocalDiningTable) => void;
  onReleaseTable?: (table: LocalDiningTable) => void;
}

export function TableCard({
  table,
  onSelect,
  onEditGuest,
  onReleaseTable,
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

  const statusSubtitle =
    statusKey === 'vacant'
      ? 'Vacant'
      : table.is_hold
        ? `Hold · ${formatDurationMinutes(elapsedMins)}`
        : `${config.label}${table.opened_at ? ` · ${formatDurationMinutes(elapsedMins)}` : ''}`;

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
      return [
        {
          id: 'open-order',
          label: 'Open in POS Order Punch',
          icon: <Icon icon={UtensilsCrossed} size="sm" />,
          onClick: () => onSelect(table),
        },
        ...(onEditGuest
          ? [
              {
                id: 'edit-guest',
                label: 'Edit Guest Details',
                icon: <Icon icon={UserPen} size="sm" />,
                onClick: () => onEditGuest(table),
              },
            ]
          : []),
        ...(onReleaseTable
          ? [
              {
                id: 'release',
                label: 'Release Table',
                icon: <Icon icon={LogOut} size="sm" />,
                onClick: () => onReleaseTable(table),
              },
            ]
          : []),
      ];
    }
    const items: DropdownMenuOption[] = [
      {
        id: 'open-order',
        label: table.is_hold ? 'Resume Held Order' : 'Open in POS Order Punch',
        icon: <Icon icon={table.is_hold ? PauseCircle : UtensilsCrossed} size="sm" />,
        onClick: () => onSelect(table),
      },
      {
        id: 'bill',
        label: statusKey === 'billed' ? 'Collect Settlement' : 'Bill & Settle Order',
        icon: <Icon icon={statusKey === 'billed' ? CreditCard : Receipt} size="sm" />,
        onClick: () => onSelect(table),
      },
    ];
    return items;
  }, [onEditGuest, onReleaseTable, onSelect, statusKey, table]);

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
            <HStack gap={1.5} vAlign="center">
              <Heading level={3} weight="bold" style={{ lineHeight: 1.15 }}>
                {table.table_code}
              </Heading>
              {(table.active_order_count ?? 0) > 1 && (
                <Badge label={`${table.active_order_count} checks`} variant="info" />
              )}
            </HStack>
            <Text
              type="supporting"
              size="xsm"
              weight="semibold"
              style={{
                color: config.textColor,
                marginTop: '2px',
                letterSpacing: '0.01em',
              }}
            >
              {statusSubtitle}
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
          {statusKey === 'vacant' ? (
            <>
              <Text type="supporting" color="secondary" size="xsm">
                {table.seat_capacity ? `${table.seat_capacity} seats` : ''}
              </Text>
              <Text type="supporting" color="secondary" size="xsm" weight="medium">
                Tap to seat
              </Text>
            </>
          ) : statusKey === 'billed' ? (
            <>
              <Text
                type="supporting"
                size="xsm"
                weight="semibold"
                style={{ color: config.textColor }}
              >
                Awaiting payment
              </Text>
              <Text
                type="body"
                weight="bold"
                size="sm"
                hasTabularNumbers
                style={{ color: config.textColor }}
              >
                {formatINR(table.running_total_minor)}
              </Text>
            </>
          ) : (
            <>
              <Text type="supporting" color="secondary" size="xsm" maxLines={1}>
                {table.guest_name
                  ? table.guest_name
                  : table.seat_capacity
                    ? `${table.seat_capacity} pax`
                    : ''}
              </Text>
              {table.order_number ? (
                <Text type="body" weight="bold" size="sm" hasTabularNumbers>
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
