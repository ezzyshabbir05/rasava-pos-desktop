import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Divider } from '@astryxdesign/core/Divider';
import { FormLayout } from '@astryxdesign/core/FormLayout';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { InputGroup } from '@astryxdesign/core/InputGroup';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { List, ListItem } from '@astryxdesign/core/List';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Selector } from '@astryxdesign/core/Selector';
import { Switch } from '@astryxdesign/core/Switch';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { Trash2 } from './icons.tsx';
import type { MdnsStatus } from '../lib/bridge-types.ts';
import { formatUnixDateTimeIST } from '../lib/format.ts';
import type { SecondaryTerminalConfig } from '../vite-env.d.ts';

const DEFAULT_LAN_PORT = 47890;

interface PrinterDto {
  id: string;
  name: string;
  connection_type: string;
  address: string;
  port: number;
  paper_width_mm: number;
  fallback_printer_id: string | null;
  opens_cash_drawer: boolean;
  print_roles?: string[];
  station_codes?: string[];
  copies?: number;
  is_active: boolean;
}

interface PendingLanRequestDto {
  id: string;
  device_name: string;
  ip: string;
  match_code: string;
  created_at: number;
  expires_at: number;
}

interface LanStatusDto {
  lan_active?: boolean;
  lan_ip: string;
  lan_port: number;
  pending_requests?: PendingLanRequestDto[];
  mdns?: MdnsStatus;
  clients: Array<{
    id: string;
    device_name: string;
    status: string;
    app_version?: string | null;
    protocol_version?: number | null;
    last_compat_status?: string | null;
    last_seen_at: number;
  }>;
}

