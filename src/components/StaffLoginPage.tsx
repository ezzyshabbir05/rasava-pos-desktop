import { useEffect, useState, type FormEvent } from 'react';
import { Avatar } from '@astryxdesign/core/Avatar';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Center } from '@astryxdesign/core/Center';
import { ClickableCard } from '@astryxdesign/core/ClickableCard';
import { Divider } from '@astryxdesign/core/Divider';
import { FormLayout } from '@astryxdesign/core/FormLayout';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { HStack, Layout, LayoutContent, StackItem, VStack } from '@astryxdesign/core/Layout';
import { Section } from '@astryxdesign/core/Section';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { ArrowLeft, UserPlus, X } from './icons.tsx';
import {
  forgetRememberedStaff,
  pruneRememberedStaff,
  readRememberedStaff,
  rememberStaffSession,
  type RememberedStaffProfile,
} from '../lib/remembered-staff.ts';
import type { StaffSession } from '../lib/permissions.ts';
import type { BridgeLifecycleState } from '../vite-env.d.ts';
import { LoginBackground } from './LoginBackground.tsx';
import { PinPadInput } from './PinPadInput.tsx';
import { WindowTitleBar } from './WindowTitleBar.tsx';

export interface StaffLoginPageProps {
  outletName: string;
  deviceCode: string;
  isSecondary?: boolean;
  hostBaseUrl?: string | null;
  staffCount?: number;
  syncState?: 'LIVE' | 'ONLINE' | 'ERROR' | 'OFFLINE';
  bridgeState?: BridgeLifecycleState;
  onRestartBridge?: () => void;
  onSynced?: () => void;
  onOpenTerminalReset?: () => void;
  onLoggedIn: (session: StaffSession) => void;
}

const SYNC_BADGE_MAP: Record<
  'LIVE' | 'ONLINE' | 'ERROR' | 'OFFLINE',
  { label: string; variant: 'success' | 'info' | 'warning' | 'neutral' }
> = {
  LIVE: { label: 'Live', variant: 'success' },
  ONLINE: { label: 'Online', variant: 'info' },
  ERROR: { label: 'Sync error', variant: 'warning' },
  OFFLINE: { label: 'Offline', variant: 'neutral' },
};

type LoginView = 'profiles' | 'pin' | 'manual';

