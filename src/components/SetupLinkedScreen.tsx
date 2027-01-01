import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Code } from '@astryxdesign/core/Code';
import { Divider } from '@astryxdesign/core/Divider';
import { Icon } from '@astryxdesign/core/Icon';
import { Item } from '@astryxdesign/core/Item';
import { HStack } from '@astryxdesign/core/Layout';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { Heading, Text } from '@astryxdesign/core/Text';
import { AlertTriangle, CheckCircle2 } from './icons.tsx';
import { SetupShell } from './SetupShell.tsx';

export function SetupLinkedScreen({
  outletName,
  deviceCode,
  staffCount,
  menuCount,
  initialSyncError,
  syncBusy = false,
  onRetrySync,
  onContinue,
}: {
  outletName: string;
  deviceCode: string;
  staffCount: number;
  menuCount: number;
  initialSyncError?: string | null;
  syncBusy?: boolean;
  onRetrySync?: () => void;
  onContinue: () => void;
}) {
  const missingStaff = staffCount === 0;
  const missingMenu = menuCount === 0;
  const hasSyncWarning = Boolean(initialSyncError) || missingStaff || missingMenu;

  const warningTitle = initialSyncError
    ? 'Initial sync incomplete'
    : missingStaff
      ? 'No staff accounts synced yet'
      : 'No menu items synced yet';

  const warningDescription = initialSyncError
    ? `${initialSyncError.trim().replace(/[.!?]*$/, '.')} You can retry syncing now before signing in.`
    : missingStaff
      ? 'Add at least one active staff account in Rasava Meridian (Staff & Roles), then click Retry Sync so you can sign in.'
      : 'Your terminal is linked, but the menu catalog is still empty. Add dishes in Rasava Meridian or click Retry Sync.';

  return (
    <SetupShell
      steps={[
        { label: 'Terminal role' },
        { label: 'Link outlet' },
        { label: hasSyncWarning ? 'Action needed' : 'Ready', status: hasSyncWarning ? 'warning' : 'success' },
      ]}
      activeStep={2}
      footerStart={
        onRetrySync ? (
          <Button
            label="Retry Sync"
            variant={hasSyncWarning ? 'primary' : 'secondary'}
            isLoading={syncBusy}
            onClick={onRetrySync}
          />
        ) : undefined
      }
      footerEnd={
        <HStack gap={2}>
          <Button
            label={missingStaff ? 'Go to Sign In Anyway' : 'Continue to Staff Sign In'}
            variant={hasSyncWarning && onRetrySync ? 'secondary' : 'primary'}
            onClick={onContinue}
          />
        </HStack>
      }
    >
      <Item
        align="center"
        density="compact"
        startContent={
          <Icon
            icon={hasSyncWarning ? AlertTriangle : CheckCircle2}
            size="lg"
            color={hasSyncWarning ? 'warning' : 'accent'}
          />
        }
        label={
          <Heading level={2} weight="bold">
            {hasSyncWarning ? 'Host Terminal linked — finish syncing' : 'Host Terminal linked'}
          </Heading>
        }
        description={
          hasSyncWarning
            ? `Connected to ${outletName}. Complete one quick check before starting service.`
            : `This terminal is connected to ${outletName} and ready for service.`
        }
      />

      {hasSyncWarning && (
        <Banner
          status="warning"
          container="card"
          title={warningTitle}
          description={warningDescription}
        />
      )}

      <Divider />

      <MetadataList columns="single" label={{ position: 'start', width: 180 }}>
        <MetadataListItem label="Outlet">
          <Text weight="semibold">{outletName}</Text>
        </MetadataListItem>
        <MetadataListItem label="Station code">
          <Code>{deviceCode}</Code>
        </MetadataListItem>
        <MetadataListItem label="Staff accounts synced">
          <Text hasTabularNumbers weight={missingStaff ? 'semibold' : 'normal'}>
            {staffCount}
          </Text>
        </MetadataListItem>
        <MetadataListItem label="Dishes synced">
          <Text hasTabularNumbers weight={missingMenu ? 'semibold' : 'normal'}>
            {menuCount}
          </Text>
        </MetadataListItem>
        <MetadataListItem label="Status">
          {initialSyncError
            ? 'Sync retry needed'
            : missingStaff
              ? 'Waiting for staff accounts'
              : missingMenu
                ? 'Waiting for menu catalog'
                : 'Ready for billing'}
        </MetadataListItem>
      </MetadataList>
    </SetupShell>
  );
}
