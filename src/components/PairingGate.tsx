import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Center } from '@astryxdesign/core/Center';
import { Code } from '@astryxdesign/core/Code';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { Divider } from '@astryxdesign/core/Divider';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { FormLayout } from '@astryxdesign/core/FormLayout';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { RadioIndicator } from '@astryxdesign/core/Indicator';
import { InputGroup } from '@astryxdesign/core/InputGroup';
import { Item } from '@astryxdesign/core/Item';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { SelectableCard } from '@astryxdesign/core/SelectableCard';
import { SelectableCardGroup } from '@astryxdesign/core/SelectableCardGroup';
import { Selector, SelectorOption } from '@astryxdesign/core/Selector';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import {
  CheckCircle2,
  Clock,
  CloudOff,
} from 'lucide-react';
import type { DiscoveredMaster, PairingSessionInfo } from '../lib/bridge-types.ts';
import type { BridgeLifecycleState } from '../vite-env.d.ts';
import {
  LAN_PROTOCOL_VERSION,
  normalizeLanBaseUrl,
  type SecondarySession,
} from './SecondaryTerminalView.tsx';
import { SetupShell, type SetupStepItem } from './SetupShell.tsx';

type TerminalKind = 'master' | 'secondary';
type SetupMode = 'choose' | 'master' | 'secondary' | 'secondary_done';
type LanCheckState = 'idle' | 'checking' | 'reachable' | 'unreachable';

const ROLE_OPTIONS: Array<{
  value: SecondarySession['role'];
  label: string;
  description: string;
  defaultName: string;
}> = [
  {
    value: 'SECONDARY_PC',
    label: 'Secondary Counter',
    description: 'View tables, place orders, and track KOTs',
    defaultName: 'Counter 2',
  },
  {
    value: 'CAPTAIN',
    label: 'Captain Device',
    description: 'Take table orders and fire KOTs from the floor',
    defaultName: 'Captain 1',
  },
  {
    value: 'KDS',
    label: 'Kitchen Display',
    description: 'View incoming KOTs and mark dishes ready',
    defaultName: 'Kitchen Display',
  },
];

const MASTER_STEPS: ReadonlyArray<SetupStepItem> = [
  { label: 'Terminal role' },
  { label: 'Link outlet' },
  { label: 'Ready' },
];

const SECONDARY_STEPS: ReadonlyArray<SetupStepItem> = [
  { label: 'Terminal role' },
  { label: 'Connect Wi-Fi' },
  { label: 'Ready' },
];

