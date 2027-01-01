import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Center } from '@astryxdesign/core/Center';
import { Code } from '@astryxdesign/core/Code';
import { Divider } from '@astryxdesign/core/Divider';
import { HStack, Layout, LayoutContent, VStack } from '@astryxdesign/core/Layout';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { Section } from '@astryxdesign/core/Section';
import { Heading, Text } from '@astryxdesign/core/Text';
import { formatUnixDateTimeIST } from '../lib/format.ts';
import { LoginBackground } from './LoginBackground.tsx';
import { WindowTitleBar } from './WindowTitleBar.tsx';

const LOCK_COPY: Record<string, { title: string; description: string }> = {
  EXPIRED_LOCK: {
    title: 'License expired',
    description: 'Renew Outlet Licensing in Rasava Meridian, then press Check Online to unlock billing.',
  },
  SUSPENDED: {
    title: 'Outlet suspended',
    description: 'This outlet is currently suspended. Contact Rasava support or check your account online.',
  },
  CANCELLED: {
    title: 'Subscription cancelled',
    description: 'This outlet subscription has been cancelled. Reactivate it in Rasava Meridian, then press Check Online.',
  },
  PENDING_ACTIVATION: {
    title: 'Activation pending',
    description: 'Finish activating Outlet Licensing in Rasava Meridian, then press Check Online to begin service.',
  },
  REVOKED: {
    title: 'Station access revoked',
    description: 'This computer was disconnected or replaced from Rasava Meridian. Unlink it to set up again.',
  },
  CLOCK_TAMPER_LOCK: {
    title: 'System clock mismatch',
    description: 'Your computer date and time look incorrect. Fix Windows Date & Time settings (enable Set time automatically) and press Check Online.',
  },
  TAMPERED_LOCK: {
    title: 'Local license check failed',
    description: 'Connect to the internet and press Check Online to refresh this station’s signed license.',
  },
};

export function TerminalLockScreen({
  outletName,
  deviceCode,
  licenseState,
  revokedReason,
  lastCloudSyncUtc,
  checkError,
  syncBusy,
  onCheckOnline,
  onOpenUnlink,
}: {
  outletName: string;
  deviceCode?: string | null;
  licenseState: string;
  revokedReason?: string | null;
  lastCloudSyncUtc?: number | null;
  checkError?: string | null;
  syncBusy: boolean;
  onCheckOnline: () => void;
  onOpenUnlink: () => void;
}) {
  const copy = LOCK_COPY[licenseState] ?? {
    title: 'Terminal locked',
    description: 'Check your license online or contact Rasava support.',
  };

  const isRevoked = licenseState === 'REVOKED';
  const showClock = licenseState === 'CLOCK_TAMPER_LOCK';
  const description =
    revokedReason && revokedReason.trim()
      ? `${revokedReason.trim()} — ${copy.description}`
      : copy.description;

  return (
    <LoginBackground>
      <Layout
        height="fill"
        style={{ background: 'transparent' }}
        header={<WindowTitleBar surfaceMode="transparent" />}
        content={
          <LayoutContent padding={0} isScrollable>
            <Center axis="both" padding={6} minHeight="100%">
              <Card padding={0} width="100%" maxWidth={480} elevation="low">
                <Section variant="transparent" padding={6}>
                  <VStack gap={4} width="100%">
                    <VStack gap={1}>
                      <Heading level={2} weight="bold">
                        {copy.title}
                      </Heading>
                      <Text color="secondary">{outletName}</Text>
                    </VStack>

                    <Banner
                      status="error"
                      container="card"
                      title={revokedReason ? 'Station status' : 'Action required'}
                      description={description}
                    />

                    {checkError && (
                      <Banner
                        status="warning"
                        container="card"
                        title="Could not verify online"
                        description={checkError}
                      />
                    )}

                    {(deviceCode || lastCloudSyncUtc || showClock) && (
                      <>
                        <Divider />
                        <MetadataList columns="single" label={{ position: 'start', width: 150 }}>
                          {deviceCode && (
                            <MetadataListItem label="Station code">
                              <Code>{deviceCode}</Code>
                            </MetadataListItem>
                          )}
                          {lastCloudSyncUtc ? (
                            <MetadataListItem label="Last cloud sync">
                              {formatUnixDateTimeIST(lastCloudSyncUtc)}
                            </MetadataListItem>
                          ) : null}
                          {showClock && (
                            <MetadataListItem label="This PC's clock">
                              {new Date().toLocaleString()}
                            </MetadataListItem>
                          )}
                        </MetadataList>
                      </>
                    )}
                  </VStack>
                </Section>

                <Section variant="muted" paddingInline={6} paddingBlock={4} dividers={['top']}>
                  <HStack justify="between" vAlign="center" gap={3} width="100%">
                    {isRevoked ? (
                      <>
                        <Button
                          label="Check Online"
                          variant="ghost"
                          isLoading={syncBusy}
                          onClick={onCheckOnline}
                        />
                        <Button
                          label="Unlink This PC"
                          variant="destructive"
                          onClick={onOpenUnlink}
                        />
                      </>
                    ) : (
                      <>
                        <Button label="Unlink This PC" variant="ghost" onClick={onOpenUnlink} />
                        <Button
                          label="Check Online"
                          variant="primary"
                          isLoading={syncBusy}
                          onClick={onCheckOnline}
                        />
                      </>
                    )}
                  </HStack>
                </Section>
              </Card>
            </Center>
          </LayoutContent>
        }
      />
    </LoginBackground>
  );
}
