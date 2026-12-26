import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Divider } from '@astryxdesign/core/Divider';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Selector } from '@astryxdesign/core/Selector';
import { Switch } from '@astryxdesign/core/Switch';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Token } from '@astryxdesign/core/Token';
import { useToast } from '@astryxdesign/core/Toast';
import { Printer, QrCode, Trash2, Wifi } from 'lucide-react';
import { formatUnixDateTimeIST } from '../lib/format.ts';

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
  lan_ip: string;
  lan_port: number;
  pairing: { pin_code: string; expires_at: number } | null;
  qr_payload: string | null;
  clients: Array<{ id: string; device_name: string; role: string; status: string; last_seen_at: number }>;
}

export function LanPrintersSettings({ onPrintQueueChanged }: { onPrintQueueChanged: () => void }) {
  const toast = useToast();
  const electron = window.rasavaElectron;

  const [lan, setLan] = useState<LanStatusDto | null>(null);
  const [printers, setPrinters] = useState<PrinterDto[]>([]);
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
  }, [load]);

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
    <Grid columns={{ minWidth: 300, max: 2, repeat: 'fit' }} gap={4}>
      <Card padding={5}>
        <VStack gap={3}>
          <HStack gap={2} vAlign="center">
            <Icon icon={Wifi} />
            <Heading level={4}>LAN Hub (Port {lan?.lan_port ?? 7000})</Heading>
          </HStack>
          <Text size="sm" color="secondary">
            Pair Secondary PCs, Captain phones, and KDS displays over local Wi-Fi — works with zero internet.
          </Text>
          <MetadataList columns="single">
            <MetadataListItem label="LAN Endpoint">
              <Text type="code">http://{lan?.lan_ip || '127.0.0.1'}:{lan?.lan_port ?? 7000}</Text>
            </MetadataListItem>
            <MetadataListItem label="Active PIN">
              {lan?.pairing ? (
                <Token label={`${lan.pairing.pin_code} (exp ${formatUnixDateTimeIST(lan.pairing.expires_at)})`} color="green" size="sm" />
              ) : (
                <Text color="secondary" size="sm">Generate a 6-digit PIN to pair a device.</Text>
              )}
            </MetadataListItem>
            {lan?.qr_payload && (
              <MetadataListItem label="QR Payload">
                <Text type="code" size="sm">{lan.qr_payload}</Text>
              </MetadataListItem>
            )}
          </MetadataList>
          <Button
            label="Generate 6-Digit Pairing PIN"
            size="sm"
            variant="secondary"
            icon={<Icon icon={QrCode} size="sm" />}
            clickAction={async () => {
              if (!electron) return;
              await electron.bridge('/local/lan/pin', { method: 'POST' });
              await load();
            }}
          />
          {lan && lan.clients.length > 0 && (
            <>
              <Divider />
              <Text weight="semibold" size="sm">Paired LAN Clients ({lan.clients.length})</Text>
              {lan.clients.map((c) => (
                <HStack key={c.id} justify="between" vAlign="center">
                  <VStack gap={0.5}>
                    <Text size="sm" weight="medium">{c.device_name}</Text>
                    <Text type="supporting" color="secondary">{c.role} · {c.status}</Text>
                  </VStack>
                  {c.status === 'ACTIVE' && (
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
                  )}
                </HStack>
              ))}
            </>
          )}
        </VStack>
      </Card>

      <Card padding={5}>
        <VStack gap={3}>
          <HStack gap={2} vAlign="center">
            <Icon icon={Printer} />
            <Heading level={4}>ESC/POS Printers & Fallback</Heading>
          </HStack>
          <form onSubmit={handleAddPrinter}>
            <VStack gap={2}>
              <Grid columns={{ minWidth: 140, max: 2, repeat: 'fit' }} gap={2}>
                <TextInput label="Printer Name" isRequired placeholder="Kitchen / Main Counter" value={name} onChange={setName} />
                <TextInput label="TCP IP Address" isRequired value={addr} onChange={setAddr} />
                <NumberInput label="Port" value={port} onChange={(v) => setPort(v ?? 9100)} min={1} max={65535} />
                <Selector
                  label="Fallback Printer"
                  options={[
                    { value: '', label: 'None' },
                    ...printers.map((p) => ({ value: p.id, label: p.name })),
                  ]}
                  value={fallbackId}
                  onChange={(v) => setFallbackId(v || '')}
                />
              </Grid>
              <Switch label="Pulse cash drawer on print" value={drawer} onChange={setDrawer} />
              <Button type="submit" label="Add Printer" size="sm" variant="secondary" />
            </VStack>
          </form>

          {printers.length > 0 && (
            <>
              <Divider />
              {printers.map((p) => (
                <HStack key={p.id} justify="between" vAlign="center">
                  <VStack gap={0.5}>
                    <HStack gap={1.5} vAlign="center">
                      <Text size="sm" weight="semibold">{p.name}</Text>
                      <Badge label={`${p.address}:${p.port}`} variant="neutral" />
                    </HStack>
                    {p.fallback_printer_id && (
                      <Text type="supporting" color="secondary">
                        Fallback: {printers.find((x) => x.id === p.fallback_printer_id)?.name || 'configured'}
                      </Text>
                    )}
                  </VStack>
                  <HStack gap={1}>
                    <Button
                      label="Test"
                      size="sm"
                      variant="ghost"
                      clickAction={async () => {
                        if (!electron) return;
                        await electron.bridge('/local/print-jobs', {
                          method: 'POST',
                          body: { job_type: 'BILL', printer_id: p.id, payload_text: `RASAVA TEST PRINT\nPrinter: ${p.name}` },
                        });
                        onPrintQueueChanged();
                        toast({ type: 'info', body: 'Test print queued.' });
                      }}
                    />
                    <Button
                      label=""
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
                </HStack>
              ))}
            </>
          )}
        </VStack>
      </Card>
    </Grid>
  );
}
