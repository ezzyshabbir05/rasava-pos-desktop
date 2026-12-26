import type { FormEvent } from 'react';
import { AspectRatio } from '@astryxdesign/core/AspectRatio';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Center } from '@astryxdesign/core/Center';
import { FormLayout } from '@astryxdesign/core/FormLayout';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, Layout, LayoutContent, StackItem, VStack } from '@astryxdesign/core/Layout';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Token } from '@astryxdesign/core/Token';
import { KeyRound } from 'lucide-react';
import { RasavaLogo } from '../icons.tsx';
import type { PairPreview } from '../lib/bridge-types.ts';
import { LoginBackground } from './LoginBackground.tsx';
import { WindowTitleBar } from './WindowTitleBar.tsx';

const COVER_IMAGE_URL = './Rasava_Login_Image.png';

export function PairingGate({
  syncCode,
  preview,
  pairError,
  pairBusy,
  onChangeSyncCode,
  onPreviewSubmit,
  onBack,
  onConfirmPair,
}: {
  syncCode: string;
  preview: PairPreview | null;
  pairError: string | null;
  pairBusy: boolean;
  onChangeSyncCode: (next: string) => void;
  onPreviewSubmit: (e: FormEvent) => void;
  onBack: () => void;
  onConfirmPair: () => void;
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
              <Card padding={6} width="100%" maxWidth={960} elevation="low">
                <Grid columns={{ minWidth: 280, max: 2, repeat: 'fit' }} gap={8} align="stretch">
                  <VStack gap={6} height="100%" justify="between">
                    <HStack gap={2} vAlign="center" justify="between" width="100%">
                      <HStack gap={2} vAlign="center">
                        <Icon icon={RasavaLogo} color="accent" />
                        <Heading level={5} weight="bold">Rasava Orbit</Heading>
                      </HStack>
                      <Badge label="Master Station" variant="info" />
                    </HStack>

                    <StackItem size="fill">
                      <Center axis="both" height="100%" width="100%">
                        {!preview ? (
                          <form onSubmit={onPreviewSubmit} style={{ width: '100%' }}>
                            <VStack gap={5} width="100%">
                              <VStack gap={1} width="100%">
                                <Heading level={2} weight="bold">Connect Outlet</Heading>
                                <Text color="secondary" size="sm">
                                  Enter the 12-character Master Station Sync Code from your dashboard.
                                </Text>
                              </VStack>
                              {pairError && <Banner status="error" title="Pairing Error" description={pairError} />}
                              <FormLayout>
                                <TextInput
                                  label="Master Station Sync Code"
                                  placeholder="ABCD-EFGH-JKLM"
                                  value={syncCode}
                                  onChange={(v) => onChangeSyncCode(v.toUpperCase())}
                                  startIcon={KeyRound}
                                  size="lg"
                                  width="100%"
                                  isRequired
                                />
                              </FormLayout>
                              <Button
                                type="submit"
                                label="Verify Sync Code"
                                variant="primary"
                                size="lg"
                                width="100%"
                                isLoading={pairBusy}
                                icon={<Icon icon={KeyRound} size="sm" />}
                              />
                            </VStack>
                          </form>
                        ) : (
                          <VStack gap={4} width="100%">
                            <VStack gap={1} width="100%">
                              <Heading level={2} weight="bold">Confirm Master Station</Heading>
                              <Text color="secondary" size="sm">Verify the assigned outlet and terminal.</Text>
                            </VStack>
                            <Card variant="muted" padding={4} width="100%">
                              <MetadataList columns="single">
                                <MetadataListItem label="Outlet">
                                  {preview.trade_name} ({preview.city}, {preview.state_name})
                                </MetadataListItem>
                                <MetadataListItem label="Terminal Name">{preview.device_name}</MetadataListItem>
                                <MetadataListItem label="Reference ID">
                                  <Text type="code">{preview.device_code}</Text>
                                </MetadataListItem>
                                <MetadataListItem label="Role">
                                  <Token label={preview.role} color="blue" size="sm" />
                                </MetadataListItem>
                              </MetadataList>
                            </Card>
                            {preview.is_transfer && (
                              <Banner
                                status="warning"
                                title={`Replaces ${preview.replaces_device_code || 'current Master Station'}`}
                                description="Confirming revokes the previous Master Station immediately."
                              />
                            )}
                            {pairError && <Banner status="error" title="Could Not Link" description={pairError} />}
                            <HStack gap={2} width="100%">
                              <Button label="Back" variant="secondary" width="100%" onClick={onBack} />
                              <Button
                                label={preview.is_transfer ? 'Transfer & Link' : 'Confirm & Link'}
                                variant="primary"
                                width="100%"
                                isLoading={pairBusy}
                                clickAction={onConfirmPair}
                              />
                            </HStack>
                          </VStack>
                        )}
                      </Center>
                    </StackItem>

                    <VStack hAlign="center" width="100%">
                      <Text type="supporting" color="secondary">Secured by Rasava Cloud</Text>
                    </VStack>
                  </VStack>
                  <Card variant="muted" padding={0} elevation="none" width="100%">
                    <AspectRatio ratio={4 / 5} fit="cover">
                      <img src={COVER_IMAGE_URL} alt="Rasava dining experience" />
                    </AspectRatio>
                  </Card>
                </Grid>
              </Card>
            </Center>
          </LayoutContent>
        }
      />
    </LoginBackground>
  );
}
