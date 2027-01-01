import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { Selector } from '@astryxdesign/core/Selector';
import { Switch } from '@astryxdesign/core/Switch';
import { Heading, Text } from '@astryxdesign/core/Text';
import { Download } from './icons.tsx';
import type { LocalConfig, LocalStatus } from '../lib/bridge-types.ts';
import { formatUnixDateTimeIST, formatUnixIST } from '../lib/format.ts';
import type { DesktopSettings, SecondaryTerminalConfig } from '../vite-env.d.ts';
import { LanPrintersSettings } from './LanPrintersSettings.tsx';

export function SettingsPage({
  status,
  config,
  settings,
  isSecondary = false,
  secondaryMaster = null,
  selectedTerminalProfileId = null,
  onSelectTerminalProfile,
  syncBusy,
  backupBusy,
  onRefreshData,
  onBackupNow,
  onExportDiagnostics,
  onDisconnectMaster,
  onSaveSettings,
  onChanged,
}: {
  status: LocalStatus;
  config: LocalConfig | null;
  settings: DesktopSettings;
  isSecondary?: boolean;
  secondaryMaster?: SecondaryTerminalConfig | null;
  selectedTerminalProfileId?: string | null;
  onSelectTerminalProfile?: (profileId: string | null) => void;
  syncBusy: boolean;
  backupBusy: boolean;
  onRefreshData: () => void;
  onBackupNow: () => void;
  onExportDiagnostics: () => void;
  onDisconnectMaster?: () => void;
  onSaveSettings: (next: DesktopSettings) => void;
  onChanged: () => void;
}) {
  const outlet = status.outlet!;
  const device = status.device!;
  const lic = status.license!;

  return (
    <VStack gap={5}>
      <Grid columns={{ minWidth: 280, max: 2, repeat: 'fit' }} gap={4}>
        <Card padding={5}>
          <VStack gap={3}>
            <Heading level={4}>Terminal</Heading>
            <MetadataList columns="single">
              <MetadataListItem label="Outlet">
                {outlet.trade_name} ({outlet.outlet_code})
              </MetadataListItem>
              <MetadataListItem label="Terminal">
                {device.device_name} · <Text type="code">{device.device_code}</Text>
              </MetadataListItem>
              <MetadataListItem label="Plan">
                {lic.plan_name || '—'} · Valid until {formatUnixIST(lic.valid_until_utc)}
              </MetadataListItem>
              <MetadataListItem label="Last updated">
                {formatUnixDateTimeIST(lic.last_cloud_sync_utc)}
              </MetadataListItem>
              {status.last_sync_error && (
                <MetadataListItem label="Status">
                  <Text color="secondary">{status.last_sync_error}</Text>
                </MetadataListItem>
              )}
            </MetadataList>
            {isSecondary ? (
              <Text type="supporting" color="secondary">
                Cloud sync is managed automatically by the Host Terminal.
              </Text>
            ) : (
              <HStack gap={2}>
                <Button
                  label="Refresh Data"
                  size="sm"
                  variant="secondary"
                  isLoading={syncBusy}
                  clickAction={onRefreshData}
                />
              </HStack>
            )}
          </VStack>
        </Card>

        <Card padding={5}>
          <VStack gap={3}>
            <Heading level={4}>Billing</Heading>
            {config?.outlet_settings ? (
              <MetadataList columns="single">
                <MetadataListItem label="Outlet profile">{config.outlet_type || 'DINE_IN'}</MetadataListItem>
                <MetadataListItem label="GST mode">{config.outlet_settings.gst_registration_type}</MetadataListItem>
                <MetadataListItem label="Tax pricing">{config.outlet_settings.tax_pricing_mode}</MetadataListItem>
                <MetadataListItem label="Invoice format">
                  <Text type="code">{config.outlet_settings.invoice_number_template}</Text>
                </MetadataListItem>
                <MetadataListItem label="KOT prefix">
                  <Text type="code">{config.outlet_settings.kot_prefix}</Text>
                </MetadataListItem>
                <MetadataListItem label="Auto-print">
                  KOT {config.outlet_settings.auto_print_kot ? 'On' : 'Off'} · Bill {config.outlet_settings.auto_print_bill ? 'On' : 'Off'}
                </MetadataListItem>
                <MetadataListItem label="KDS SLA">
                  {config.outlet_settings.kds_warning_minutes}m warn · {config.outlet_settings.kds_overdue_minutes}m overdue
                </MetadataListItem>
                <MetadataListItem label="Staff & roles">
                  {config.staff_count} staff · {config.roles_count} roles
                </MetadataListItem>
                <MetadataListItem label="Taxes & stations">
                  {config.tax_slabs?.length ?? 0} slabs · {config.kitchen_stations.length} stations
                </MetadataListItem>
                {(config.virtual_brands?.length ?? 0) > 0 && (
                  <MetadataListItem label="Virtual brands">
                    {config.virtual_brands!.filter((b) => b.is_active).length} active
                  </MetadataListItem>
                )}
                {(config.happy_hour_rules?.length ?? 0) > 0 && (
                  <MetadataListItem label="Happy hours">
                    {config.happy_hour_rules!.filter((r) => r.is_active).length} rules
                  </MetadataListItem>
                )}
              </MetadataList>
            ) : (
              <Text color="secondary">Billing settings will load automatically once connected.</Text>
            )}
          </VStack>
        </Card>

        {!isSecondary && (
          <Card padding={5}>
            <VStack gap={3}>
              <Heading level={4}>Backup & Support</Heading>
              <MetadataList columns="single">
                <MetadataListItem label="Last backup">
                  {status.db.last_backup ? formatUnixDateTimeIST(status.db.last_backup.created_at) : 'Scheduled'}
                </MetadataListItem>
              </MetadataList>
              <HStack gap={2} wrap="wrap">
                <Button
                  label="Back Up Now"
                  size="sm"
                  variant="secondary"
                  isLoading={backupBusy}
                  clickAction={onBackupNow}
                />
                <Button
                  label="Export Diagnostics"
                  size="sm"
                  variant="secondary"
                  icon={<Icon icon={Download} size="sm" />}
                  clickAction={onExportDiagnostics}
                />
              </HStack>
            </VStack>
          </Card>
        )}

        <Card padding={5}>
          <VStack gap={3}>
            <Heading level={4}>Display &amp; Terminal Profile</Heading>
            {(config?.terminal_profiles?.length ?? 0) > 0 && onSelectTerminalProfile && (
              <Selector
                label="Station profile"
                description="Overrides landing screen and density for this device only."
                value={selectedTerminalProfileId ?? '__OUTLET_DEFAULT__'}
                options={[
                  { value: '__OUTLET_DEFAULT__', label: 'Use outlet default' },
                  ...(config?.terminal_profiles ?? [])
                    .filter((p) => p.is_active)
                    .map((p) => ({
                      value: p.id,
                      label: `${p.name} (${p.default_pos_mode ?? 'Default'})`,
                    })),
                ]}
                onChange={(val) =>
                  onSelectTerminalProfile(!val || val === '__OUTLET_DEFAULT__' ? null : val)
                }
                width="100%"
              />
            )}
            <Switch
              label="Launch on startup"
              description="Open automatically when Windows starts."
              value={settings.launchOnStartup}
              onChange={(checked) => onSaveSettings({ ...settings, launchOnStartup: checked })}
            />
            <Switch
              label="Fullscreen mode"
              description="Press F11 to toggle anytime."
              value={settings.startInFullScreen}
              onChange={(checked) => onSaveSettings({ ...settings, startInFullScreen: checked })}
            />
          </VStack>
        </Card>
      </Grid>

      <LanPrintersSettings
        isSecondary={isSecondary}
        secondaryMaster={secondaryMaster}
        onDisconnectMaster={onDisconnectMaster}
        onPrintQueueChanged={onChanged}
        kitchenStations={config?.kitchen_stations ?? []}
      />
    </VStack>
  );
}
