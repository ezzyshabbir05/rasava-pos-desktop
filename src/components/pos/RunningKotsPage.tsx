import { useCallback, useEffect, useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Divider } from '@astryxdesign/core/Divider';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Heading, Text } from '@astryxdesign/core/Text';
import { Flame } from 'lucide-react';
import { formatQty, type KotRecord } from '../../lib/pos-types.ts';
import { formatElapsedFromUnix, getChannelLabel, getKotStatusDisplay } from '../../lib/presenters.ts';

type KotFilter = 'active' | 'PENDING' | 'PREPARING' | 'READY' | 'SERVED';

export function RunningKotsPage({ onChanged }: { onChanged: () => void }) {
  const electron = window.rasavaElectron;
  const [kots, setKots] = useState<KotRecord[]>([]);
  const [filter, setFilter] = useState<KotFilter>('active');
  const [nowMs, setNowMs] = useState(() => Date.now());

  const load = useCallback(async () => {
    if (!electron) return;
    const res = await electron.bridge<{ kots: KotRecord[] }>('/local/kots');
    if (res.ok && res.data) setKots(res.data.kots);
  }, [electron]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  async function advance(kotId: string, nextStatus: string) {
    if (!electron) return;
    const res = await electron.bridge(`/local/kots/${kotId}/status`, {
      method: 'POST',
      body: { status: nextStatus },
    });
    if (res.ok) {
      await load();
      onChanged();
    }
  }

  const nonVoid = useMemo(() => kots.filter((k) => k.kot_type !== 'VOID'), [kots]);
  const filtered = useMemo(() => {
    if (filter === 'active') return nonVoid.filter((k) => k.kds_status !== 'SERVED');
    return nonVoid.filter((k) => k.kds_status === filter);
  }, [filter, nonVoid]);

  const activeCount = nonVoid.filter((k) => k.kds_status !== 'SERVED').length;
  const pendingCount = nonVoid.filter((k) => k.kds_status === 'PENDING').length;
  const prepCount = nonVoid.filter((k) => k.kds_status === 'PREPARING').length;
  const readyCount = nonVoid.filter((k) => k.kds_status === 'READY').length;

  return (
    <VStack gap={4}>
      <SegmentedControl label="KOT status" value={filter} onChange={(v) => setFilter(v as KotFilter)}>
        <SegmentedControlItem label={`Active (${activeCount})`} value="active" />
        <SegmentedControlItem label={`Pending (${pendingCount})`} value="PENDING" />
        <SegmentedControlItem label={`Preparing (${prepCount})`} value="PREPARING" />
        <SegmentedControlItem label={`Ready (${readyCount})`} value="READY" />
        <SegmentedControlItem label="Served" value="SERVED" />
      </SegmentedControl>

      {filtered.length === 0 ? (
        <EmptyState
          title="Kitchen Queue Clear"
          description="Active KOTs appear here as soon as you fire orders from Dining Tables or Orders."
          icon={<Icon icon={Flame} size="lg" />}
        />
      ) : (
        <Grid columns={{ minWidth: 270, max: 4, repeat: 'fill' }} gap={3}>
          {filtered.map((k) => {
            const st = getKotStatusDisplay(k.kds_status);
            const elapsed = formatElapsedFromUnix(k.created_at, nowMs);
            return (
              <Card key={k.id} padding={4}>
                <VStack gap={3} height="100%" justify="between">
                  <VStack gap={2}>
                    <HStack justify="between" vAlign="start" gap={2}>
                      <VStack gap={0.5}>
                        <Heading level={5}>{k.kot_number}</Heading>
                        <Text type="supporting" size="xsm" color="secondary">
                          {k.table_code ? `Table ${k.table_code}` : getChannelLabel(k.channel_code ?? 'TAKEAWAY')}
                          {elapsed ? ` · ${elapsed} ago` : ''}
                        </Text>
                      </VStack>
                      <Badge label={st.label} variant={st.variant} />
                    </HStack>

                    <Divider />

                    <VStack gap={1.5}>
                      {k.items_json.map((it, idx) => (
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

                  {k.kds_status !== 'SERVED' && (
                    <HStack justify="end" gap={1.5}>
                      {k.kds_status === 'PENDING' && (
                        <Button
                          label="Start Preparing"
                          size="sm"
                          variant="secondary"
                          onClick={() => void advance(k.id, 'PREPARING')}
                        />
                      )}
                      {(k.kds_status === 'PENDING' || k.kds_status === 'PREPARING') && (
                        <Button
                          label="Mark Ready"
                          size="sm"
                          variant="primary"
                          onClick={() => void advance(k.id, 'READY')}
                        />
                      )}
                      {k.kds_status === 'READY' && (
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
