import { useEffect, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Code } from '@astryxdesign/core/Code';
import { Divider } from '@astryxdesign/core/Divider';
import { Icon } from '@astryxdesign/core/Icon';
import { Item } from '@astryxdesign/core/Item';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { Heading, Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import { CheckCircle2, Circle } from 'lucide-react';
import { SetupShell } from './SetupShell.tsx';

const DASHBOARD_URL = 'https://app.rasava.in';

export function SetupRequiredScreen({
  outletName,
  deviceCode,
  staffCount,
  menuCount,
  syncBusy,
  onSyncNow,
  onAutoCheck,
  onOpenUnlink,
}: {
  outletName: string;
  deviceCode: string;
  staffCount: number;
  menuCount: number;
  syncBusy: boolean;
  onSyncNow: () => void;
  onAutoCheck?: () => void;
  onOpenUnlink: () => void;
}) {
  const toast = useToast();
  const [copiedDash, setCopiedDash] = useState(false);

  const hasStaff = staffCount > 0;
  const hasMenu = menuCount > 0;
  const requiredDone = hasStaff ? 2 : 1;

  useEffect(() => {
    if (!onAutoCheck) return;
    const handleFocus = () => onAutoCheck();
    window.addEventListener('focus', handleFocus);
    const id = window.setInterval(() => onAutoCheck(), 8000);
    return () => {
      window.removeEventListener('focus', handleFocus);
      window.clearInterval(id);
    };
  }, [onAutoCheck]);

  async function handleCopyDashboard() {
    try {
      await navigator.clipboard.writeText(DASHBOARD_URL);
      setCopiedDash(true);
      window.setTimeout(() => setCopiedDash(false), 2000);
      toast({ type: 'info', body: 'Dashboard link copied.' });
    } catch {
      toast({ type: 'error', body: 'Could not copy link automatically.' });
    }
  }

  return (
    <SetupShell
      steps={[
        { label: 'Terminal role' },
        { label: 'Link outlet' },
        { label: 'Outlet setup', status: hasStaff ? 'success' : 'warning' },
      ]}
      activeStep={2}
      footnote="Checking automatically every few seconds once you add a staff account."
      footerStart={
        <Button
          label="Unlink This PC"
          variant="ghost"
          onClick={onOpenUnlink}
        />
      }
      footerEnd={
        <>
          <Button
            label={copiedDash ? 'Copied' : 'Copy Dashboard Link'}
            variant="secondary"
            onClick={() => void handleCopyDashboard()}
          />
          <Button
            label="Check Again"
            variant="primary"
            isLoading={syncBusy}
            clickAction={onSyncNow}
          />
        </>
      }
    >
      <VStack gap={1} width="100%">
        <HStack justify="between" vAlign="center" gap={2} width="100%" wrap="wrap">
          <Heading level={2} weight="bold">
            Almost ready to bill
          </Heading>
          <Code>{deviceCode}</Code>
        </HStack>
        <Text color="secondary">
          {outletName} is linked. Add at least one staff account on{' '}
          <Link href={DASHBOARD_URL} isExternalLink>
            app.rasava.in
          </Link>{' '}
          so your team can sign in.
        </Text>
      </VStack>

      <ProgressBar
        label="Required setup progress"
        value={requiredDone}
        max={2}
        hasValueLabel
        formatValueLabel={(val, max) => `${val} of ${max} required steps`}
        variant={hasStaff ? 'success' : 'accent'}
      />

      <List hasDividers density="balanced" edge="flush">
        <ListItem
          align="first-line"
          label="Master Station linked"
          description={`Connected to ${outletName} as ${deviceCode}`}
          startContent={<Icon icon={CheckCircle2} size="sm" color="accent" />}
          endContent={<Text type="supporting" color="secondary">Done</Text>}
        />
        <ListItem
          align="first-line"
          label="Staff account"
          description={
            <Text type="supporting" color="secondary">
              {hasStaff
                ? `${staffCount} staff account(s) synced`
                : 'Open Dashboard → Staff Accounts and add a Manager or Cashier login.'}
            </Text>
          }
          startContent={
            <Icon
              icon={hasStaff ? CheckCircle2 : Circle}
              size="sm"
              color={hasStaff ? 'accent' : 'secondary'}
            />
          }
          endContent={
            <Text type="supporting" color={hasStaff ? 'secondary' : 'primary'} weight={hasStaff ? 'normal' : 'semibold'}>
              {hasStaff ? 'Done' : 'Required'}
            </Text>
          }
        />
        <ListItem
          align="first-line"
          label="Menu catalog"
          description={
            <Text type="supporting" color="secondary">
              {hasMenu
                ? `${menuCount} active item(s) synced`
                : 'Add dishes in Dashboard → Menu Catalog now or anytime later.'}
            </Text>
          }
          startContent={
            <Icon
              icon={hasMenu ? CheckCircle2 : Circle}
              size="sm"
              color={hasMenu ? 'accent' : 'secondary'}
            />
          }
          endContent={<Text type="supporting" color="secondary">{hasMenu ? 'Synced' : 'Optional'}</Text>}
        />
      </List>
    </SetupShell>
  );
}

export function SetupLinkedScreen({
  outletName,
  deviceCode,
  staffCount,
  menuCount,
  onContinue,
}: {
  outletName: string;
  deviceCode: string;
  staffCount: number;
  menuCount: number;
  onContinue: () => void;
}) {
  return (
    <SetupShell
      steps={[
        { label: 'Terminal role' },
        { label: 'Link outlet' },
        { label: 'Ready', status: 'success' },
      ]}
      activeStep={2}
      footerEnd={
        <Button
          label="Continue to Staff Sign In"
          variant="primary"
          onClick={onContinue}
        />
      }
    >
      <Item
        align="center"
        density="compact"
        startContent={<Icon icon={CheckCircle2} size="lg" color="accent" />}
        label={
          <Heading level={2} weight="bold">
            Master Station linked
          </Heading>
        }
        description={`This computer is connected to ${outletName} and ready for service.`}
      />

      <Divider />

      <MetadataList columns="single" label={{ position: 'start', width: 180 }}>
        <MetadataListItem label="Outlet">
          <Text weight="semibold">{outletName}</Text>
        </MetadataListItem>
        <MetadataListItem label="Station code">
          <Code>{deviceCode}</Code>
        </MetadataListItem>
        <MetadataListItem label="Staff accounts synced">
          <Text hasTabularNumbers>{staffCount}</Text>
        </MetadataListItem>
        <MetadataListItem label="Menu items synced">
          <Text hasTabularNumbers>{menuCount}</Text>
        </MetadataListItem>
        <MetadataListItem label="Offline billing">Local database ready</MetadataListItem>
      </MetadataList>
    </SetupShell>
  );
}
