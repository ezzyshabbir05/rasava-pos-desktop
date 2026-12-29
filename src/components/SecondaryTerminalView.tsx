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
import {
  EMPTY_LOCAL_MENU,
  getApplicableAddonGroups,
  getItemPriceLabel,
  isScheduleActiveNow,
  type LocalMenuItem,
  type LocalMenuPayload,
  type SelectedModifier,
} from '../lib/pos-types.ts';
import { ItemCustomizeDialog } from './pos/ItemCustomizeDialog.tsx';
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
export const LAN_PROTOCOL_VERSION = 1;

function newIdempotencyKey(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function computeLanSignatureHeaders(
  token: string,
  method: string,
  path: string,
): Promise<Record<string, string>> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return {};
  const ts = Math.floor(Date.now() / 1000).toString();
  const data = new TextEncoder().encode(`${token}.${ts}.${method.toUpperCase()}.${path}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  const sig = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return { 'X-Rasava-Lan-Ts': ts, 'X-Rasava-Lan-Sig': sig };
}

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
  section_id?: string | null;
  table_code: string;
  seat_capacity?: number | null;
}

interface LanOrderSummary {
  id: string;
  order_number: string;
  table_id: string | null;
  table_code: string | null;
  status: string;
}

interface LanTableSession {
  table_id: string;
  guest_name: string;
  guest_phone: string;
  party_size: number;
  active_order_id: string | null;
}

interface LanOrderDetail {
  id: string;
  order_number: string;
  table_id?: string | null;
  table_code: string | null;
  items: Array<{ id: string; item_name: string; variation_name?: string | null; quantity_thousandths: number; kitchen_status: string }>;
}

interface LanKot {
  id: string;
  kot_number: string;
  kitchen_status: string;
  table_code?: string | null;
  order_channel_code?: string | null;
  items: Array<{ item_name: string; qty_delta_th?: number }>;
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
  const [upgradeRequired, setUpgradeRequired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [itemNote, setItemNote] = useState('');

  const [tables, setTables] = useState<LanTable[]>([]);
  const [orders, setOrders] = useState<LanOrderSummary[]>([]);
  const [tableSessions, setTableSessions] = useState<LanTableSession[]>([]);
  const [menuPayload, setMenuPayload] = useState<LocalMenuPayload>(EMPTY_LOCAL_MENU);
  const [customItem, setCustomItem] = useState<LocalMenuItem | null>(null);
  const [kots, setKots] = useState<LanKot[]>([]);
  const [activeOrder, setActiveOrder] = useState<LanOrderDetail | null>(null);

  const activeOrderIdRef = useRef<string | null>(null);
  activeOrderIdRef.current = activeOrder?.id ?? null;
  const lastEventSeqRef = useRef<number>(0);
  // Persists Idempotency-Keys across retries for each logical action until it succeeds.
  const pendingKeysRef = useRef<Map<string, string>>(new Map());

  const getPendingKey = useCallback((actionSignature: string): string => {
    let key = pendingKeysRef.current.get(actionSignature);
    if (!key) {
      key = newIdempotencyKey();
      pendingKeysRef.current.set(actionSignature, key);
    }
    return key;
  }, []);

  const clearPendingKey = useCallback((actionSignature: string) => {
    pendingKeysRef.current.delete(actionSignature);
  }, []);

  const lanFetch = useCallback(
    async <T,>(path: string, init?: RequestInit & { idempotencyKey?: string }): Promise<T> => {
      const { idempotencyKey, ...rest } = init ?? {};
      const method = (rest.method ?? 'GET').toUpperCase();
      const sigHeaders = await computeLanSignatureHeaders(session.lanToken, method, path);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.lanToken}`,
        'X-Rasava-Protocol': String(LAN_PROTOCOL_VERSION),
        ...sigHeaders,
      };
      if (idempotencyKey) {
        headers['Idempotency-Key'] = idempotencyKey;
      }
      const res = await fetch(`${session.baseUrl}${path}`, {
        ...rest,
        headers: {
          ...headers,
          ...((rest.headers as Record<string, string> | undefined) ?? {}),
        },
        signal: rest.signal ?? AbortSignal.timeout(8000),
      });
      if (res.status === 401) {
        toast({ type: 'error', body: 'This terminal was disconnected from the main terminal.' });
        onDisconnect();
        throw new Error('Unauthorized');
      }
      const data = await res.json().catch(() => ({}));
      if (res.status === 426) {
        setUpgradeRequired(true);
        const msg = data?.error?.message || 'Please update both terminals to continue.';
        setErr(msg);
        throw new Error(msg);
      }
      if (!res.ok) {
        throw new Error(data?.error?.message || 'Unable to complete request on the main terminal.');
      }
      return data as T;
    },
    [session.baseUrl, session.lanToken, toast, onDisconnect],
  );

  const loadData = useCallback(async () => {
    try {
      const [kotRes, stateRes, floorRes] = await Promise.all([
        lanFetch<{ kitchen_order_tickets: LanKot[] }>('/lan/kitchen_order_tickets'),
        lanFetch<{ orders: LanOrderSummary[]; table_sessions?: LanTableSession[] }>('/lan/state'),
        isKdsOnly ? Promise.resolve({ tables: [] }) : lanFetch<{ tables: LanTable[] }>('/lan/floorplan'),
      ]);
      setKots((kotRes.kitchen_order_tickets ?? []).filter((k) => ['PENDING', 'PREPARING', 'READY'].includes(k.kitchen_status)));
      setOrders(stateRes.orders ?? []);
      setTableSessions(stateRes.table_sessions ?? []);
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
        const health = await fetch(`${match.base_url}/lan/health`, {
          signal: AbortSignal.timeout(4000),
        });
        const hJson = await health.json().catch(() => null);
        const stationMatches =
          !session.stationCode || hJson?.station_code === session.stationCode;
        const protoOk =
          typeof hJson?.protocol_version !== 'number' ||
          hJson.protocol_version >= LAN_PROTOCOL_VERSION;
        if (health.ok && hJson?.service === 'rasava-lan-hub' && stationMatches && protoOk) {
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
            'X-Rasava-Protocol': String(LAN_PROTOCOL_VERSION),
          },
          signal: controller.signal,
        });
        if (res.status === 401) {
          toast({ type: 'error', body: 'This terminal was disconnected from the main terminal.' });
          onDisconnect();
          return;
        }
        if (res.status === 426) {
          setUpgradeRequired(true);
          setErr('Please update both terminals to continue.');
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
              const raw = line.slice(5).trim();
              if (!raw) continue;
              try {
                const ev = JSON.parse(raw) as { type?: string; seq?: number };
                if (ev.type === 'CONNECTED') {
                  // Gap detection: if the main terminal advanced while disconnected, resync state immediately.
                  const serverSeq = typeof ev.seq === 'number' ? ev.seq : 0;
                  if (serverSeq > lastEventSeqRef.current) {
                    lastEventSeqRef.current = serverSeq;
                    void loadData();
                  }
                } else {
                  if (typeof ev.seq === 'number' && ev.seq > lastEventSeqRef.current) {
                    lastEventSeqRef.current = ev.seq;
                  }
                  void loadData();
                }
              } catch {
                void loadData();
              }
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

    // Wake & reconnect immediately when tablet wakes from sleep or Wi-Fi returns.
    const handleWake = () => {
      if (cancelled || document.visibilityState === 'hidden') return;
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
      backoffMs = 1000;
      controller?.abort();
      void loadData();
      void connect();
    };
    window.addEventListener('online', handleWake);
    document.addEventListener('visibilitychange', handleWake);

    return () => {
      cancelled = true;
      window.removeEventListener('online', handleWake);
      document.removeEventListener('visibilitychange', handleWake);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      controller?.abort();
    };
  }, [session, loadData, onSessionUpdated, toast, onDisconnect]);

  async function openTable(tableId: string) {
    setBusy(true);
    const sig = `openTable:${tableId}`;
    try {
      const [ord, menu] = await Promise.all([
        lanFetch<LanOrderDetail>('/lan/orders', {
          method: 'POST',
          idempotencyKey: getPendingKey(sig),
          body: JSON.stringify({ order_channel_code: 'DINE_IN', table_id: tableId, actor_name: session.deviceName }),
        }),
        lanFetch<LocalMenuPayload>('/lan/menu'),
      ]);
      clearPendingKey(sig);
      setActiveOrder(ord);
      setMenuPayload({
        ...EMPTY_LOCAL_MENU,
        ...menu,
      });
    } catch (e) {
      toast({ type: 'error', body: e instanceof Error ? e.message : 'Could not open table' });
    } finally {
      setBusy(false);
    }
  }

  async function addItem(
    itemId: string,
    payload?: {
      variationId: string | null;
      openPriceMinor: number | null;
      qtyThousandths: number;
      modifiers: SelectedModifier[];
      note: string;
    },
  ) {
    if (!activeOrder) return;
    const note = (payload?.note ?? itemNote).trim();
    const sig = `addItem:${activeOrder.id}:${itemId}:${payload?.variationId ?? ''}:${payload?.qtyThousandths ?? 1000}:${payload?.openPriceMinor ?? ''}:${note}:${JSON.stringify(payload?.modifiers ?? [])}`;
    try {
      await lanFetch(`/lan/orders/${activeOrder.id}/items`, {
        method: 'POST',
        idempotencyKey: getPendingKey(sig),
        body: JSON.stringify({
          item_id: itemId,
          variation_id: payload?.variationId ?? null,
          open_price_minor: payload?.openPriceMinor ?? null,
          quantity_thousandths: payload?.qtyThousandths ?? 1000,
          modifiers: payload?.modifiers ?? [],
          note,
        }),
      });
      clearPendingKey(sig);
      setItemNote('');
      const updated = await lanFetch<LanOrderDetail>(`/lan/orders/${activeOrder.id}`);
      setActiveOrder(updated);
    } catch (e) {
      toast({ type: 'error', body: e instanceof Error ? e.message : 'Could not add item' });
    }
  }

  function handleTapMenuItem(item: LocalMenuItem) {
    const needsCustomize =
      item.has_variations ||
      item.item_type === 'COMBO' ||
      item.is_open_price ||
      item.allow_decimals ||
      getApplicableAddonGroups(menuPayload, item.id, null).length > 0;
    if (needsCustomize) {
      setCustomItem(item);
      return;
    }
    void addItem(item.id);
  }

  async function fireKot() {
    if (!activeOrder) return;
    setBusy(true);
    const sig = `fireKot:${activeOrder.id}`;
    try {
      await lanFetch(`/lan/orders/${activeOrder.id}/fire-kot`, {
        method: 'POST',
        idempotencyKey: getPendingKey(sig),
        body: JSON.stringify({ actor_name: session.deviceName }),
      });
      clearPendingKey(sig);
      const updated = await lanFetch<LanOrderDetail>(`/lan/orders/${activeOrder.id}`);
      setActiveOrder(updated);
      toast({ type: 'info', body: 'KOT sent to main terminal.' });
      await loadData();
    } catch (e) {
      toast({ type: 'error', body: e instanceof Error ? e.message : 'Could not fire KOT' });
    } finally {
      setBusy(false);
    }
  }

  async function bumpKot(kot: LanKot) {
    const next = kot.kitchen_status === 'PENDING' ? 'PREPARING' : kot.kitchen_status === 'PREPARING' ? 'READY' : 'SERVED';
    try {
      await lanFetch(`/lan/kitchen_order_tickets/${kot.id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: next }),
      });
      await loadData();
    } catch (e) {
      toast({ type: 'error', body: e instanceof Error ? e.message : 'Could not update KOT' });
    }
  }

  const activeSectionId =
    activeOrder?.table_id
      ? tables.find((t) => t.id === activeOrder.table_id)?.section_id ?? null
      : null;

  const activeCatIds = new Set(
    menuPayload.categories.filter((c) => isScheduleActiveNow(c.availability_schedule)).map((c) => c.id),
  );
  const visibleMenuItems = menuPayload.items.filter(
    (i) =>
      i.is_active &&
      i.is_available &&
      activeCatIds.has(i.category_id) &&
      isScheduleActiveNow(i.availability_schedule) &&
      (i.order_types.length === 0 || i.order_types.includes('DINE_IN')),
  );

  const occupiedTables = new Set(
    orders.filter((o) => o.table_id && !['CLOSED', 'CANCELLED'].includes(o.status)).map((o) => o.table_id!),
  );

  return (
    <>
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
            {upgradeRequired ? (
              <Banner
                status="error"
                container="card"
                title="Update required"
                description={err || 'This terminal version is incompatible with the main terminal. Update both apps.'}
              />
            ) : (!online || err) ? (
              <Banner
                status="warning"
                container="card"
                title={recovering ? 'Finding main terminal on Wi-Fi…' : 'Reconnecting to main terminal'}
                description={err || 'Connection was interrupted. Retrying automatically…'}
                endContent={<Button label="Retry" size="sm" variant="secondary" clickAction={loadData} />}
              />
            ) : null}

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
                      k.kitchen_status === 'PENDING' ? 'PREPARING' : k.kitchen_status === 'PREPARING' ? 'READY' : 'SERVED';
                    return (
                      <Card key={k.id} padding={4}>
                        <VStack gap={3} width="100%">
                          <HStack justify="between" vAlign="center" width="100%">
                            <Heading level={5}>KOT #{k.kot_number}</Heading>
                            <Text type="supporting" color="secondary">{k.kitchen_status}</Text>
                          </HStack>
                          <Text color="secondary">
                            {k.table_code ? `Table ${k.table_code}` : k.order_channel_code || 'Order'}
                          </Text>
                          <List hasDividers density="compact" edge="flush">
                            {(k.items ?? []).map((item, idx) => (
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
                    {activeOrder.items.filter((i) => i.kitchen_status !== 'VOID').length === 0 ? (
                      <Text color="secondary">Select any menu item below to add it to this order.</Text>
                    ) : (
                      <List hasDividers density="compact" edge="flush">
                        {activeOrder.items
                          .filter((i) => i.kitchen_status !== 'VOID')
                          .map((i) => (
                            <ListItem
                              key={i.id}
                              label={i.item_name}
                              description={
                                <Text type="supporting" color="secondary">{i.kitchen_status}</Text>
                              }
                              endContent={
                                <Text weight="semibold" hasTabularNumbers>
                                  {i.quantity_thousandths / 1000}x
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
                  {visibleMenuItems.map((m) => {
                    const needsCustomize =
                      m.has_variations ||
                      m.item_type === 'COMBO' ||
                      m.is_open_price ||
                      m.allow_decimals ||
                      getApplicableAddonGroups(menuPayload, m.id, null).length > 0;
                    return (
                      <ListItem
                        key={m.id}
                        label={m.name}
                        description={
                          <Text type="supporting" color="secondary" hasTabularNumbers>
                            {getItemPriceLabel(menuPayload, m, activeSectionId, 'DINE_IN')}
                          </Text>
                        }
                        endContent={
                          <Button
                            label={needsCustomize ? 'Customise' : 'Add'}
                            size="sm"
                            variant="secondary"
                            onClick={() => handleTapMenuItem(m)}
                          />
                        }
                      />
                    );
                  })}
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
                  const sess = tableSessions.find((s) => s.table_id === t.id);
                  const stateLabel = occupied || sess ? 'Occupied' : 'Free';
                  return (
                    <Card key={t.id} padding={4}>
                      <VStack gap={2}>
                        <HStack justify="between" vAlign="center" width="100%">
                          <Heading level={5}>{t.table_code}</Heading>
                          <Text type="supporting" color="secondary">{stateLabel}</Text>
                        </HStack>
                        <Text type="supporting" color="secondary">
                          {sess?.guest_name
                            ? sess.guest_name
                            : t.seat_capacity
                              ? `${t.seat_capacity} seats`
                              : ''}
                        </Text>
                        <Button
                          label={occupied ? 'Open Order' : sess ? 'Take Order' : 'Start Order'}
                          size="sm"
                          variant={occupied || sess ? 'primary' : 'secondary'}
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
      <ItemCustomizeDialog
        item={customItem}
        menu={menuPayload}
        sectionId={activeSectionId}
        channelCode="DINE_IN"
        cookingPresets={[]}
        onClose={() => setCustomItem(null)}
        onConfirm={(payload) => {
          if (customItem) void addItem(customItem.id, payload);
          setCustomItem(null);
        }}
      />
    </>
  );
}
