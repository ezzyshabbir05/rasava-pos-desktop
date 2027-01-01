import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Divider } from '@astryxdesign/core/Divider';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Heading, Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import { Flame, Printer } from '../icons.tsx';
import { formatQty, type KotRecord } from '../../lib/pos-types.ts';
import { formatElapsedFromUnix, getChannelLabel, getKotStatusDisplay } from '../../lib/presenters.ts';

type KotFilter = 'active' | 'PENDING' | 'PREPARING' | 'READY' | 'SERVED';

export function RunningKotsPage({
  kitchenStations = [],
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
      toast({ type: 'info', body: `Reprinted kitchen ticket ${kotNumber}.` });
      await load();
      onChanged();
    } else {
      toast({ type: 'error', body: res.error?.message || 'Could not reprint kitchen ticket' });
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
        <SegmentedControl label="Kitchen ticket status" value={filter} onChange={(v) => setFilter(v as KotFilter)}>
          <SegmentedControlItem label={`Active (${activeCount})`} value="active" />
          <SegmentedControlItem label={`Pending (${pendingCount})`} value="PENDING" />
          <SegmentedControlItem label={`Preparing (${prepCount})`} value="PREPARING" />
          <SegmentedControlItem label={`Ready (${readyCount})`} value="READY" />
          <SegmentedControlItem label="Served" value="SERVED" />
        </SegmentedControl>

        {stationOptions.length > 1 && (
          <Selector
            label="Kitchen station"
            isLabelHidden
            size="md"
            width={200}
            value={stationFilter}
            onChange={(v) => setStationFilter(v || 'ALL')}
            options={[
              { value: 'ALL', label: 'All Stations' },
              ...stationOptions.map((st) => ({ value: st.code, label: st.name })),
            ]}
          />
        )}
      </HStack>

      {filtered.length === 0 ? (
        <EmptyState
          title="No Active Kitchen Orders"
          description="Kitchen tickets appear here once items are sent to the kitchen from Tables or Orders & Billing."
          icon={<Icon icon={Flame} size="lg" />}
        />
      ) : (
        <Grid columns={{ minWidth: 270, max: 4, repeat: 'fill' }} gap={3}>
          {filtered.map((k) => {
            const st = getKotStatusDisplay(k.kitchen_status);
            const elapsed = formatElapsedFromUnix(k.created_at, nowMs);
            return (
              <Card key={k.id} padding={4}>
                <VStack gap={3} height="100%" justify="between">
                  <VStack gap={2}>
                    <HStack justify="between" vAlign="start" gap={2}>
                      <VStack gap={0.5}>
                        <Heading level={5}>{k.kot_number}</Heading>
                        <Text type="supporting" size="xsm" color="secondary">
                          {k.table_code ? `Table ${k.table_code}` : getChannelLabel(k.order_channel_code ?? 'TAKEAWAY')}
                          {k.station_code ? ` · ${k.station_code}` : ''}
                          {elapsed ? ` · ${elapsed} ago` : ''}
                        </Text>
                      </VStack>
                      <HStack gap={1.5} vAlign="center">
                        <IconButton
                          icon={<Icon icon={Printer} size="xsm" />}
                          label={`Reprint ${k.kot_number}`}
                          variant="ghost"
                          size="sm"
                          onClick={() => void reprintKot(k.id, k.kot_number)}
                        />
                        <Text type="supporting" size="xsm" color="secondary" weight="semibold">
                          {st.label}
                        </Text>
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
                          <Text type="supporting" size="xsm" color="secondary">
                            {it.kitchen_station}
                          </Text>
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
