import { useState, type FormEvent } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Center } from '@astryxdesign/core/Center';
import { FormLayout } from '@astryxdesign/core/FormLayout';
import { HStack, Layout, LayoutContent, VStack } from '@astryxdesign/core/Layout';
import { Section } from '@astryxdesign/core/Section';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import type { StaffSession } from '../lib/permissions.ts';
import { LoginBackground } from './LoginBackground.tsx';
import { WindowTitleBar } from './WindowTitleBar.tsx';

export interface StaffLoginPageProps {
  outletName: string;
  deviceCode: string;
  onLoggedIn: (session: StaffSession) => void;
}

export function StaffLoginPage({
  outletName,
  deviceCode,
  onLoggedIn,
}: StaffLoginPageProps) {
  const electron = window.rasavaElectron;
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);

  async function handleSyncNow() {
    if (!electron) return;
    setError(null);
    setInfo(null);
    setSyncing(true);
    try {
      const res = await electron.bridge<{
        online?: boolean;
        sync_message?: string;
        staff_count?: number;
      }>('/local/sync', {
        method: 'POST',
        body: { force_full: true },
      });
      if (!res.ok || !res.data) {
        setError(res.error?.message || 'Sync failed.');
        return;
      }
      if (!res.data.online) {
        setError(res.data.sync_message || 'Could not reach cloud server to sync staff.');
        return;
      }
      if (typeof res.data.staff_count === 'number' && res.data.staff_count === 0) {
        setError('Synced with cloud, but this outlet still has 0 active staff accounts.');
        return;
      }
      setInfo('Synced with cloud. You can sign in now.');
    } finally {
      setSyncing(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!electron) return;
    setError(null);
    setInfo(null);

    if (!username.trim() || !password) {
      setError('Enter both username and password.');
      return;
    }

    setBusy(true);
    try {
      const res = await electron.bridge<StaffSession>('/local/staff/login', {
        method: 'POST',
        body: { username: username.trim(), password },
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
          <LayoutContent padding={0} isScrollable>
            <Center axis="both" padding={6} minHeight="100%">
              <VStack gap={3} width="100%" maxWidth={440} hAlign="center">
                <Card padding={0} width="100%" elevation="low">
                  <Section variant="transparent" padding={6}>
                    <VStack gap={5} width="100%">
                      <VStack gap={1}>
                        <Heading level={2} weight="bold">
                          Staff sign in
                        </Heading>
                        <Text color="secondary">
                          {outletName} · {deviceCode}
                        </Text>
                      </VStack>

                      <form
                        id="staff-login-form"
                        onSubmit={(e) => void handleSubmit(e)}
                        noValidate
                        style={{ width: '100%' }}
                      >
                        <FormLayout direction="vertical">
                          <TextInput
                            label="Username"
                            placeholder="e.g. owner"
                            value={username}
                            onChange={(v) => {
                              setUsername(v);
                              setError(null);
                            }}
                            size="lg"
                            width="100%"
                            autoComplete="username"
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
                            status={
                              error
                                ? { type: 'error', message: error }
                                : info
                                  ? { type: 'success', message: info }
                                  : undefined
                            }
                            size="lg"
                            width="100%"
                            autoComplete="current-password"
                            isRequired
                          />
                        </FormLayout>
                      </form>
                    </VStack>
                  </Section>

                  <Section variant="muted" paddingInline={6} paddingBlock={4} dividers={['top']}>
                    <HStack justify="between" vAlign="center" gap={3} width="100%">
                      <Button
                        type="button"
                        label="Sync now"
                        variant="ghost"
                        isLoading={syncing}
                        isDisabled={busy}
                        onClick={() => void handleSyncNow()}
                      />
                      <Button
                        type="submit"
                        form="staff-login-form"
                        label="Sign In"
                        variant="primary"
                        isLoading={busy}
                        isDisabled={syncing}
                      />
                    </HStack>
                  </Section>
                </Card>
              </VStack>
            </Center>
          </LayoutContent>
        }
      />
    </LoginBackground>
  );
}
