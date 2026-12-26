import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { Section } from '@astryxdesign/core/Section';
import { Switch } from '@astryxdesign/core/Switch';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { Database, Download } from 'lucide-react';
import type { LocalConfig, LocalStatus, SyncLogRow } from '../lib/bridge-types.ts';
import { formatUnixDateTimeIST, formatUnixIST } from '../lib/format.ts';
import type { OutboxStats } from '../lib/pos-types.ts';
import type { DesktopSettings } from '../vite-env.d.ts';
import { LanPrintersSettings } from './LanPrintersSettings.tsx';

export function SettingsPage({
  status,
  config,
  outbox,
  logs,
  settings,
  syncBusy,
  backupBusy,
  onForceFullSync,
  onFlushOutbox,
  onBackupNow,
  onExportDiagnostics,
  onSaveSettings,
  onChanged,
}: {
  status: LocalStatus;
  config: LocalConfig | null;
  outbox: OutboxStats;
  logs: SyncLogRow[];
  settings: DesktopSettings;
  syncBusy: boolean;
  backupBusy: boolean;
  onForceFullSync: () => void;
  onFlushOutbox: () => void;
  onBackupNow: () => void;
  onExportDiagnostics: () => void;
  onSaveSettings: (next: DesktopSettings) => void;
  onChanged: () => void;
}) {
  const outlet = status.outlet!;
  const device = status.device!;
  const lic = status.license!;

  const logColumns: TableColumn<SyncLogRow>[] = [
    { key: 'created_at', header: 'Time (IST)', width: pixel(165), renderCell: (l) => <Text size="sm">{formatUnixDateTimeIST(l.created_at)}</Text> },
    { key: 'event_type', header: 'Event', width: pixel(120), renderCell: (l) => <Token label={l.event_type} color="gray" size="sm" /> },
    {
      key: 'status',
      header: 'Status',
      width: pixel(105),
      renderCell: (l) => (
        <Token label={l.status} color={l.status === 'SUCCESS' ? 'green' : l.status === 'OFFLINE' ? 'yellow' : 'red'} size="sm" />
      ),
    },
    { key: 'message', header: 'Details', width: proportional(1, { minWidth: 220 }), renderCell: (l) => <Text size="sm">{l.message}</Text> },
  ];

  return (
    <VStack gap={5}>
      <Grid columns={{ minWidth: 280, max: 2, repeat: 'fit' }} gap={4}>
        <Card padding={5}>
          <VStack gap={3}>
            <Heading level={4}>Terminal & Offline License</Heading>
            <MetadataList columns="single">
              <MetadataListItem label="Outlet">{outlet.trade_name} ({outlet.outlet_code})</MetadataListItem>
              <MetadataListItem label="Terminal">{device.device_name} · <Text type="code">{device.device_code}</Text></MetadataListItem>
              <MetadataListItem label="Plan">{lic.plan_name || '—'} · Valid until {formatUnixIST(lic.valid_until_utc)}</MetadataListItem>
              <MetadataListItem label="Lease">{status.lease_kid || '—'} (v{status.lease_version ?? 1})</MetadataListItem>
              <MetadataListItem label="Last Cloud Sync">{formatUnixDateTimeIST(lic.last_cloud_sync_utc)}</MetadataListItem>
              {status.sync_cursors && (
                <MetadataListItem label="Sync Versions">
                  <Text type="code">
                    settings v{status.sync_cursors.settings_version} · staff v{status.sync_cursors.staff_version} · catalog v{status.sync_cursors.catalog_version} · tables v{status.sync_cursors.tables_version}
                  </Text>
                </MetadataListItem>
              )}
              {status.last_sync_error && (
                <MetadataListItem label="Last Error">
                  <Token label={status.last_sync_error} color="red" size="sm" />
                </MetadataListItem>
              )}
            </MetadataList>
            <HStack gap={2}>
              <Button label="Force Full Sync" size="sm" variant="secondary" isLoading={syncBusy} clickAction={onForceFullSync} />
            </HStack>
          </VStack>
        </Card>

        <Card padding={5}>
          <VStack gap={3}>
            <Heading level={4}>Synced Billing Config (Cloud)</Heading>
            {config?.outlet_settings ? (
              <MetadataList columns="single">
                <MetadataListItem label="GST Mode">{config.outlet_settings.gst_registration_type}</MetadataListItem>
                <MetadataListItem label="Tax Pricing">{config.outlet_settings.tax_pricing_mode}</MetadataListItem>
                <MetadataListItem label="Invoice Template"><Text type="code">{config.outlet_settings.invoice_number_template}</Text></MetadataListItem>
                <MetadataListItem label="KOT Prefix"><Text type="code">{config.outlet_settings.kot_prefix}</Text></MetadataListItem>
                <MetadataListItem label="Synced Staff / Roles">{config.staff_count} staff · {config.roles_count} roles</MetadataListItem>
                <MetadataListItem label="Tax Groups / Stations">{config.tax_groups.length} taxes · {config.kitchen_stations.length} stations</MetadataListItem>
              </MetadataList>
            ) : (
              <Text color="secondary">Press Sync Now to pull outlet billing configuration.</Text>
            )}
          </VStack>
        </Card>

        <Card padding={5}>
          <VStack gap={3}>
            <HStack gap={2} vAlign="center">
              <Icon icon={Database} />
              <Heading level={4}>Local SQLite Database (DPAPI)</Heading>
            </HStack>
            <MetadataList columns="single">
              <MetadataListItem label="Journal Mode"><Token label={status.db.journal_mode.toUpperCase()} color="green" size="sm" /></MetadataListItem>
              <MetadataListItem label="Integrity"><Token label={(status.db.integrity || 'ok').toUpperCase()} color={status.db.integrity === 'ok' ? 'green' : 'red'} size="sm" /></MetadataListItem>
              <MetadataListItem label="Size">{Math.round(status.db.size_bytes / 1024)} KB</MetadataListItem>
              <MetadataListItem label="Last Backup">
                {status.db.last_backup ? formatUnixDateTimeIST(status.db.last_backup.created_at) : 'Scheduled shortly'}
              </MetadataListItem>
              <MetadataListItem label="Sync Outbox (FIFO)">
                <Text type="code">
                  {outbox.pending} pending · {outbox.synced} synced
                  {outbox.quarantined > 0 ? ` · ${outbox.quarantined} quarantined` : ''}
                </Text>
              </MetadataListItem>
            </MetadataList>
            <HStack gap={2} wrap="wrap">
              <Button label="Flush Outbox" size="sm" variant="secondary" clickAction={onFlushOutbox} />
              <Button label="Backup Local DB" size="sm" variant="secondary" isLoading={backupBusy} clickAction={onBackupNow} />
              <Button label="Export Diagnostics" size="sm" variant="secondary" icon={<Icon icon={Download} size="sm" />} clickAction={onExportDiagnostics} />
            </HStack>
          </VStack>
        </Card>

        <Card padding={5}>
          <VStack gap={3}>
            <Heading level={4}>Startup & Display</Heading>
            <Switch
              label="Launch automatically on startup"
              description="Starts Rasava Orbit when Windows logs in."
              value={settings.launchOnStartup}
              onChange={(checked) => onSaveSettings({ ...settings, launchOnStartup: checked })}
            />
            <Switch
              label="Start in fullscreen kiosk mode"
              description="Opens maximized with no window border (F11 toggles)."
              value={settings.startInFullScreen}
              onChange={(checked) => onSaveSettings({ ...settings, startInFullScreen: checked })}
            />
          </VStack>
        </Card>
      </Grid>

      <LanPrintersSettings onPrintQueueChanged={onChanged} />

      <Section variant="section" padding={4}>
        <VStack gap={3}>
          <Heading level={4}>Local Sync Activity</Heading>
          <Table<SyncLogRow> data={logs} columns={logColumns} idKey="id" hasHover />
        </VStack>
      </Section>
    </VStack>
  );
}
