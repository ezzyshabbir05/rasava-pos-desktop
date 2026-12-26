import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Center } from '@astryxdesign/core/Center';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, Layout, LayoutContent, VStack } from '@astryxdesign/core/Layout';
import { Heading } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { ShieldAlert } from 'lucide-react';
import { LoginBackground } from './LoginBackground.tsx';
import { WindowTitleBar } from './WindowTitleBar.tsx';

export function TerminalLockScreen({
  outletName,
  licenseState,
  revokedReason,
  syncBusy,
  onCheckOnline,
  onOpenUnlink,
}: {
  outletName: string;
  licenseState: string;
  revokedReason?: string | null;
  syncBusy: boolean;
  onCheckOnline: () => void;
  onOpenUnlink: () => void;
}) {
  return (
    <LoginBackground>
      <Layout
        height="fill"
        style={{ background: 'transparent' }}
        header={<WindowTitleBar surfaceMode="transparent" />}
        content={
          <LayoutContent padding={0} isScrollable={false}>
            <Center axis="both" padding={6} height="100%">
              <Card padding={6} width="100%" maxWidth={480} elevation="low">
                <VStack gap={4} hAlign="center">
                  <Icon icon={ShieldAlert} size="lg" color="error" />
                  <Heading level={3}>{outletName}</Heading>
                  <Token label={licenseState} color="red" />
                  <Banner
                    status="error"
                    title="Terminal Locked"
                    description={revokedReason || 'Please check license online or contact support.'}
                  />
                  <HStack gap={2}>
                    <Button label="Check License Online" variant="primary" isLoading={syncBusy} clickAction={onCheckOnline} />
                    <Button label="Unlink This PC" variant="secondary" onClick={onOpenUnlink} />
                  </HStack>
                </VStack>
              </Card>
            </Center>
          </LayoutContent>
        }
      />
    </LoginBackground>
  );
}
