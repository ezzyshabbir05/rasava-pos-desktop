import { useCallback, useEffect, useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Divider } from '@astryxdesign/core/Divider';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Heading, Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import { Flame, Printer } from '../icons.tsx';
import { formatQty, type KotRecord } from '../../lib/pos-types.ts';
import { formatElapsedFromUnix, getChannelLabel, getKotStatusDisplay } from '../../lib/presenters.ts';

type KotFilter = 'active' | 'PENDING' | 'PREPARING' | 'READY' | 'SERVED';

export function RunningKotsPage({
  kitchenStations = [],
  warningMinutes = 10,
  overdueMinutes = 20,
  onChanged,
}: {
  kitchenStations?: Array<{ id: string; code: string; name: string }>;
  warningMinutes?: number;
  overdueMinutes?: number;
  onChanged: () => void;
}) {
  const toast = useToast();
  const electron = window.rasavaElectron;
  const [kots, setKots] = useState<KotRecord[]>([]);
  const [filter, setFilter] = useState<KotFilter>('active');
  const [stationFilter, setStationFilter] = useState<string>('ALL');
  const [nowMs, setNowMs] = useState(() => Date.now());

  const load = useCallback(async () => {
    if (!electron) return;
    const res = await electron.bridge<{ kitchen_order_tickets: KotRecord[] }>('/local/kitchen_order_tickets');
    if (res.ok && res.data) setKots(res.data.kitchen_order_tickets);
  }, [electron]);

  useEffect(() => {
    void load();
    if (!electron) return;
    return electron.onRealtimeEvent((ev) => {
      if (ev.type === 'POS_UPDATED' || ev.type === 'SYNCED') void load();
    });
  }, [electron, load]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  async function advance(kotId: string, nextStatus: string) {
    if (!electron) return;
    const res = await electron.bridge(`/local/kitchen_order_tickets/${kotId}/status`, {
      method: 'POST',
      body: { status: nextStatus },
    });
    if (!res.ok) {
      toast({ type: 'error', body: res.error?.message || 'Could not update KOT status.' });
      return;
    }
    await load();
    onChanged();
  }

  async function reprintKot(kotId: string, kotNumber: string) {
    if (!electron) return;
    const res = await electron.bridge(`/local/kitchen_order_tickets/${kotId}/reprint`, {
      method: 'POST',
    });
    if (res.ok) {
      toast({ type: 'info', body: `Reprinted prep ticket ${kotNumber}.` });
      await load();
      onChanged();
    } else {
      toast({ type: 'error', body: res.error?.message || 'Could not reprint prep ticket' });
    }
  }

  const nonVoid = useMemo(() => kots.filter((k) => k.kot_type !== 'VOID'), [kots]);
  const stationOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of kitchenStations) {
      if (s.code) map.set(s.code.toUpperCase(), s.name || s.code.toUpperCase());
    }
    for (const k of nonVoid) {
      const code = (k.station_code || 'KITCHEN').toUpperCase();
      if (!map.has(code)) map.set(code, code);
    }
    return Array.from(map.entries()).map(([code, name]) => ({ code, name }));
  }, [kitchenStations, nonVoid]);

  const stationScoped = useMemo(
    () =>
      stationFilter === 'ALL'
        ? nonVoid
        : nonVoid.filter((k) => (k.station_code || 'KITCHEN').toUpperCase() === stationFilter),
    [nonVoid, stationFilter],
  );
  const filtered = useMemo(() => {
    if (filter === 'active') return stationScoped.filter((k) => k.kitchen_status !== 'SERVED');
    return stationScoped.filter((k) => k.kitchen_status === filter);
  }, [filter, stationScoped]);

  const activeCount = stationScoped.filter((k) => k.kitchen_status !== 'SERVED').length;
  const pendingCount = stationScoped.filter((k) => k.kitchen_status === 'PENDING').length;
  const prepCount = stationScoped.filter((k) => k.kitchen_status === 'PREPARING').length;
  const readyCount = stationScoped.filter((k) => k.kitchen_status === 'READY').length;

  return (
    <VStack gap={4}>
      <HStack justify="between" vAlign="center" wrap="wrap" gap={3}>
        <SegmentedControl label="Prep ticket status" value={filter} onChange={(v) => setFilter(v as KotFilter)}>
          <SegmentedControlItem label={`Active (${activeCount})`} value="active" />
          <SegmentedControlItem label={`Pending (${pendingCount})`} value="PENDING" />
          <SegmentedControlItem label={`Preparing (${prepCount})`} value="PREPARING" />
          <SegmentedControlItem label={`Ready (${readyCount})`} value="READY" />
          <SegmentedControlItem label="Served" value="SERVED" />
        </SegmentedControl>

        {stationOptions.length > 1 && (
          <SegmentedControl label="Prep station" value={stationFilter} onChange={setStationFilter} size="sm">
            <SegmentedControlItem label="All Stations" value="ALL" />
            {stationOptions.map((st) => (
              <SegmentedControlItem key={st.code} label={st.name} value={st.code} />
            ))}
          </SegmentedControl>
        )}
      </HStack>

      {filtered.length === 0 ? (
        <EmptyState
          title="Kitchen Pass Clear"
          description="Active prep tickets appear here as soon as dishes are fired from Floor Matrix or Checks & Invoices."
          icon={<Icon icon={Flame} size="lg" />}
        />
      ) : (
        <Grid columns={{ minWidth: 270, max: 4, repeat: 'fill' }} gap={3}>
          {filtered.map((k) => {
            const st = getKotStatusDisplay(k.kitchen_status);
            const elapsed = formatElapsedFromUnix(k.created_at, nowMs);
            const elapsedMins = Math.max(0, Math.floor((nowMs - k.created_at * 1000) / 60_000));
            const isActiveTicket = ['PENDING', 'PREPARING'].includes(k.kitchen_status);
            const slaVariant: 'error' | 'warning' | null =
              isActiveTicket && elapsedMins >= overdueMinutes
                ? 'error'
                : isActiveTicket && elapsedMins >= warningMinutes
                  ? 'warning'
                  : null;
            return (
              <Card key={k.id} padding={4}>
                <VStack gap={3} height="100%" justify="between">
                  <VStack gap={2}>
                    <HStack justify="between" vAlign="start" gap={2}>
                      <VStack gap={0.5}>
                        <HStack gap={1.5} vAlign="center">
                          <Heading level={5}>{k.kot_number}</Heading>
                          <Badge label={k.station_code || 'KITCHEN'} variant="neutral" />
                          {slaVariant && (
                            <Badge
                              label={slaVariant === 'error' ? 'Overdue' : 'Slow'}
                              variant={slaVariant}
                            />
                          )}
                        </HStack>
                        <Text type="supporting" size="xsm" color="secondary">
                          {k.table_code ? `Table ${k.table_code}` : getChannelLabel(k.order_channel_code ?? 'TAKEAWAY')}
                          {elapsed ? ` · ${elapsed} ago` : ''}
                        </Text>
                      </VStack>
                      <HStack gap={1} vAlign="center">
                        <IconButton
                          icon={<Icon icon={Printer} size="xsm" />}
                          label={`Reprint ${k.kot_number}`}
                          variant="ghost"
                          size="sm"
                          onClick={() => void reprintKot(k.id, k.kot_number)}
                        />
                        <Badge label={st.label} variant={st.variant} />
                      </HStack>
                    </HStack>

                    <Divider />

                    <VStack gap={1.5}>
                      {k.items.map((it, idx) => (
                        <HStack key={idx} justify="between" vAlign="start" gap={2}>
                          <VStack gap={0}>
                            <Text size="sm" weight="medium">
                              {formatQty(it.qty_delta_th)} × {it.item_name}
                            </Text>
                            {it.note && (
                              <Text type="supporting" size="xsm" color="secondary">
                                Note: {it.note}
                              </Text>
                            )}
                          </VStack>
                          <Badge label={it.kitchen_station} variant="neutral" />
                        </HStack>
                      ))}
                    </VStack>
                  </VStack>

                  {k.kitchen_status !== 'SERVED' && (
                    <HStack justify="end" gap={1.5}>
                      {k.kitchen_status === 'PENDING' && (
                        <Button
                          label="Start Preparing"
                          size="sm"
                          variant="secondary"
                          onClick={() => void advance(k.id, 'PREPARING')}
                        />
                      )}
                      {(k.kitchen_status === 'PENDING' || k.kitchen_status === 'PREPARING') && (
                        <Button
                          label="Mark Ready"
                          size="sm"
                          variant="primary"
                          onClick={() => void advance(k.id, 'READY')}
                        />
                      )}
                      {k.kitchen_status === 'READY' && (
                        <Button
                          label="Mark Served"
                          size="sm"
                          variant="primary"
                          onClick={() => void advance(k.id, 'SERVED')}
                        />
                      )}
                    </HStack>
                  )}
                </VStack>
              </Card>
            );
          })}
        </Grid>
      )}
    </VStack>
  );
}