export function LanPrintersSettings({
  isSecondary = false,
  secondaryMaster = null,
  onDisconnectMaster,
  onPrintQueueChanged,
  kitchenStations = [],
}: {
  isSecondary?: boolean;
  secondaryMaster?: SecondaryTerminalConfig | null;
  onDisconnectMaster?: () => void;
  onPrintQueueChanged: () => void;
  kitchenStations?: Array<{ id: string; code: string; name: string }>;
}) {
  const toast = useToast();
  const electron = window.rasavaElectron;

  const [lan, setLan] = useState<LanStatusDto | null>(null);
  const [printers, setPrinters] = useState<PrinterDto[]>([]);
  const [windowsPrinters, setWindowsPrinters] = useState<string[]>([]);
  const [copiedKey, setCopiedKey] = useState<'endpoint' | null>(null);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const [matchCodeInputs, setMatchCodeInputs] = useState<Record<string, string>>({});

  const [name, setName] = useState('');
  const [connType, setConnType] = useState<'TCP_9100' | 'WINDOWS_RAW' | 'VIRTUAL'>('TCP_9100');
  const [addr, setAddr] = useState('192.168.1.50');
  const [port, setPort] = useState(9100);
  const [paperWidth, setPaperWidth] = useState<number>(80);
  const [copies, setCopies] = useState<number>(1);
  const [roles, setRoles] = useState<string[]>(['RECEIPT', 'KOT', 'VOID_KOT', 'Z_REPORT']);
  const [stationCodes, setStationCodes] = useState<string[]>([]);
  const [fallbackId, setFallbackId] = useState('');
  const [drawer, setDrawer] = useState(false);

  const load = useCallback(async () => {
    if (!electron) return;
    if (isSecondary) {
      const pRes = await electron.bridge<{ printers: PrinterDto[] }>('/local/printers');
      if (pRes.ok && pRes.data) setPrinters(pRes.data.printers);
      return;
    }
    const [lRes, pRes, wRes] = await Promise.all([
      electron.bridge<LanStatusDto>('/local/lan/status'),
      electron.bridge<{ printers: PrinterDto[] }>('/local/printers'),
      electron.bridge<{ printers: string[] }>('/local/printers/windows'),
    ]);
    if (lRes.ok && lRes.data) setLan(lRes.data);
    if (pRes.ok && pRes.data) setPrinters(pRes.data.printers);
    if (wRes.ok && wRes.data) setWindowsPrinters(wRes.data.printers);
  }, [electron, isSecondary]);

  useEffect(() => {
    void load();
    if (!electron) return;
    return electron.onRealtimeEvent((ev) => {
      if (
        ev.type === 'LAN_CLIENT_PAIRED' ||
        ev.type === 'LAN_PAIR_REQUESTED' ||
        ev.type === 'PAIRED' ||
        ev.type === 'UNLINKED'
      ) {
        void load();
      }
    });
  }, [load, electron]);

  const actualPort = lan?.lan_port ?? DEFAULT_LAN_PORT;
  const endpoint = `http://${lan?.lan_ip || '127.0.0.1'}:${actualPort}`;
  const pendingRequests = lan?.pending_requests ?? [];
  const activeClients = (lan?.clients ?? []).filter((c) => c.status === 'ACTIVE');

  async function copyEndpoint() {
    try {
      await navigator.clipboard.writeText(endpoint);
      setCopiedKey('endpoint');
      window.setTimeout(() => setCopiedKey(null), 2000);
      toast({ type: 'info', body: 'Endpoint copied.' });
    } catch {
      toast({ type: 'error', body: 'Could not copy automatically.' });
    }
  }

  async function handleApproveRequest(id: string) {
    if (!electron) return;
    const code = (matchCodeInputs[id] ?? '').trim();
    if (!/^\d{4}$/.test(code)) {
      toast({ type: 'error', body: 'Enter the 4-digit match code shown on the requesting terminal.' });
      return;
    }
    setActionBusyId(id);
    try {
      const res = await electron.bridge(`/local/lan/requests/${id}/approve`, {
        method: 'POST',
        body: { match_code: code },
      });
      if (!res.ok) toast({ type: 'error', body: res.error?.message || 'Could not approve terminal.' });
      else {
        toast({ type: 'info', body: 'Terminal approved.' });
        setMatchCodeInputs((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }
      await load();
    } finally {
      setActionBusyId(null);
    }
  }

  async function handleRejectRequest(id: string) {
    if (!electron) return;
    setActionBusyId(id);
    try {
      await electron.bridge(`/local/lan/requests/${id}/reject`, { method: 'POST' });
      await load();
    } finally {
      setActionBusyId(null);
    }
  }

  function toggleRole(r: string) {
    setRoles((prev) => (prev.includes(r) ? prev.filter((x) => x !== r) : [...prev, r]));
  }

  function toggleStation(code: string) {
    const up = code.toUpperCase();
    setStationCodes((prev) => (prev.includes(up) ? prev.filter((x) => x !== up) : [...prev, up]));
  }

  async function handleAddPrinter(e: FormEvent) {
    e.preventDefault();
    if (!electron || !name.trim()) return;
    const res = await electron.bridge('/local/printers', {
      method: 'POST',
      body: {
        name: name.trim(),
        connection_type: connType,
        address: connType === 'VIRTUAL' ? 'virtual' : addr.trim(),
        port: connType === 'TCP_9100' ? port : 9100,
        paper_width_mm: paperWidth,
        fallback_printer_id: fallbackId || null,
        opens_cash_drawer: drawer,
        print_roles: roles.length > 0 ? roles : ['RECEIPT', 'KOT', 'VOID_KOT', 'Z_REPORT'],
        station_codes: stationCodes,
        copies,
        is_active: true,
      },
    });
    if (!res.ok) {
      toast({ type: 'error', body: res.error?.message || 'Could not save printer.' });
      return;
    }
    setName('');
    setStationCodes([]);
    setDrawer(false);
    await load();
    toast({ type: 'info', body: 'Printer saved.' });
  }

  return (
    <Grid columns={{ minWidth: 320, max: 2, repeat: 'fit' }} gap={4} align="start">
      {isSecondary ? (
        <Card padding={5}>
          <VStack gap={4} width="100%">
            <VStack gap={1}>
              <Heading level={4}>Host Terminal Connection</Heading>
              <Text color="secondary">
                This Node Terminal uses the Host Terminal for live checks, invoicing, printing, and cloud sync.
              </Text>
            </VStack>
            <MetadataList columns="single" label={{ position: 'start', width: 140 }}>
              <MetadataListItem label="Terminal">{secondaryMaster?.deviceName || 'Node Terminal'}</MetadataListItem>
              <MetadataListItem label="Outlet">{secondaryMaster?.outletName || '—'}</MetadataListItem>
              <MetadataListItem label="Master IP">
                <Text type="code">{secondaryMaster?.baseUrl || '—'}</Text>
              </MetadataListItem>
            </MetadataList>
            {onDisconnectMaster && (
              <HStack>
                <Button
                  label="Disconnect from Master"
                  variant="destructive"
                  size="sm"
                  onClick={onDisconnectMaster}
                />
              </HStack>
            )}
          </VStack>
        </Card>
      ) : (
        <Card padding={5}>
          <VStack gap={4} width="100%">
            <VStack gap={1}>
              <Heading level={4}>Connected Terminals</Heading>
              <Text color="secondary">
                Approve Node Terminals on the same Wi-Fi. Staff permissions apply to every terminal automatically.
              </Text>
            </VStack>

            <InputGroup label="Host Terminal Endpoint">
              <TextInput
                label="Host Terminal Endpoint"
                isLabelHidden
                isReadOnly
                value={endpoint}
                width="100%"
              />
              <Button
                label={copiedKey === 'endpoint' ? 'Copied' : 'Copy'}
                variant="secondary"
                onClick={() => void copyEndpoint()}
              />
            </InputGroup>

            <MetadataList columns="single" label={{ position: 'start', width: 150 }}>
              <MetadataListItem label="Status">
                {lan?.lan_active === false ? 'Stopped' : 'Ready'}
              </MetadataListItem>
              <MetadataListItem label="Discovery">
                {lan?.mdns?.active
                  ? 'Active'
                  : lan?.mdns?.available === false
                    ? 'Manual IP only'
                    : 'Standby'}
              </MetadataListItem>
            </MetadataList>

            {pendingRequests.length > 0 && (
              <>
                <Divider />
                <VStack gap={2} width="100%">
                  <Heading level={5}>Pending Approvals ({pendingRequests.length})</Heading>
                  <List hasDividers density="compact" edge="flush">
                    {pendingRequests.map((req) => (
                      <ListItem
                        key={req.id}
                        label={req.device_name}
                        description={
                          <Text type="supporting" color="secondary">
                            {req.ip} · Enter 4-digit code shown on terminal
                          </Text>
                        }
                        endContent={
                          <HStack gap={2} vAlign="center">
                            <TextInput
                              label="Match code"
                              isLabelHidden
                              placeholder="0000"
                              value={matchCodeInputs[req.id] ?? ''}
                              onChange={(val) =>
                                setMatchCodeInputs((prev) => ({
                                  ...prev,
                                  [req.id]: String(val).replace(/\D/g, '').slice(0, 4),
                                }))
                              }
                              width={88}
                            />
                            <Button
                              label="Reject"
                              size="sm"
                              variant="ghost"
                              isDisabled={actionBusyId === req.id}
                              onClick={() => void handleRejectRequest(req.id)}
                            />
                            <Button
                              label="Approve"
                              size="sm"
                              variant="primary"
                              isLoading={actionBusyId === req.id}
                              isDisabled={(matchCodeInputs[req.id] ?? '').length !== 4}
                              onClick={() => void handleApproveRequest(req.id)}
                            />
                          </HStack>
                        }
                      />
                    ))}
                  </List>
                </VStack>
              </>
            )}

            {activeClients.length > 0 && (
              <>
                <Divider />
                <VStack gap={2} width="100%">
                  <Heading level={5}>Paired Terminals ({activeClients.length})</Heading>
                  <List hasDividers density="compact" edge="flush">
                    {activeClients.map((c) => (
                      <ListItem
                        key={c.id}
                        label={c.device_name}
                        description={
                          <Text type="supporting" color="secondary">
                            {c.app_version ? `v${c.app_version}` : 'v?'}
                            {c.protocol_version ? ` · proto v${c.protocol_version}` : ''}
                            {c.last_compat_status && c.last_compat_status !== 'COMPATIBLE'
                              ? ` · ${c.last_compat_status}`
                              : ''}
                            {' · '}Last seen {formatUnixDateTimeIST(c.last_seen_at)}
                          </Text>
                        }
                        endContent={
                          <Button
                            label="Revoke"
                            size="sm"
                            variant="ghost"
                            clickAction={async () => {
                              if (!electron) return;
                              const res = await electron.bridge(`/local/lan/clients/${c.id}/revoke`, { method: 'POST' });
                              if (!res.ok) {
                                toast({ type: 'error', body: res.error?.message || 'Failed to revoke terminal.' });
                                return;
                              }
                              await load();
                            }}
                          />
                        }
                      />
                    ))}
                  </List>
                </VStack>
              </>
            )}
          </VStack>
        </Card>
      )}

      <Card padding={5}>
        <VStack gap={4} width="100%">
          <VStack gap={1}>
            <Heading level={4}>Printers</Heading>
            <Text color="secondary">
              Configure ESC/POS network printers and optional fallback routing.
            </Text>
          </VStack>

          <form onSubmit={(e) => void handleAddPrinter(e)}>
            <FormLayout direction="vertical">
              <Grid columns={{ minWidth: 160, max: 2, repeat: 'fit' }} gap={3} align="start">
                <TextInput
                  label="Printer Name"
                  isRequired
                  placeholder="Tandoor / Main Counter"
                  value={name}
                  onChange={setName}
                  width="100%"
                />
                <Selector
                  label="Connection Type"
                  options={[
                    { value: 'TCP_9100', label: 'Network (TCP 9100)' },
                    { value: 'WINDOWS_RAW', label: 'USB / Windows Printer (RAW)' },
                    { value: 'VIRTUAL', label: 'Virtual (Test / No Hardware)' },
                  ]}
                  value={connType}
                  onChange={(v) => {
                    if (!v) return;
                    setConnType(v as 'TCP_9100' | 'WINDOWS_RAW' | 'VIRTUAL');
                    if (v === 'WINDOWS_RAW' && windowsPrinters.length > 0) setAddr(windowsPrinters[0]);
                  }}
                  width="100%"
                />
                {connType === 'TCP_9100' && (
                  <>
                    <TextInput label="TCP IP Address" isRequired value={addr} onChange={setAddr} width="100%" />
                    <NumberInput label="Port" value={port} onChange={(v) => setPort(v ?? 9100)} min={1} max={65535} />
                  </>
                )}
                {connType === 'WINDOWS_RAW' && (
                  windowsPrinters.length > 0 ? (
                    <Selector
                      label="Windows Printer"
                      options={windowsPrinters.map((wp) => ({ value: wp, label: wp }))}
                      value={addr}
                      onChange={(v) => v && setAddr(v)}
                      width="100%"
                    />
                  ) : (
                    <TextInput
                      label="Exact Windows Printer Name"
                      isRequired
                      placeholder="e.g. EPSON TM-T82 Receipt"
                      value={addr}
                      onChange={setAddr}
                      width="100%"
                    />
                  )
                )}
                <Selector
                  label="Paper Width"
                  options={[
                    { value: '80', label: '80mm (48 cols)' },
                    { value: '58', label: '58mm (32 cols)' },
                  ]}
                  value={String(paperWidth)}
                  onChange={(v) => v && setPaperWidth(Number(v))}
                  width="100%"
                />
                <NumberInput label="Copies" value={copies} onChange={(v) => setCopies(v ?? 1)} min={1} max={5} />
                <Selector
                  label="Fallback Printer"
                  options={[
                    { value: '', label: 'None' },
                    ...printers.map((p) => ({ value: p.id, label: p.name })),
                  ]}
                  value={fallbackId}
                  onChange={(v) => setFallbackId(v || '')}
                  width="100%"
                />
              </Grid>
              <VStack gap={1.5}>
                <Text size="sm" weight="medium">Print Roles</Text>
                <HStack gap={1.5} wrap="wrap">
                  {(['RECEIPT', 'KOT', 'VOID_KOT', 'Z_REPORT'] as const).map((r) => (
                    <Button
                      key={r}
                      label={r.replace('_', ' ')}
                      size="sm"
                      variant={roles.includes(r) ? 'primary' : 'secondary'}
                      onClick={() => toggleRole(r)}
                    />
                  ))}
                </HStack>
              </VStack>
              {kitchenStations.length > 0 && (roles.includes('KOT') || roles.includes('VOID_KOT')) && (
                <VStack gap={1.5}>
                  <Text size="sm" weight="medium">Route Kitchen Stations (leave empty for all)</Text>
                  <HStack gap={1.5} wrap="wrap">
                    {kitchenStations.map((st) => (
                      <Button
                        key={st.id}
                        label={`${st.name} (${st.code})`}
                        size="sm"
                        variant={stationCodes.includes(st.code.toUpperCase()) ? 'primary' : 'secondary'}
                        onClick={() => toggleStation(st.code)}
                      />
                    ))}
                  </HStack>
                </VStack>
              )}
              <Switch label="Pulse cash drawer on print" value={drawer} onChange={setDrawer} />
              <HStack>
                <Button type="submit" label="Add Printer" variant="secondary" />
              </HStack>
            </FormLayout>
          </form>

          {printers.length > 0 && (
            <>
              <Divider />
              <List hasDividers density="compact" edge="flush">
                {printers.map((p) => {
                  const fallbackName = p.fallback_printer_id
                    ? printers.find((x) => x.id === p.fallback_printer_id)?.name || 'configured'
                    : null;
                  return (
                    <ListItem
                      key={p.id}
                      label={p.name}
                      description={
                        <Text type="supporting" color="secondary">
                          {p.connection_type === 'TCP_9100' ? `${p.address}:${p.port}` : p.connection_type === 'WINDOWS_RAW' ? `USB/Win: ${p.address}` : 'Virtual preview'}
                          {` · ${p.paper_width_mm}mm`}
                          {(p.print_roles?.length ?? 0) > 0 ? ` · ${p.print_roles!.join(', ')}` : ''}
                          {(p.station_codes?.length ?? 0) > 0 ? ` · Stations: ${p.station_codes!.join(', ')}` : ''}
                          {fallbackName ? ` · Fallback: ${fallbackName}` : ''}
                        </Text>
                      }
                      endContent={
                        <HStack gap={1} vAlign="center">
                          <Button
                            label="Test"
                            size="sm"
                            variant="ghost"
                            clickAction={async () => {
                              if (!electron) return;
                              const res = await electron.bridge(`/local/printers/${p.id}/test`, { method: 'POST' });
                              if (!res.ok) {
                                toast({ type: 'error', body: res.error?.message || 'Test print failed.' });
                                return;
                              }
                              onPrintQueueChanged();
                              toast({ type: 'info', body: 'Test print queued.' });
                            }}
                          />
                          <IconButton
                            label={`Remove ${p.name}`}
                            size="sm"
                            variant="ghost"
                            icon={<Icon icon={Trash2} size="sm" />}
                            clickAction={async () => {
                              if (!electron) return;
                              const res = await electron.bridge(`/local/printers/${p.id}`, { method: 'DELETE' });
                              if (!res.ok) {
                                toast({ type: 'error', body: res.error?.message || 'Failed to remove printer.' });
                                return;
                              }
                              await load();
                            }}
                          />
                        </HStack>
                      }
                    />
                  );
                })}
              </List>
            </>
          )}
        </VStack>
      </Card>
    </Grid>
  );
}
