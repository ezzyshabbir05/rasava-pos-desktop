import { useState, type FormEvent } from 'react';
import { AspectRatio } from '@astryxdesign/core/AspectRatio';
import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Center } from '@astryxdesign/core/Center';
import { FormLayout } from '@astryxdesign/core/FormLayout';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, Layout, LayoutContent, StackItem, VStack } from '@astryxdesign/core/Layout';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { KeyRound, ShieldCheck } from 'lucide-react';
import { RasavaLogo } from '../icons.tsx';
import { LoginBackground } from './LoginBackground.tsx';
import { WindowTitleBar } from './WindowTitleBar.tsx';
import type { StaffSession } from '../lib/permissions.ts';

const COVER_IMAGE_URL = './Rasava_Login_Image.png';

export interface StaffLoginPageProps {
  outletName: string;
  deviceCode: string;
  realtimeConnected: boolean;
  onLoggedIn: (session: StaffSession) => void;
}

export function StaffLoginPage({
  outletName,
  deviceCode,
  realtimeConnected,
  onLoggedIn,
}: StaffLoginPageProps) {
  const electron = window.rasavaElectron;
  const [authMode, setAuthMode] = useState<'pin' | 'password'>('pin');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!electron) return;
    setError(null);

    if (authMode === 'pin' && pin.trim().length < 4) {
      setError('Enter your 4–6 digit staff PIN.');
      return;
    }
    if (authMode === 'password' && (!username.trim() || !password)) {
      setError('Enter both username and password.');
      return;
    }

    setBusy(true);
    try {
      const res = await electron.bridge<StaffSession>('/local/staff/login', {
        method: 'POST',
        body: authMode === 'pin' ? { pin: pin.trim() } : { username: username.trim(), password },
      });
      if (!res.ok || !res.data) {
        setError(res.error?.message || 'Invalid credentials.');
        return;
      }
      onLoggedIn(res.data);
    } finally {
      setBusy(false);
    }
  }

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
                        <Heading level={5} weight="bold">
                          Rasava
                        </Heading>
                      </HStack>
                      <Badge
                        label={realtimeConnected ? `${deviceCode} · Live` : `${deviceCode} · Offline`}
                        variant={realtimeConnected ? 'success' : 'warning'}
                      />
                    </HStack>

                    <StackItem size="fill">
                      <Center axis="both" height="100%" width="100%">
                        <form onSubmit={handleSubmit} style={{ width: '100%' }} noValidate>
                          <VStack gap={5} width="100%">
                            <VStack gap={2} width="100%">
                              <Heading level={2} weight="bold">
                                Staff Sign In
                              </Heading>
                              <Text type="body" color="secondary" size="sm">
                                {outletName} · Works offline with synced credentials
                              </Text>
                              <SegmentedControl
                                label="Sign in method"
                                value={authMode}
                                onChange={(next) => {
                                  setAuthMode(next as 'pin' | 'password');
                                  setError(null);
                                }}
                              >
                                <SegmentedControlItem label="Quick PIN" value="pin" />
                                <SegmentedControlItem label="Password" value="password" />
                              </SegmentedControl>
                            </VStack>

                            <FormLayout>
                              {authMode === 'pin' ? (
                                <TextInput
                                  label="Staff Quick PIN (4–6 digits)"
                                  type="password"
                                  placeholder="Enter 4–6 digit PIN"
                                  value={pin}
                                  onChange={(v) => {
                                    setPin(v.replace(/\D+/g, '').slice(0, 6));
                                    setError(null);
                                  }}
                                  status={error ? { type: 'error', message: error } : undefined}
                                  startIcon={KeyRound}
                                  size="lg"
                                  width="100%"
                                  autoComplete="one-time-code"
                                  isRequired
                                />
                              ) : (
                                <>
                                  <TextInput
                                    label="Username"
                                    placeholder="e.g. rahul"
                                    value={username}
                                    onChange={(v) => {
                                      setUsername(v);
                                      setError(null);
                                    }}
                                    size="lg"
                                    width="100%"
                                    isRequired
                                  />
                                  <TextInput
                                    label="Password"
                                    type="password"
                                    placeholder="Enter password"
                                    value={password}
                                    onChange={(v) => {
                                      setPassword(v);
                                      setError(null);
                                    }}
                                    status={error ? { type: 'error', message: error } : undefined}
                                    size="lg"
                                    width="100%"
                                    isRequired
                                  />
                                </>
                              )}
                            </FormLayout>

                            <Button
                              type="submit"
                              label={authMode === 'pin' ? 'Sign In with PIN' : 'Sign In'}
                              variant="primary"
                              size="lg"
                              width="100%"
                              isLoading={busy}
                            />
                          </VStack>
                        </form>
                      </Center>
                    </StackItem>

                    <HStack gap={1.5} hAlign="center" vAlign="center" width="100%">
                      <Icon icon={ShieldCheck} size="sm" color="secondary" />
                      <Text type="supporting" color="secondary">
                        Secured by Rasava Cloud · Offline PIN ready
                      </Text>
                    </HStack>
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
