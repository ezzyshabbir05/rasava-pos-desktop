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
import { Trash2 } from 'lucide-react';
import type { MdnsStatus } from '../lib/bridge-types.ts';
import { formatUnixDateTimeIST } from '../lib/format.ts';
import { DEFAULT_LAN_PORT } from './SecondaryTerminalView.tsx';

interface PrinterDto {
  id: string;
  name: string;
  connection_type: string;
  address: string;
  port: number;
  paper_width_mm: number;
  fallback_printer_id: string | null;
  opens_cash_drawer: boolean;
  is_active: boolean;
}

interface LanStatusDto {
  lan_active?: boolean;
  lan_ip: string;
  lan_port: number;
  pairing: { pairing_code: string; expires_at: number } | null;
  mdns?: MdnsStatus;
  clients: Array<{ id: string; device_name: string; role: string; status: string; last_seen_at: number }>;
}

const ROLE_LABELS: Record<string, string> = {
  SECONDARY_PC: 'Secondary Counter',
  CAPTAIN: 'Captain Device',
  KDS: 'Kitchen Display',
};

export function LanPrintersSettings({ onPrintQueueChanged }: { onPrintQueueChanged: () => void }) {
  const toast = useToast();
  const electron = window.rasavaElectron;

  const [lan, setLan] = useState<LanStatusDto | null>(null);
  const [printers, setPrinters] = useState<PrinterDto[]>([]);
  const [copiedKey, setCopiedKey] = useState<'endpoint' | 'code' | null>(null);
  const [codeBusy, setCodeBusy] = useState(false);

  const [name, setName] = useState('');
  const [addr, setAddr] = useState('192.168.1.50');
  const [port, setPort] = useState(9100);
  const [fallbackId, setFallbackId] = useState('');
  const [drawer, setDrawer] = useState(false);

  const load = useCallback(async () => {
    if (!electron) return;
    const [lRes, pRes] = await Promise.all([
      electron.bridge<LanStatusDto>('/local/lan/status'),
      electron.bridge<{ printers: PrinterDto[] }>('/local/printers'),
    ]);
    if (lRes.ok && lRes.data) setLan(lRes.data);
    if (pRes.ok && pRes.data) setPrinters(pRes.data.printers);
  }, [electron]);

  useEffect(() => {
    void load();
    if (!electron) return;
    return electron.onRealtimeEvent((ev) => {
      if (ev.type === 'LAN_CLIENT_PAIRED' || ev.type === 'PAIRED' || ev.type === 'UNLINKED') {
        void load();
      }
    });
  }, [load, electron]);

  const actualPort = lan?.lan_port ?? DEFAULT_LAN_PORT;
  const endpoint = `http://${lan?.lan_ip || '127.0.0.1'}:${actualPort}`;
  const activeClients = (lan?.clients ?? []).filter((c) => c.status === 'ACTIVE');

  async function copyValue(value: string, key: 'endpoint' | 'code') {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 2000);
      toast({ type: 'info', body: key === 'code' ? 'Pairing code copied.' : 'Endpoint copied.' });
    } catch {
      toast({ type: 'error', body: 'Could not copy automatically.' });
    }
  }

  async function handleGenerateCode() {
    if (!electron) return;
    setCodeBusy(true);
    try {
      await electron.bridge('/local/lan/code', { method: 'POST' });
      await load();
    } finally {
      setCodeBusy(false);
    }
  }

  async function handleAddPrinter(e: FormEvent) {
    e.preventDefault();
    if (!electron || !name.trim()) return;
    const res = await electron.bridge('/local/printers', {
      method: 'POST',
      body: {
        name: name.trim(),
        connection_type: 'TCP_9100',
        address: addr.trim(),
        port,
        paper_width_mm: 80,
        fallback_printer_id: fallbackId || null,
        opens_cash_drawer: drawer,
        is_active: true,
      },
    });
    if (res.ok) {
      setName('');
      await load();
      toast({ type: 'info', body: 'Printer saved.' });
    }
  }

  return (
    <Grid columns={{ minWidth: 320, max: 2, repeat: 'fit' }} gap={4} align="start">
      <Card padding={5}>
        <VStack gap={4} width="100%">
          <VStack gap={1}>
            <Heading level={4}>Local Network</Heading>
            <Text color="secondary">
              Secondary counters, Captain devices, and Kitchen Displays connect directly over shop Wi-Fi without internet.
            </Text>
          </VStack>

          <FormLayout direction="vertical">
            <InputGroup label="Master Station Endpoint">
              <TextInput
                label="Master Station Endpoint"
                isLabelHidden
                isReadOnly
                value={endpoint}
                width="100%"
              />
              <Button
                label={copiedKey === 'endpoint' ? 'Copied' : 'Copy'}
                variant="secondary"
                onClick={() => void copyValue(endpoint, 'endpoint')}
              />
            </InputGroup>

            {lan?.pairing ? (
              <InputGroup
                label="6-Digit Pairing Code"
                description={`Expires ${formatUnixDateTimeIST(lan.pairing.expires_at)}`}
              >
                <TextInput
                  label="6-Digit Pairing Code"
                  isLabelHidden
                  isReadOnly
                  value={lan.pairing.pairing_code}
                  width="100%"
                />
                <Button
                  label={copiedKey === 'code' ? 'Copied' : 'Copy'}
                  variant="secondary"
                  onClick={() => void copyValue(lan.pairing!.pairing_code, 'code')}
                />
              </InputGroup>
            ) : (
              <VStack gap={2} width="100%">
                <Text color="secondary">
                  No active pairing code. Generate one to connect a new device over Wi-Fi.
                </Text>
                <HStack>
                  <Button
                    label="Generate Pairing Code"
                    variant="primary"
                    isLoading={codeBusy}
                    onClick={() => void handleGenerateCode()}
                  />
                </HStack>
              </VStack>
            )}
          </FormLayout>

          <MetadataList columns="single" label={{ position: 'start', width: 150 }}>
            <MetadataListItem label="LAN Hub">
              {lan?.lan_active === false ? 'Stopped' : `Listening on port ${actualPort}`}
            </MetadataListItem>
            <MetadataListItem label="Auto-discovery">
              {lan?.mdns?.active
                ? `Active (${lan.mdns.service_type})`
                : lan?.mdns?.available === false
                  ? 'Unavailable — use manual IP'
                  : 'Standby'}
            </MetadataListItem>
          </MetadataList>

          <Text type="supporting" color="secondary">
            Each pairing code is single-use. Connect all devices to the same Wi-Fi (avoid Guest Wi-Fi / AP isolation).
          </Text>

          {activeClients.length > 0 && (
            <>
              <Divider />
              <VStack gap={2} width="100%">
                <Heading level={5}>Paired Devices ({activeClients.length})</Heading>
                <List hasDividers density="compact" edge="flush">
                  {activeClients.map((c) => (
                    <ListItem
                      key={c.id}
                      label={c.device_name}
                      description={
                        <Text type="supporting" color="secondary">
                          {ROLE_LABELS[c.role] || c.role} · Last seen {formatUnixDateTimeIST(c.last_seen_at)}
                        </Text>
                      }
                      endContent={
                        <Button
                          label="Revoke"
                          size="sm"
                          variant="ghost"
                          clickAction={async () => {
                            if (!electron) return;
                            await electron.bridge(`/local/lan/clients/${c.id}/revoke`, { method: 'POST' });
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
                  placeholder="Kitchen / Main Counter"
                  value={name}
                  onChange={setName}
                  width="100%"
                />
                <TextInput
                  label="TCP IP Address"
                  isRequired
                  value={addr}
                  onChange={setAddr}
                  width="100%"
                />
                <NumberInput
                  label="Port"
                  value={port}
                  onChange={(v) => setPort(v ?? 9100)}
                  min={1}
                  max={65535}
                />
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
                          {p.address}:{p.port}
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
                              await electron.bridge('/local/print-jobs', {
                                method: 'POST',
                                body: {
                                  job_type: 'BILL',
                                  printer_id: p.id,
                                  payload_text: `RASAVA TEST PRINT\nPrinter: ${p.name}`,
                                },
                              });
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
                              await electron.bridge(`/local/printers/${p.id}`, { method: 'DELETE' });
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
