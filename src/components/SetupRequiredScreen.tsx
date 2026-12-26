import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Center } from '@astryxdesign/core/Center';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, Layout, LayoutContent, VStack } from '@astryxdesign/core/Layout';
import { Heading, Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { CheckCircle2, Circle, RefreshCw, ShieldAlert } from 'lucide-react';
import { LoginBackground } from './LoginBackground.tsx';
import { WindowTitleBar } from './WindowTitleBar.tsx';

export function SetupRequiredScreen({
  outletName,
  deviceCode,
  staffCount,
  menuCount,
  syncBusy,
  onSyncNow,
  onOpenUnlink,
}: {
  outletName: string;
  deviceCode: string;
  staffCount: number;
  menuCount: number;
  syncBusy: boolean;
  onSyncNow: () => void;
  onOpenUnlink: () => void;
}) {
  const hasStaff = staffCount > 0;
  const hasMenu = menuCount > 0;

  return (
    <LoginBackground>
      <Layout
        height="fill"
        style={{ background: 'transparent' }}
        header={<WindowTitleBar surfaceMode="transparent" />}
        content={
          <LayoutContent padding={0} isScrollable={false}>
            <Center axis="both" padding={6} height="100%">
              <Card padding={6} width="100%" maxWidth={520} elevation="low">
                <VStack gap={4} width="100%">
                  <HStack gap={2} vAlign="center" justify="between" width="100%">
                    <HStack gap={2} vAlign="center">
                      <Icon icon={ShieldAlert} size="lg" color="accent" />
                      <VStack gap={0}>
                        <Heading level={4}>Finish Outlet Setup</Heading>
                        <Text type="supporting" color="secondary" size="sm">
                          {outletName} · {deviceCode}
                        </Text>
                      </VStack>
                    </HStack>
                    <Token label="Setup Required" color="yellow" size="sm" />
                  </HStack>

                  <Banner
                    status="warning"
                    title="POS locked until setup is complete"
                    description="To protect billing and audit trails, complete the missing items on app.rasava.in and press Sync Now."
                  />

                  <Card variant="muted" padding={4} width="100%">
                    <VStack gap={3}>
                      <HStack gap={2} vAlign="center">
                        <Icon
                          icon={hasStaff ? CheckCircle2 : Circle}
                          size="sm"
                          color={hasStaff ? 'accent' : 'secondary'}
                        />
                        <VStack gap={0}>
                          <Text size="sm" weight="semibold">
                            Active Staff User (Quick PIN / Password)
                          </Text>
                          <Text type="supporting" size="xsm" color="secondary">
                            {hasStaff
                              ? `${staffCount} staff account(s) synced`
                              : 'Add at least 1 Manager or Cashier in Dashboard → Staff & PINs.'}
                          </Text>
                        </VStack>
                      </HStack>

                      <HStack gap={2} vAlign="center">
                        <Icon
                          icon={hasMenu ? CheckCircle2 : Circle}
                          size="sm"
                          color={hasMenu ? 'accent' : 'secondary'}
                        />
                        <VStack gap={0}>
                          <HStack gap={1.5} vAlign="center">
                            <Text size="sm" weight="semibold">
                              Menu Catalog Items
                            </Text>
                            <Token label="Optional" color="gray" size="sm" />
                          </HStack>
                          <Text type="supporting" size="xsm" color="secondary">
                            {hasMenu
                              ? `${menuCount} active dish(es) synced`
                              : 'Can be added in Dashboard → Menu Catalog before or after pairing.'}
                          </Text>
                        </VStack>
                      </HStack>
                    </VStack>
                  </Card>

                  <HStack justify="between" gap={2} width="100%">
                    <Button label="Unlink This PC" variant="secondary" onClick={onOpenUnlink} />
                    <Button
                      label="Sync Now"
                      variant="primary"
                      icon={<Icon icon={RefreshCw} size="sm" />}
                      isLoading={syncBusy}
                      clickAction={onSyncNow}
                    />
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
