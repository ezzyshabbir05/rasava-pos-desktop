import { useCallback, useEffect, useRef, useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Grid } from '@astryxdesign/core/Grid';
import { HStack, Layout, LayoutContent, VStack } from '@astryxdesign/core/Layout';
import { List, ListItem } from '@astryxdesign/core/List';
import { Section } from '@astryxdesign/core/Section';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Heading, Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import type { DiscoveredMaster } from '../lib/bridge-types.ts';
import { formatINR } from '../lib/pos-types.ts';
import { WindowTitleBar } from './WindowTitleBar.tsx';

export interface SecondarySession {
  baseUrl: string;
  lanToken: string;
  deviceName: string;
  role: 'SECONDARY_PC' | 'CAPTAIN' | 'KDS';
  outletCode?: string;
  outletName?: string;
  stationCode?: string;
}

export const DEFAULT_LAN_PORT = 47890;

export function normalizeLanBaseUrl(raw: string): string {
  let trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) {
    trimmed = `http://${trimmed}`;
  }
  try {
    const u = new URL(trimmed);
    if (!u.port) u.port = String(DEFAULT_LAN_PORT);
    return `${u.protocol}//${u.host}`;
  } catch {
    return trimmed;
  }
}

export function isValidSecondarySession(value: unknown): value is SecondarySession {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.baseUrl === 'string' &&
    v.baseUrl.length > 0 &&
    typeof v.lanToken === 'string' &&
    v.lanToken.length > 0 &&
    typeof v.deviceName === 'string' &&
    v.deviceName.length > 0 &&
    (v.role === 'SECONDARY_PC' || v.role === 'CAPTAIN' || v.role === 'KDS')
  );
}

interface LanTable {
  id: string;
  table_code: string;
  capacity: number;
}

interface LanOrderSummary {
  id: string;
  order_number: string;
  table_id: string | null;
  table_code: string | null;
  status: string;
}

interface LanOrderDetail {
  id: string;
  order_number: string;
  table_code: string | null;
  items: Array<{ id: string; item_name: string; qty_thousandths: number; kot_status: string }>;
}

interface LanMenuItem {
  id: string;
  name: string;
  base_price_minor: number;
  has_variations?: boolean;
  is_active: boolean;
  is_available: boolean;
}

interface LanKot {
  id: string;
  kot_number: string;
  kds_status: string;
  table_code?: string | null;
  channel_code?: string | null;
  items_json: Array<{ item_name: string; qty_delta_th?: number }>;
}

const ROLE_LABELS: Record<SecondarySession['role'], string> = {
  SECONDARY_PC: 'Secondary Counter',
  CAPTAIN: 'Captain Device',
  KDS: 'Kitchen Display',
};