export function StaffLoginPage({
  outletName,
  deviceCode,
  isSecondary = false,
  hostBaseUrl,
  staffCount,
  syncState = 'OFFLINE',
  bridgeState = 'ready',
  onRestartBridge,
  onSynced,
  onOpenTerminalReset,
  onLoggedIn,
}: StaffLoginPageProps) {
  const electron = window.rasavaElectron;
  const [remembered, setRemembered] = useState<RememberedStaffProfile[]>(() => readRememberedStaff());
  const [selectedProfile, setSelectedProfile] = useState<RememberedStaffProfile | null>(null);
  const [view, setView] = useState<LoginView>(() =>
    readRememberedStaff().length > 0 ? 'profiles' : 'manual',
  );
  const [username, setUsername] = useState('');
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const isBridgeReady = bridgeState === 'ready';
  const badgeMeta = isSecondary
    ? { label: 'Node Terminal', variant: 'info' as const }
    : SYNC_BADGE_MAP[syncState];

  // Auto-prune remembered usernames that are no longer active on this terminal.
  useEffect(() => {
    if (!electron || !isBridgeReady) return;
    let cancelled = false;
    void electron
      .bridge<{ ids: string[] }>('/local/staff/active-ids')
      .then((res) => {
        if (cancelled || !res.ok || !Array.isArray(res.data?.ids)) return;
        const next = pruneRememberedStaff(res.data.ids);
        setRemembered(next);
        if (next.length === 0) {
          setSelectedProfile(null);
          setView((prev) => (prev === 'profiles' || prev === 'pin' ? 'manual' : prev));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [electron, isBridgeReady, staffCount]);

  async function performLogin(targetUsername: string, targetPin: string) {
    if (!electron || !isBridgeReady || busy) return;
    setError(null);
    setInfo(null);

    const cleanUser = targetUsername.trim();
    const cleanPin = targetPin.trim();
    if (!cleanUser) {
      setError('Enter your username.');
      return;
    }
    if (!/^\d{6}$/.test(cleanPin)) {
      setError('Enter your 6-digit POS PIN.');
      return;
    }

    setBusy(true);
    try {
      const res = await electron.bridge<StaffSession>('/local/staff/login', {
        method: 'POST',
        body: { username: cleanUser, pin: cleanPin },
      });
      if (!res.ok || !res.data) {
        setPin('');
        setError(res.error?.message || 'Invalid username or PIN.');
        return;
      }
      // Remember ONLY non-secret profile metadata (never the PIN).
      rememberStaffSession(res.data);
      onLoggedIn(res.data);
    } catch {
      setPin('');
      setError(
        isSecondary
          ? 'Could not reach the Host Terminal. Check that both devices are on the same Wi-Fi.'
          : 'Unable to sign in right now. Please try again.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncNow() {
    if (!electron || isSecondary) return;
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
        setError(res.error?.message || 'Sync failed. Please try again.');
        return;
      }
      onSynced?.();
      if (res.data.online === false) {
        setError(res.data.sync_message || 'Could not reach Rasava Meridian to sync crew accounts.');
        return;
      }
      if (typeof res.data.staff_count === 'number' && res.data.staff_count === 0) {
        setError('Synced with cloud, but no active crew accounts have a 6-digit POS PIN yet.');
        return;
      }
      setInfo(
        typeof res.data.staff_count === 'number'
          ? `Synced (${res.data.staff_count} crew ${res.data.staff_count === 1 ? 'account' : 'accounts'}). You can sign in now.`
          : 'Synced with cloud. You can sign in now.',
      );
    } catch {
      setError('Could not complete sync. Check your connection and try again.');
    } finally {
      setSyncing(false);
    }
  }

  function handleSelectProfile(profile: RememberedStaffProfile) {
    setSelectedProfile(profile);
    setPin('');
    setError(null);
    setInfo(null);
    setView('pin');
  }

  function handleForgetProfile(profile: RememberedStaffProfile) {
    const next = forgetRememberedStaff(profile.username);
    setRemembered(next);
    if (selectedProfile?.username === profile.username) {
      setSelectedProfile(null);
    }
    if (next.length === 0) {
      setView('manual');
    }
  }

  function handleManualSubmit(e: FormEvent) {
    e.preventDefault();
    void performLogin(username, pin);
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
              <VStack gap={3} width="100%" maxWidth={460} hAlign="center">
                <Card padding={0} width="100%" elevation="low">
                  <Section variant="transparent" padding={6}>
                    <VStack gap={5} width="100%">
                      <VStack gap={1} width="100%">
                        <HStack justify="between" vAlign="center" gap={2} width="100%">
                          <Heading level={2} weight="bold">
                            {view === 'pin' && selectedProfile
                              ? selectedProfile.name
                              : 'Staff sign in'}
                          </Heading>
                          <Badge label={badgeMeta.label} variant={badgeMeta.variant} />
                        </HStack>
                        <Text color="secondary">
                          {view === 'pin' && selectedProfile
                            ? `@${selectedProfile.username} · ${selectedProfile.role_name}`
                            : `${outletName} · ${deviceCode}`}
                        </Text>
                        {isSecondary && hostBaseUrl && view !== 'pin' && (
                          <Text type="supporting" color="secondary">
                            Connected to Host at {hostBaseUrl}
                          </Text>
                        )}
                      </VStack>

                      {!isBridgeReady && (
                        <Banner
                          status={bridgeState === 'failed' ? 'error' : 'info'}
                          container="card"
                          title={
                            bridgeState === 'failed'
                              ? 'Local service stopped'
                              : bridgeState === 'restarting'
                                ? 'Restarting local service…'
                                : 'Starting local service…'
                          }
                          description={
                            bridgeState === 'failed'
                              ? 'Restart the local service to sign in.'
                              : 'Wait a moment before signing in.'
                          }
                          endContent={
                            bridgeState === 'failed' && onRestartBridge ? (
                              <Button
                                label="Restart"
                                size="sm"
                                variant="secondary"
                                onClick={onRestartBridge}
                              />
                            ) : (
                              <Spinner size="sm" />
                            )
                          }
                        />
                      )}

                      {staffCount === 0 && !error && !info && (
                        <Banner
                          status="warning"
                          container="card"
                          title="No crew accounts with POS PIN synced"
                          description={
                            isSecondary
                              ? 'Set 6-digit POS PINs in Rasava Meridian and ask a manager to click Sync now on the Host Terminal.'
                              : 'Set 6-digit POS PINs in Rasava Meridian (Team & Roles or Account & Security), then click Sync now below.'
                          }
                        />
                      )}

                      {error && (
                        <Banner status="error" container="card" title="Sign in issue" description={error} />
                      )}

                      {info && (
                        <Banner status="success" container="card" title="Synced" description={info} />
                      )}

                      {/* View 1: Remembered username tiles on this terminal */}
                      {view === 'profiles' && (
                        <VStack gap={3} width="100%">
                          <Text type="supporting" color="secondary">
                            Select your profile on this terminal and enter your 6-digit PIN.
                          </Text>
                          <VStack gap={2} width="100%">
                            {remembered.map((profile) => (
                              <HStack key={profile.username} gap={2} vAlign="center" width="100%">
                                <StackItem size="fill">
                                  <ClickableCard
                                    label={`Sign in as ${profile.name} (@${profile.username})`}
                                    padding={3}
                                    width="100%"
                                    variant="muted"
                                    elevation="none"
                                    onClick={() => handleSelectProfile(profile)}
                                  >
                                    <HStack gap={3} vAlign="center" width="100%">
                                      <Avatar name={profile.name} size={36} shape="circle" />
                                      <StackItem size="fill">
                                        <VStack gap={0.5}>
                                          <Text weight="semibold">{profile.name}</Text>
                                          <Text type="supporting" color="secondary">
                                            @{profile.username} · {profile.role_name}
                                          </Text>
                                        </VStack>
                                      </StackItem>
                                    </HStack>
                                  </ClickableCard>
                                </StackItem>
                                <IconButton
                                  icon={<Icon icon={X} size="sm" />}
                                  label={`Remove ${profile.name} from this terminal`}
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => handleForgetProfile(profile)}
                                />
                              </HStack>
                            ))}
                          </VStack>
                          <Divider />
                          <Button
                            type="button"
                            label="Use another account"
                            icon={<Icon icon={UserPlus} size="sm" />}
                            variant="secondary"
                            width="100%"
                            onClick={() => {
                              setUsername('');
                              setPin('');
                              setError(null);
                              setInfo(null);
                              setView('manual');
                            }}
                          />
                        </VStack>
                      )}

                      {/* View 2: Selected remembered profile -> 6-digit PIN pad */}
                      {view === 'pin' && selectedProfile && (
                        <VStack gap={4} width="100%" hAlign="center">
                          <PinPadInput
                            label="Enter your 6-digit POS PIN"
                            value={pin}
                            onChange={(next) => {
                              setPin(next);
                              setError(null);
                            }}
                            onComplete={(completedPin) => {
                              void performLogin(selectedProfile.username, completedPin);
                            }}
                            isDisabled={busy || !isBridgeReady}
                          />
                          <HStack justify="between" vAlign="center" width="100%">
                            <Button
                              type="button"
                              label="Back to profiles"
                              icon={<Icon icon={ArrowLeft} size="sm" />}
                              variant="ghost"
                              size="sm"
                              isDisabled={busy}
                              onClick={() => {
                                setSelectedProfile(null);
                                setPin('');
                                setError(null);
                                setView(remembered.length > 0 ? 'profiles' : 'manual');
                              }}
                            />
                            {busy && <Spinner size="sm" />}
                          </HStack>
                        </VStack>
                      )}

                      {/* View 3: First login / unlisted user -> username + 6-digit PIN */}
                      {view === 'manual' && (
                        <VStack gap={4} width="100%">
                          <form
                            id="staff-login-form"
                            onSubmit={handleManualSubmit}
                            noValidate
                          >
                            <FormLayout direction="vertical">
                              <TextInput
                                label="Username"
                                placeholder="e.g. rahul"
                                value={username}
                                onChange={(v) => {
                                  setUsername(v);
                                  setError(null);
                                  setInfo(null);
                                }}
                                size="lg"
                                width="100%"
                                autoComplete="username"
                                autoCapitalize="none"
                                hasAutoFocus
                                isRequired
                              />
                              <TextInput
                                label="6-digit POS PIN"
                                type="password"
                                inputMode="numeric"
                                placeholder="••••••"
                                value={pin}
                                onChange={(v) => {
                                  const digits = v.replace(/\D/g, '').slice(0, 6);
                                  setPin(digits);
                                  setError(null);
                                  setInfo(null);
                                }}
                                size="lg"
                                width="100%"
                                autoComplete="one-time-code"
                                isRequired
                              />
                            </FormLayout>
                          </form>
                          <Text type="supporting" color="secondary">
                            After signing in, your username is remembered on this terminal for quick PIN login. Your PIN is never saved.
                          </Text>
                        </VStack>
                      )}
                    </VStack>
                  </Section>

                  <Section variant="muted" paddingInline={6} paddingBlock={4} dividers={['top']}>
                    <HStack justify="between" vAlign="center" gap={3} width="100%">
                      {isSecondary ? (
                        <Button
                          type="button"
                          label="Disconnect"
                          variant="ghost"
                          isDisabled={busy}
                          onClick={onOpenTerminalReset}
                        />
                      ) : (
                        <Button
                          type="button"
                          label="Sync now"
                          variant="ghost"
                          isLoading={syncing}
                          isDisabled={busy || !isBridgeReady}
                          onClick={() => void handleSyncNow()}
                        />
                      )}

                      {view === 'manual' && remembered.length > 0 && (
                        <Button
                          type="button"
                          label="Saved users"
                          variant="secondary"
                          isDisabled={busy}
                          onClick={() => {
                            setError(null);
                            setPin('');
                            setView('profiles');
                          }}
                        />
                      )}

                      {view === 'manual' && (
                        <Button
                          type="submit"
                          form="staff-login-form"
                          label="Sign In"
                          variant="primary"
                          isLoading={busy}
                          isDisabled={syncing || !isBridgeReady || !username.trim() || pin.length !== 6}
                        />
                      )}

                      {view === 'pin' && selectedProfile && (
                        <Button
                          type="button"
                          label="Sign In"
                          variant="primary"
                          isLoading={busy}
                          isDisabled={syncing || !isBridgeReady || pin.length !== 6}
                          onClick={() => void performLogin(selectedProfile.username, pin)}
                        />
                      )}
                    </HStack>
                  </Section>
                </Card>

                {!isSecondary && onOpenTerminalReset && (
                  <Button
                    type="button"
                    label="Wrong outlet? Unlink this PC"
                    variant="ghost"
                    size="sm"
                    isDisabled={busy || syncing}
                    onClick={onOpenTerminalReset}
                  />
                )}
              </VStack>
            </Center>
          </LayoutContent>
        }
      />
    </LoginBackground>
  );
}