function formatCountdown(remainingSecs: number): string {
  const clamped = Math.max(0, Math.floor(remainingSecs));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function getShortVerifyHost(verifyUrl: string): string {
  try {
    return new URL(verifyUrl).host;
  } catch {
    return verifyUrl;
  }
}

export function PairingGate({
  session,
  pairError,
  pollError,
  pairBusy,
  bridgeState,
  onStartPairing,
  onCancelPairing,
  onRetryPoll,
  onPairingExpired,
  onRestartBridge,
  onSecondaryPaired,
}: {
  session: PairingSessionInfo | null;
  pairError: string | null;
  pollError: string | null;
  pairBusy: boolean;
  bridgeState: BridgeLifecycleState;
  onStartPairing: () => void;
  onCancelPairing: () => void;
  onRetryPoll: () => void;
  onPairingExpired: () => void;
  onRestartBridge: () => void;
  onSecondaryPaired: (sec: SecondarySession) => void;
}) {
  const toast = useToast();
  const [selectedKind, setSelectedKind] = useState<TerminalKind>('master');
  const [mode, setMode] = useState<SetupMode>(() => (session ? 'master' : 'choose'));
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const lifetimeRef = useRef<{ code: string; totalSecs: number }>({ code: '', totalSecs: 300 });
  const expiredNotifiedRef = useRef<string>('');

  const [masterAddr, setMasterAddr] = useState('');
  const [pairingCode, setPairingCode] = useState('');
  const [deviceName, setDeviceName] = useState('Counter 2');
  const [deviceNameEdited, setDeviceNameEdited] = useState(false);
  const [role, setRole] = useState<SecondarySession['role']>('SECONDARY_PC');
  const [addrError, setAddrError] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [secError, setSecError] = useState<string | null>(null);
  const [secBusy, setSecBusy] = useState(false);
  const [lanCheck, setLanCheck] = useState<LanCheckState>('idle');
  const [testedMasterLabel, setTestedMasterLabel] = useState<string | null>(null);
  const [connectedSecondary, setConnectedSecondary] = useState<SecondarySession | null>(null);

  // mDNS discovery state for Secondary Terminal setup
  const [scanBusy, setScanBusy] = useState(false);
  const [hasScanned, setHasScanned] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredMaster[]>([]);
  const [selectedMasterUrl, setSelectedMasterUrl] = useState<string | null>(null);
  const [manualIpOpen, setManualIpOpen] = useState(false);

  const isBridgeReady = bridgeState === 'ready';

  async function scanForMasters() {
    const electron = window.rasavaElectron;
    if (!electron) {
      setHasScanned(true);
      setManualIpOpen(true);
      return;
    }
    setScanBusy(true);
    try {
      const res = await electron.bridge<{ masters: DiscoveredMaster[] }>('/local/lan/discover');
      const list = res.ok && res.data?.masters ? res.data.masters : [];
      setDiscovered(list);
      setHasScanned(true);
      if (list.length === 1 && !selectedMasterUrl && !masterAddr) {
        const only = list[0];
        setSelectedMasterUrl(only.base_url);
        setMasterAddr(`${only.ip}:${only.port}`);
        setLanCheck('reachable');
      } else if (list.length === 0) {
        setManualIpOpen(true);
      }
    } finally {
      setScanBusy(false);
    }
  }

  useEffect(() => {
    if (mode === 'secondary' && !hasScanned && !scanBusy) {
      void scanForMasters();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  const expiresAtMs = useMemo(
    () => (session ? new Date(session.expires_at).getTime() : 0),
    [session],
  );

  if (session && lifetimeRef.current.code !== session.user_code) {
    const initialSecs = Math.max(60, Math.round((expiresAtMs - Date.now()) / 1000));
    lifetimeRef.current = { code: session.user_code, totalSecs: initialSecs };
  }

  const remainingSecs = session ? Math.max(0, Math.ceil((expiresAtMs - nowMs) / 1000)) : 0;
  const isExpired = Boolean(session && remainingSecs === 0);

  useEffect(() => {
    if (mode !== 'master' || !session || isExpired) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [mode, session, isExpired]);

  useEffect(() => {
    if (mode !== 'master' || !session || !isExpired) return;
    if (expiredNotifiedRef.current === session.user_code) return;
    expiredNotifiedRef.current = session.user_code;
    onPairingExpired();
  }, [mode, session, isExpired, onPairingExpired]);

  async function copyText(text: string, which: 'code' | 'url') {
    try {
      await navigator.clipboard.writeText(text);
      if (which === 'code') {
        setCopiedCode(true);
        window.setTimeout(() => setCopiedCode(false), 2000);
        toast({ type: 'info', body: 'Link code copied.' });
      } else {
        setCopiedUrl(true);
        window.setTimeout(() => setCopiedUrl(false), 2000);
        toast({ type: 'info', body: 'Approval link copied.' });
      }
    } catch {
      toast({ type: 'error', body: 'Could not copy automatically. Select and copy manually.' });
    }
  }

  function handleContinueFromChoose() {
    if (!isBridgeReady) return;
    if (selectedKind === 'master') {
      setMode('master');
      if (!session && !pairBusy) {
        onStartPairing();
      }
    } else {
      setSecError(null);
      setAddrError(null);
      setCodeError(null);
      setNameError(null);
      setMode('secondary');
    }
  }

  function handleBackToChoose() {
    if (mode === 'master') {
      onCancelPairing();
    }
    setSecError(null);
    setAddrError(null);
    setCodeError(null);
    setNameError(null);
    setLanCheck('idle');
    setMode('choose');
  }

  function handleStepClick(index: number) {
    if (index === 0 && (mode === 'master' || mode === 'secondary')) {
      handleBackToChoose();
    }
  }

  function handleMasterAddrChange(raw: string) {
    setMasterAddr(raw.trim());
    setAddrError(null);
    setSecError(null);
    setLanCheck('idle');
    setTestedMasterLabel(null);
    setSelectedMasterUrl(null);
  }

  function handleRoleChange(next: string | null) {
    if (!next) return;
    const roleVal = next as SecondarySession['role'];
    setRole(roleVal);
    if (!deviceNameEdited) {
      const match = ROLE_OPTIONS.find((o) => o.value === roleVal);
      if (match) setDeviceName(match.defaultName);
    }
  }

  async function handleTestMasterConnection() {
    setAddrError(null);
    setSecError(null);
    setTestedMasterLabel(null);
    const baseUrl = normalizeLanBaseUrl(masterAddr);
    if (!baseUrl) {
      setAddrError('Enter the Master Station IP address first.');
      return;
    }
    setLanCheck('checking');
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 3500);
    try {
      const resp = await fetch(`${baseUrl}/lan/health`, { signal: controller.signal });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.service === 'rasava-lan-hub') {
        const label = data.outlet_name
          ? `${data.outlet_name}${data.station_code ? ` (${data.station_code})` : ''}`
          : baseUrl;
        setTestedMasterLabel(label);
        setLanCheck('reachable');
      } else {
        setLanCheck('unreachable');
      }
    } catch {
      setLanCheck('unreachable');
    } finally {
      window.clearTimeout(timer);
    }
  }

  async function handleConnectSecondary(e?: FormEvent) {
    e?.preventDefault();
    setSecError(null);
    setAddrError(null);
    setCodeError(null);
    setNameError(null);

    const baseUrl = normalizeLanBaseUrl(masterAddr);
    const trimmedCode = pairingCode.trim();
    const trimmedName = deviceName.trim();
    let hasError = false;

    if (!baseUrl) {
      setAddrError('Enter the Master Station IP address (for example 192.168.1.10).');
      hasError = true;
    }
    if (trimmedCode.length !== 6) {
      setCodeError('Enter the 6-digit pairing code shown on the Master Station.');
      hasError = true;
    }
    if (!trimmedName) {
      setNameError('Enter a name for this terminal.');
      hasError = true;
    }
    if (hasError) return;

    setSecBusy(true);
    try {
      const resp = await fetch(`${baseUrl}/lan/pair`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Rasava-Protocol': String(LAN_PROTOCOL_VERSION),
        },
        body: JSON.stringify({
          pairing_code: trimmedCode,
          device_name: trimmedName,
          role,
          protocol_version: LAN_PROTOCOL_VERSION,
        }),
        signal: AbortSignal.timeout(8000),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data?.lan_token) {
        setSecError(
          data?.error?.message ||
            'Pairing code was rejected or expired. Generate a fresh code on the Master Station.',
        );
        return;
      }
      setConnectedSecondary({
        baseUrl,
        lanToken: data.lan_token,
        deviceName: data.device_name || trimmedName,
        role: (data.role || role) as SecondarySession['role'],
        outletCode: data.outlet_code || undefined,
        outletName: data.outlet_name || undefined,
        stationCode: data.station_code || undefined,
      });
      setLanCheck('reachable');
      setMode('secondary_done');
    } catch (err) {
      setLanCheck('unreachable');
      const reason =
        err instanceof DOMException && err.name === 'TimeoutError'
          ? 'connection timed out'
          : err instanceof Error && err.message
            ? err.message
            : 'network error';
      setSecError(
        `Could not reach ${baseUrl} (${reason}). Make sure both devices are on the same Wi-Fi, Rasava Orbit is open on the Master Station, and TCP port 47890 is allowed through the firewall.`,
      );
    } finally {
      setSecBusy(false);
    }
  }

  const steps =
    selectedKind === 'secondary' || mode === 'secondary' || mode === 'secondary_done'
      ? SECONDARY_STEPS
      : MASTER_STEPS;

  const activeStep = mode === 'choose' ? 0 : mode === 'secondary_done' ? 2 : 1;

  // Step 1: Role Selection
  if (mode === 'choose') {
    return (
      <SetupShell
        steps={steps}
        activeStep={0}
        footnote="One Master Billing Station per outlet · Unlimited local Wi-Fi terminals"
        footerEnd={
          <Button
            label="Continue"
            variant="primary"
            isDisabled={!isBridgeReady}
            onClick={handleContinueFromChoose}
          />
        }
      >
        <VStack gap={1} width="100%">
          <Heading level={2} weight="bold">
            Set up this computer
          </Heading>
          <Text color="secondary">
            Choose how this terminal will operate in your restaurant.
          </Text>
        </VStack>

        {!isBridgeReady && (
          <Banner
            status={bridgeState === 'failed' ? 'error' : 'info'}
            title={
              bridgeState === 'failed'
                ? 'Local service stopped'
                : bridgeState === 'restarting'
                  ? 'Restarting local service…'
                  : 'Starting local service…'
            }
            description={
              bridgeState === 'failed'
                ? 'Rasava Orbit needs its local database service running before setup can continue.'
                : 'Wait a moment for this computer to finish initializing.'
            }
            endContent={
              bridgeState === 'failed' ? (
                <Button label="Restart" size="sm" variant="secondary" onClick={onRestartBridge} />
              ) : (
                <Spinner size="sm" />
              )
            }
          />
        )}

        <SelectableCardGroup
          label="Terminal role"
          isLabelHidden
          orientation="vertical"
          value={selectedKind}
          onChange={(v) => setSelectedKind(v as TerminalKind)}
        >
          <SelectableCard
            value="master"
            label="Master Billing Station"
            padding={4}
            width="100%"
            renderIndicator={(props) => <RadioIndicator {...props} />}
          >
            <Item
              align="first-line"
              density="compact"
              descriptionLines={2}
              label={<Text weight="semibold">Master Billing Station</Text>}
              description="Main counter PC. Links once to Rasava Cloud, keeps the offline database, and hosts local Wi-Fi devices."
            />
          </SelectableCard>

          <SelectableCard
            value="secondary"
            label="Secondary Terminal"
            padding={4}
            width="100%"
            renderIndicator={(props) => <RadioIndicator {...props} />}
          >
            <Item
              align="first-line"
              density="compact"
              descriptionLines={2}
              label={<Text weight="semibold">Secondary Terminal</Text>}
              description="Connects over shop Wi-Fi to an existing Master Station. Supports Counter, Captain, and Kitchen Display roles."
            />
          </SelectableCard>
        </SelectableCardGroup>
      </SetupShell>
    );
  }

  // Step 2A: Master Station Cloud Link
  if (mode === 'master') {
    const totalSecs = lifetimeRef.current.totalSecs || 300;
    const isLowTime = remainingSecs <= 60;

    return (
      <SetupShell
        steps={steps}
        activeStep={activeStep}
        onStepClick={handleStepClick}
        footerStart={
          <Button
            label="Back"
            variant="ghost"
            onClick={handleBackToChoose}
          />
        }
      >
        <VStack gap={1} width="100%">
          <Heading level={2} weight="bold">
            Link this billing PC
          </Heading>
          <Text color="secondary">
            Enter this one-time code in Rasava Cloud to connect this computer to your outlet.
          </Text>
        </VStack>

        {pairBusy && !session ? (
          <Center paddingBlock={8} width="100%">
            <VStack gap={3} hAlign="center">
              <Spinner size="lg" />
              <VStack gap={0.5} hAlign="center">
                <Text weight="medium">Creating one-time link code…</Text>
                <Text type="supporting" color="secondary">
                  Connecting securely to Rasava Cloud
                </Text>
              </VStack>
            </VStack>
          </Center>
        ) : !session ? (
          <VStack gap={4} width="100%">
            <EmptyState
              headingLevel={3}
              icon={<Icon icon={CloudOff} size="lg" color="secondary" />}
              title="Could not generate link code"
              description={
                pairError ||
                'Unable to reach Rasava Cloud right now. Check your internet connection and try again.'
              }
              actions={
                <Button
                  label="Try Again"
                  variant="primary"
                  isLoading={pairBusy}
                  onClick={onStartPairing}
                />
              }
            />
            <Divider />
            <Collapsible
              defaultIsOpen={false}
              trigger={
                <Text weight="medium" color="secondary">
                  Troubleshooting steps
                </Text>
              }
            >
              <List listStyle="disc" density="compact" edge="flush">
                <ListItem label="Confirm this computer is connected to the internet." />
                <ListItem label="Check that antivirus or Windows Firewall allows HTTPS access." />
                <ListItem label="If your outlet already has a Master PC, choose Back and select Secondary Terminal." />
              </List>
            </Collapsible>
          </VStack>
        ) : isExpired ? (
          <EmptyState
            headingLevel={3}
            icon={<Icon icon={Clock} size="lg" color="secondary" />}
            title="Link code expired"
            description="For security, one-time codes expire after a few minutes. Generate a fresh code to continue."
            actions={
              <Button
                label="Generate New Code"
                variant="primary"
                isLoading={pairBusy}
                onClick={onStartPairing}
              />
            }
          />
        ) : (
          <VStack gap={5} width="100%">
            {pollError && (
              <Banner
                status="warning"
                container="card"
                title="Connection interrupted"
                description={pollError}
                endContent={
                  <Button label="Retry" size="sm" variant="secondary" onClick={onRetryPoll} />
                }
              />
            )}

            <InputGroup label="One-time link code" size="lg">
              <TextInput
                label="One-time link code"
                isLabelHidden
                isReadOnly
                value={session!.user_code}
                width="100%"
              />
              <Button
                label={copiedCode ? 'Copied' : 'Copy Code'}
                variant="primary"
                onClick={() => void copyText(session!.user_code, 'code')}
              />
            </InputGroup>

            <List listStyle="decimal" density="compact" edge="flush">
              <ListItem
                align="first-line"
                label={
                  <Text>
                    Open{' '}
                    <Link href={session!.verify_url} isExternalLink>
                      {getShortVerifyHost(session!.verify_url)}
                    </Link>{' '}
                    and go to Master Station
                  </Text>
                }
              />
              <ListItem align="first-line" label="Select the outlet you want to link" />
              <ListItem
                align="first-line"
                label="Enter the code above — this PC finishes setup automatically"
              />
            </List>

            <Divider />

            <VStack gap={2} width="100%">
              <HStack justify="between" vAlign="center" width="100%" wrap="wrap" gap={2}>
                <HStack gap={2} vAlign="center">
                  <Spinner size="sm" />
                  <Text weight="medium">
                    {pollError ? 'Reconnecting to Rasava Cloud…' : 'Waiting for approval'}
                  </Text>
                </HStack>
                <Text type="supporting" color="secondary" hasTabularNumbers>
                  Expires in {formatCountdown(remainingSecs)}
                </Text>
              </HStack>
              <ProgressBar
                label="Link code time remaining"
                isLabelHidden
                value={remainingSecs}
                max={totalSecs}
                variant={isLowTime ? 'warning' : 'accent'}
              />
            </VStack>

            <Divider />

            <MetadataList columns="single" label={{ position: 'start', width: 140 }}>
              {session!.hostname && (
                <MetadataListItem label="Computer name">
                  <Code>{session!.hostname}</Code>
                </MetadataListItem>
              )}
              <MetadataListItem label="Approval link">
                <InputGroup label="Approval link" isLabelHidden size="sm">
                  <TextInput
                    label="Approval link"
                    isLabelHidden
                    isReadOnly
                    value={session!.verify_url}
                    width="100%"
                  />
                  <Button
                    label={copiedUrl ? 'Copied' : 'Copy'}
                    variant="secondary"
                    onClick={() => void copyText(session!.verify_url, 'url')}
                  />
                </InputGroup>
              </MetadataListItem>
            </MetadataList>
          </VStack>
        )}
      </SetupShell>
    );
  }

  // Step 2B: Secondary LAN Terminal Connection
  if (mode === 'secondary') {
    const ipStatus = addrError
      ? { type: 'error' as const, message: addrError }
      : lanCheck === 'reachable'
        ? {
            type: 'success' as const,
            message: testedMasterLabel
              ? `Verified Master Station: ${testedMasterLabel}`
              : `Master Station reachable at ${normalizeLanBaseUrl(masterAddr)}`,
          }
        : lanCheck === 'unreachable'
          ? {
              type: 'warning' as const,
              message: 'Not reachable — keep both devices on the same Wi-Fi (avoid Guest Wi-Fi / AP isolation) and confirm Master PC is open.',
            }
          : undefined;

    return (
      <SetupShell
        steps={steps}
        activeStep={1}
        onStepClick={handleStepClick}
        footnote="No internet required · Devices communicate directly over shop Wi-Fi"
        footerStart={
          <Button
            label="Back"
            variant="ghost"
            onClick={handleBackToChoose}
          />
        }
        footerEnd={
          <Button
            type="submit"
            form="secondary-connect-form"
            label="Connect Terminal"
            variant="primary"
            isLoading={secBusy}
          />
        }
      >
        <VStack gap={1} width="100%">
          <Heading level={2} weight="bold">
            Connect to Master Station
          </Heading>
          <Text color="secondary">
            Enter the IP address and 6-digit pairing code shown on your main billing PC.
          </Text>
        </VStack>

        {secError && (
          <Banner status="error" container="card" title="Could not connect" description={secError} />
        )}

        <form
          id="secondary-connect-form"
          onSubmit={(e) => void handleConnectSecondary(e)}
          noValidate
          style={{ width: '100%' }}
        >
          <FormLayout direction="vertical">
            <VStack gap={2} width="100%">
              <HStack justify="between" vAlign="center" width="100%" gap={2}>
                <Text type="label" weight="semibold">
                  Master Stations on this Wi-Fi
                </Text>
                <Button
                  label={scanBusy ? 'Scanning…' : 'Rescan'}
                  size="sm"
                  variant="ghost"
                  isDisabled={scanBusy}
                  onClick={() => void scanForMasters()}
                />
              </HStack>

              {scanBusy && discovered.length === 0 ? (
                <HStack gap={2} vAlign="center">
                  <Spinner size="sm" />
                  <Text color="secondary">Searching for Master Station over local Wi-Fi…</Text>
                </HStack>
              ) : discovered.length > 0 ? (
                <SelectableCardGroup
                  label="Discovered Master Stations"
                  isLabelHidden
                  orientation="vertical"
                  value={selectedMasterUrl}
                  onChange={(url) => {
                    const match = discovered.find((m) => m.base_url === url);
                    if (!match) return;
                    setSelectedMasterUrl(match.base_url);
                    setMasterAddr(`${match.ip}:${match.port}`);
                    setAddrError(null);
                    setSecError(null);
                    setLanCheck('reachable');
                  }}
                >
                  {discovered.map((m) => (
                    <SelectableCard
                      key={m.base_url}
                      value={m.base_url}
                      label={m.outlet_name}
                      padding={3}
                      width="100%"
                      renderIndicator={(props) => <RadioIndicator {...props} />}
                    >
                      <Item
                        align="first-line"
                        density="compact"
                        label={<Text weight="semibold">{m.outlet_name}</Text>}
                        description={
                          <Text type="supporting" color="secondary">
                            {m.station_code ? `${m.station_code} · ` : ''}
                            {m.ip}:{m.port}
                          </Text>
                        }
                      />
                    </SelectableCard>
                  ))}
                </SelectableCardGroup>
              ) : hasScanned ? (
                <Text color="secondary">
                  No Master Station found automatically. Enter its IP address below.
                </Text>
              ) : null}

              <HStack>
                <Button
                  label={manualIpOpen ? 'Hide manual IP entry' : 'Enter IP address manually'}
                  size="sm"
                  variant="ghost"
                  onClick={() => setManualIpOpen((prev) => !prev)}
                />
              </HStack>
            </VStack>

            {manualIpOpen && (
              <InputGroup
                label="Master Station IP Address"
                description="Enter the IP address shown on your Master Station (e.g. 192.168.1.10)."
                isRequired
                status={ipStatus}
              >
                <TextInput
                  label="Master Station IP Address"
                  isLabelHidden
                  placeholder="192.168.1.10"
                  value={masterAddr}
                  onChange={handleMasterAddrChange}
                  hasClear
                  width="100%"
                />
                <Button
                  label="Test"
                  variant="secondary"
                  isLoading={lanCheck === 'checking'}
                  isDisabled={!masterAddr.trim()}
                  onClick={() => void handleTestMasterConnection()}
                />
              </InputGroup>
            )}

            <TextInput
              label="6-Digit Pairing Code"
              description="Shown on Master PC → Settings → Local Network."
              placeholder="123456"
              inputMode="numeric"
              value={pairingCode}
              onChange={(v) => {
                setPairingCode(v.replace(/\D+/g, '').slice(0, 6));
                setCodeError(null);
                setSecError(null);
              }}
              status={codeError ? { type: 'error', message: codeError } : undefined}
              isRequired
              width="100%"
            />

            <Grid columns={{ minWidth: 220, max: 2, repeat: 'fit' }} gap={3} align="start">
              <TextInput
                label="Terminal Name"
                placeholder="Counter 2"
                value={deviceName}
                onChange={(v) => {
                  setDeviceName(v);
                  setDeviceNameEdited(true);
                  setNameError(null);
                }}
                status={nameError ? { type: 'error', message: nameError } : undefined}
                isRequired
                width="100%"
              />

              <Selector
                label="Terminal Role"
                width="100%"
                options={ROLE_OPTIONS.map((o) => ({
                  value: o.value,
                  label: o.label,
                  description: o.description,
                }))}
                value={role}
                onChange={handleRoleChange}
                renderOption={(opt) => (
                  <SelectorOption
                    label={opt.label}
                    description={opt.description}
                  />
                )}
              />
            </Grid>
          </FormLayout>
        </form>

        <Divider />

        <Collapsible
          defaultIsOpen={false}
          trigger={
            <Text weight="medium" color="secondary">
              Where do I find the IP address and code?
            </Text>
          }
        >
          <List listStyle="decimal" density="compact" edge="flush">
            <ListItem label="Open Rasava Orbit on your main billing PC (Master Station)." />
            <ListItem label="Go to Settings → Local Network." />
            <ListItem label="Generate a single-use 6-digit Pairing Code (and copy the IP if not discovered automatically)." />
            <ListItem label="Ensure all devices are on the same Wi-Fi network (not Guest Wi-Fi / AP isolation)." />
          </List>
        </Collapsible>
      </SetupShell>
    );
  }

  // Step 3B: Secondary Connected Confirmation
  const roleLabel =
    ROLE_OPTIONS.find((r) => r.value === connectedSecondary?.role)?.label ??
    connectedSecondary?.role ??
    'Terminal';

  return (
    <SetupShell
      steps={[
        { label: 'Terminal role' },
        { label: 'Connect Wi-Fi' },
        { label: 'Ready', status: 'success' },
      ]}
      activeStep={2}
      footerEnd={
        <Button
          label="Open Terminal"
          variant="primary"
          onClick={() => {
            if (connectedSecondary) onSecondaryPaired(connectedSecondary);
          }}
        />
      }
    >
      <Item
        align="center"
        density="compact"
        startContent={<Icon icon={CheckCircle2} size="lg" color="accent" />}
        label={
          <Heading level={2} weight="bold">
            Terminal connected
          </Heading>
        }
        description="Paired over local Wi-Fi and ready to use."
      />

      <Divider />

      {connectedSecondary && (
        <MetadataList columns="single" label={{ position: 'start', width: 160 }}>
          <MetadataListItem label="Terminal name">
            <Text weight="semibold">{connectedSecondary.deviceName}</Text>
          </MetadataListItem>
          <MetadataListItem label="Role">{roleLabel}</MetadataListItem>
          <MetadataListItem label="Master Station">
            <Code>{connectedSecondary.baseUrl}</Code>
          </MetadataListItem>
          <MetadataListItem label="Connection">Local Wi-Fi</MetadataListItem>
        </MetadataList>
      )}
    </SetupShell>
  );
}