export function SecondaryTerminalView({
  session,
  onSessionUpdated,
  onDisconnect,
}: {
  session: SecondarySession;
  onSessionUpdated?: (next: SecondarySession) => void;
  onDisconnect: () => void;
}) {
  const toast = useToast();
  const isKdsOnly = session.role === 'KDS';
  const [tab, setTab] = useState<'tables' | 'kots'>(isKdsOnly ? 'kots' : 'tables');
  const [online, setOnline] = useState(true);
  const [recovering, setRecovering] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [itemNote, setItemNote] = useState('');

  const [tables, setTables] = useState<LanTable[]>([]);
  const [orders, setOrders] = useState<LanOrderSummary[]>([]);
  const [menuItems, setMenuItems] = useState<LanMenuItem[]>([]);
  const [kots, setKots] = useState<LanKot[]>([]);
  const [activeOrder, setActiveOrder] = useState<LanOrderDetail | null>(null);

  const activeOrderIdRef = useRef<string | null>(null);
  activeOrderIdRef.current = activeOrder?.id ?? null;

  const lanFetch = useCallback(
    async <T,>(path: string, init?: RequestInit): Promise<T> => {
      const res = await fetch(`${session.baseUrl}${path}`, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.lanToken}`,
          ...(init?.headers ?? {}),
        },
      });
      if (res.status === 401) {
        toast({ type: 'error', body: 'This terminal was revoked from the Master Station.' });
        onDisconnect();
        throw new Error('Unauthorized');
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error?.message || `LAN request failed (${res.status})`);
      }
      return data as T;
    },
    [session.baseUrl, session.lanToken, toast, onDisconnect],
  );

  const loadData = useCallback(async () => {
    try {
      const [kotRes, stateRes, floorRes] = await Promise.all([
        lanFetch<{ kots: LanKot[] }>('/lan/kots'),
        lanFetch<{ orders: LanOrderSummary[] }>('/lan/state'),
        isKdsOnly ? Promise.resolve({ tables: [] }) : lanFetch<{ tables: LanTable[] }>('/lan/floorplan'),
      ]);
      setKots((kotRes.kots ?? []).filter((k) => ['PENDING', 'PREPARING', 'READY'].includes(k.kds_status)));
      setOrders(stateRes.orders ?? []);
      if (!isKdsOnly) setTables(floorRes.tables ?? []);
      if (activeOrderIdRef.current) {
        try {
          const updated = await lanFetch<LanOrderDetail>(`/lan/orders/${activeOrderIdRef.current}`);
          setActiveOrder(updated);
        } catch {
          // Order may have been closed on Master Station
        }
      }
      setOnline(true);
      setErr(null);
    } catch (e) {
      setOnline(false);
      if (e instanceof Error && e.message !== 'Unauthorized') {
        setErr(e.message);
      }
    }
  }, [lanFetch, isKdsOnly]);

  // Live SSE stream via fetch() + ReadableStream with mDNS auto-recovery on Master IP change
  useEffect(() => {
    let cancelled = false;
    let backoffMs = 1000;
    let consecutiveFails = 0;
    let retryTimer: number | null = null;
    let controller: AbortController | null = null;

    async function tryRelocateViaMdns(): Promise<boolean> {
      const electron = window.rasavaElectron;
      if (!electron || (!session.stationCode && !session.outletCode)) return false;
      setRecovering(true);
      try {
        const res = await electron.bridge<{ masters: DiscoveredMaster[] }>('/local/lan/discover');
        const masters = res.ok && res.data?.masters ? res.data.masters : [];
        const match = masters.find(
          (m) =>
            (session.stationCode && m.station_code === session.stationCode) ||
            (session.outletCode && m.outlet_code === session.outletCode),
        );
        if (!match || match.base_url === session.baseUrl) return false;
        const health = await fetch(`${match.base_url}/lan/health`);
        const hJson = await health.json().catch(() => null);
        if (health.ok && hJson?.service === 'rasava-lan-hub') {
          const updated: SecondarySession = {
            ...session,
            baseUrl: match.base_url,
            outletName: match.outlet_name || session.outletName,
          };
          onSessionUpdated?.(updated);
          toast({ type: 'info', body: `Reconnected to Master Station at ${match.ip}:${match.port}.` });
          return true;
        }
        return false;
      } catch {
        return false;
      } finally {
        if (!cancelled) setRecovering(false);
      }
    }

    async function connect() {
      if (cancelled) return;
      controller = new AbortController();
      try {
        const res = await fetch(`${session.baseUrl}/lan/events`, {
          headers: {
            Authorization: `Bearer ${session.lanToken}`,
            Accept: 'text/event-stream',
          },
          signal: controller.signal,
        });
        if (res.status === 401) {
          toast({ type: 'error', body: 'This terminal was revoked from the Master Station.' });
          onDisconnect();
          return;
        }
        if (!res.ok || !res.body) {
          throw new Error(`Stream returned ${res.status}`);
        }
        backoffMs = 1000;
        consecutiveFails = 0;
        setOnline(true);
        setErr(null);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        while (!cancelled) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx).replace(/\r$/, '');
            buf = buf.slice(idx + 1);
            if (line.startsWith('data:')) {
              void loadData();
            }
          }
        }
      } catch {
        if (cancelled) return;
        setOnline(false);
        consecutiveFails += 1;
        if (consecutiveFails >= 2) {
          const relocated = await tryRelocateViaMdns();
          if (relocated) return;
        }
      }

      if (!cancelled) {
        retryTimer = window.setTimeout(() => void connect(), backoffMs);
        backoffMs = Math.min(15000, backoffMs * 2);
      }
    }

    void loadData();
    void connect();

    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      controller?.abort();
    };
  }, [session, loadData, onSessionUpdated, toast, onDisconnect]);

  async function openTable(tableId: string) {
    setBusy(true);
    try {
      const [ord, menu] = await Promise.all([
        lanFetch<LanOrderDetail>('/lan/orders', {
          method: 'POST',
          body: JSON.stringify({ channel_code: 'DINE_IN', table_id: tableId, actor_name: session.deviceName }),
        }),
        lanFetch<{ items: LanMenuItem[] }>('/lan/menu'),
      ]);
      setActiveOrder(ord);
      setMenuItems((menu.items ?? []).filter((i) => i.is_active && i.is_available));
    } catch (e) {
      toast({ type: 'error', body: e instanceof Error ? e.message : 'Could not open table' });
    } finally {
      setBusy(false);
    }
  }

  async function addItem(itemId: string) {
    if (!activeOrder) return;
    try {
      await lanFetch(`/lan/orders/${activeOrder.id}/items`, {
        method: 'POST',
        body: JSON.stringify({
          item_id: itemId,
          qty_thousandths: 1000,
          modifiers: [],
          note: itemNote.trim(),
        }),
      });
      setItemNote('');
      const updated = await lanFetch<LanOrderDetail>(`/lan/orders/${activeOrder.id}`);
      setActiveOrder(updated);
    } catch (e) {
      toast({ type: 'error', body: e instanceof Error ? e.message : 'Could not add item' });
    }
  }

  async function fireKot() {
    if (!activeOrder) return;
    setBusy(true);
    try {
      await lanFetch(`/lan/orders/${activeOrder.id}/fire-kot`, {
        method: 'POST',
        body: JSON.stringify({ actor_name: session.deviceName }),
      });
      const updated = await lanFetch<LanOrderDetail>(`/lan/orders/${activeOrder.id}`);
      setActiveOrder(updated);
      toast({ type: 'info', body: 'KOT sent to Master Station & Kitchen.' });
      await loadData();
    } catch (e) {
      toast({ type: 'error', body: e instanceof Error ? e.message : 'Could not fire KOT' });
    } finally {
      setBusy(false);
    }
  }

  async function bumpKot(kot: LanKot) {
    const next = kot.kds_status === 'PENDING' ? 'PREPARING' : kot.kds_status === 'PREPARING' ? 'READY' : 'SERVED';
    try {
      await lanFetch(`/lan/kots/${kot.id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: next }),
      });
      await loadData();
    } catch (e) {
      toast({ type: 'error', body: e instanceof Error ? e.message : 'Could not update KOT' });
    }
  }

  const occupiedTables = new Set(
    orders.filter((o) => o.table_id && !['CLOSED', 'CANCELLED'].includes(o.status)).map((o) => o.table_id!),
  );

  return (
    <Layout
      height="fill"
      header={
        <VStack gap={0} width="100%">
          <WindowTitleBar surfaceMode="section" />
          <Section variant="section" paddingInline={5} paddingBlock={3} dividers={['bottom']}>
            <HStack justify="between" vAlign="center" width="100%" gap={3} wrap="wrap">
              <VStack gap={0.5}>
                <Heading level={5}>{session.deviceName}</Heading>
                <Text type="supporting" color="secondary">
                  {ROLE_LABELS[session.role]} · {session.baseUrl}
                </Text>
              </VStack>
              <HStack gap={2} vAlign="center">
                {!isKdsOnly && (
                  <SegmentedControl
                    label="Secondary terminal view"
                    size="sm"
                    value={tab}
                    onChange={(v) => {
                      setActiveOrder(null);
                      setTab(v as 'tables' | 'kots');
                    }}
                  >
                    <SegmentedControlItem label="Tables" value="tables" />
                    <SegmentedControlItem label={`KOTs (${kots.length})`} value="kots" />
                  </SegmentedControl>
                )}
                <Button label="Refresh" size="sm" variant="ghost" clickAction={loadData} />
                <Button label="Disconnect" size="sm" variant="secondary" onClick={onDisconnect} />
              </HStack>
            </HStack>
          </Section>
        </VStack>
      }
      content={
        <LayoutContent padding={5}>
          <VStack gap={4} width="100%">
            {(!online || err) && (
              <Banner
                status="warning"
                container="card"
                title={recovering ? 'Searching for Master Station on Wi-Fi…' : 'Reconnecting to Master Station'}
                description={err || `Connection to ${session.baseUrl} was interrupted. Retrying automatically…`}
                endContent={<Button label="Retry" size="sm" variant="secondary" clickAction={loadData} />}
              />
            )}

            {tab === 'kots' || isKdsOnly ? (
              kots.length === 0 ? (
                <EmptyState
                  title="No active kitchen tickets"
                  description="New KOTs fired from any counter or Captain device appear here live."
                />
              ) : (
                <Grid columns={{ minWidth: 260, max: 4, repeat: 'fit' }} gap={3}>
                  {kots.map((k) => {
                    const next =
                      k.kds_status === 'PENDING' ? 'PREPARING' : k.kds_status === 'PREPARING' ? 'READY' : 'SERVED';
                    return (
                      <Card key={k.id} padding={4}>
                        <VStack gap={3} width="100%">
                          <HStack justify="between" vAlign="center" width="100%">
                            <Heading level={5}>KOT #{k.kot_number}</Heading>
                            <Text type="supporting" color="secondary">{k.kds_status}</Text>
                          </HStack>
                          <Text color="secondary">
                            {k.table_code ? `Table ${k.table_code}` : k.channel_code || 'Order'}
                          </Text>
                          <List hasDividers density="compact" edge="flush">
                            {(k.items_json ?? []).map((item, idx) => (
                              <ListItem
                                key={idx}
                                label={item.item_name}
                                endContent={
                                  <Text weight="semibold" hasTabularNumbers>
                                    {(item.qty_delta_th ?? 1000) / 1000}x
                                  </Text>
                                }
                              />
                            ))}
                          </List>
                          <Button
                            label={`Mark ${next}`}
                            variant="primary"
                            size="sm"
                            width="100%"
                            clickAction={() => bumpKot(k)}
                          />
                        </VStack>
                      </Card>
                    );
                  })}
                </Grid>
              )
            ) : activeOrder ? (
              <VStack gap={4} width="100%">
                <HStack justify="between" vAlign="center" width="100%" wrap="wrap" gap={2}>
                  <HStack gap={2} vAlign="center">
                    <Button label="Back to Tables" size="sm" variant="secondary" onClick={() => setActiveOrder(null)} />
                    <Heading level={4}>
                      {activeOrder.table_code ? `Table ${activeOrder.table_code} · ` : ''}
                      {activeOrder.order_number}
                    </Heading>
                  </HStack>
                  <Button
                    label="Fire KOT"
                    variant="primary"
                    size="sm"
                    isLoading={busy}
                    clickAction={fireKot}
                  />
                </HStack>

                <Section variant="muted" padding={4}>
                  <VStack gap={2} width="100%">
                    <Heading level={5}>Order Items</Heading>
                    {activeOrder.items.filter((i) => i.kot_status !== 'VOID').length === 0 ? (
                      <Text color="secondary">Select any menu item below to add it to this order.</Text>
                    ) : (
                      <List hasDividers density="compact" edge="flush">
                        {activeOrder.items
                          .filter((i) => i.kot_status !== 'VOID')
                          .map((i) => (
                            <ListItem
                              key={i.id}
                              label={i.item_name}
                              description={
                                <Text type="supporting" color="secondary">{i.kot_status}</Text>
                              }
                              endContent={
                                <Text weight="semibold" hasTabularNumbers>
                                  {i.qty_thousandths / 1000}x
                                </Text>
                              }
                            />
                          ))}
                      </List>
                    )}
                  </VStack>
                </Section>

                <TextInput
                  label="Item Note (optional)"
                  placeholder="e.g. Less spicy, no onion — applied to next item added"
                  value={itemNote}
                  onChange={setItemNote}
                  hasClear
                  width="100%"
                />

                <List hasDividers density="balanced" edge="flush">
                  {menuItems.map((m) => (
                    <ListItem
                      key={m.id}
                      label={m.name}
                      description={
                        <Text type="supporting" color="secondary" hasTabularNumbers>
                          {m.has_variations ? 'Variants · ' : ''}{formatINR(m.base_price_minor)}
                        </Text>
                      }
                      endContent={
                        <Button
                          label="Add"
                          size="sm"
                          variant="secondary"
                          clickAction={() => addItem(m.id)}
                        />
                      }
                    />
                  ))}
                </List>
              </VStack>
            ) : tables.length === 0 ? (
              <EmptyState
                title="No tables available"
                description="Add dining tables on the Master Station dashboard."
              />
            ) : (
              <Grid columns={{ minWidth: 160, max: 6, repeat: 'fit' }} gap={3}>
                {tables.map((t) => {
                  const occupied = occupiedTables.has(t.id);
                  return (
                    <Card key={t.id} padding={4}>
                      <VStack gap={2}>
                        <HStack justify="between" vAlign="center" width="100%">
                          <Heading level={5}>{t.table_code}</Heading>
                          <Text type="supporting" color="secondary">{occupied ? 'Active' : 'Free'}</Text>
                        </HStack>
                        <Text type="supporting" color="secondary">{t.capacity} seats</Text>
                        <Button
                          label={occupied ? 'Open Order' : 'Start Order'}
                          size="sm"
                          variant={occupied ? 'primary' : 'secondary'}
                          width="100%"
                          isLoading={busy}
                          clickAction={() => openTable(t.id)}
                        />
                      </VStack>
                    </Card>
                  );
                })}
              </Grid>
            )}
          </VStack>
        </LayoutContent>
      }
    />
  );
}
