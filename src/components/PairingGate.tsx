import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Center } from '@astryxdesign/core/Center';
import { Code } from '@astryxdesign/core/Code';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { Divider } from '@astryxdesign/core/Divider';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { FormLayout } from '@astryxdesign/core/FormLayout';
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
import { Spinner } from '@astryxdesign/core/Spinner';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import {
  Clock,
  CloudOff,
} from './icons.tsx';
import type { DiscoveredMaster, PairingSessionInfo } from '../lib/bridge-types.ts';
import type { BridgeLifecycleState, SecondaryTerminalConfig } from '../vite-env.d.ts';
import { SetupShell, type SetupStepItem } from './SetupShell.tsx';

type TerminalKind = 'master' | 'secondary';
type SetupMode = 'choose' | 'master' | 'secondary' | 'secondary_waiting';
type LanCheckState = 'idle' | 'checking' | 'reachable' | 'unreachable';

function normalizeLanBaseUrl(raw: string): string {
  let trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) trimmed = `http://${trimmed}`;
  try {
    const u = new URL(trimmed);
    if (!u.port) u.port = '47890';
    return `${u.protocol}//${u.host}`;
  } catch {
    return trimmed;
  }
}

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
  onSecondaryPaired: (sec: SecondaryTerminalConfig) => void;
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
  const [deviceName, setDeviceName] = useState('Counter 2');
  const [addrError, setAddrError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [secError, setSecError] = useState<string | null>(null);
  const [secBusy, setSecBusy] = useState(false);
  const [lanCheck, setLanCheck] = useState<LanCheckState>('idle');
  const [testedMasterLabel, setTestedMasterLabel] = useState<string | null>(null);
  const [pendingPair, setPendingPair] = useState<{
    baseUrl: string;
    requestId: string;
    pollSecret: string;
    matchCode: string;
    outletName?: string;
  } | null>(null);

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
      const res = await electron.lanDiscover();
      const list = res.ok && res.masters ? res.masters : [];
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
      setNameError(null);
      setPendingPair(null);
      setMode('secondary');
    }
  }

  function handleBackToChoose() {
    if (mode === 'master') {
      onCancelPairing();
    }
    setSecError(null);
    setAddrError(null);
    setNameError(null);
    setPendingPair(null);
    setLanCheck('idle');
    setMode('choose');
  }

  function handleStepClick(index: number) {
    if (index === 0 && (mode === 'master' || mode === 'secondary' || mode === 'secondary_waiting')) {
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

  async function handleTestMasterConnection() {
    const electron = window.rasavaElectron;
    if (!electron) return;
    setAddrError(null);
    setSecError(null);
    setTestedMasterLabel(null);
    const baseUrl = normalizeLanBaseUrl(masterAddr);
    if (!baseUrl) {
      setAddrError('Enter the Master Station IP address first.');
      return;
    }
    setLanCheck('checking');
    try {
      const res = await electron.lanHealth(baseUrl);
      if (res.ok && res.data) {
        const label = res.data.outlet_name
          ? `${res.data.outlet_name}${res.data.station_code ? ` (${res.data.station_code})` : ''}`
          : baseUrl;
        setTestedMasterLabel(label);
        setLanCheck('reachable');
      } else {
        setLanCheck('unreachable');
      }
    } finally {
      // handled above
    }
  }

  useEffect(() => {
    if (mode !== 'secondary_waiting' || !pendingPair) return;
    const electron = window.rasavaElectron;
    if (!electron) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void electron
        .lanPairPoll({
          baseUrl: pendingPair.baseUrl,
          requestId: pendingPair.requestId,
          pollSecret: pendingPair.pollSecret,
        })
        .then((res) => {
          if (cancelled) return;
          if (res.status === 'APPROVED' && res.secondaryTerminal) {
            setPendingPair(null);
            onSecondaryPaired(res.secondaryTerminal);
          } else if (res.status === 'REJECTED') {
            setPendingPair(null);
            setSecError('Pairing request was rejected on the Master Station.');
            setMode('secondary');
          } else if (res.status === 'EXPIRED') {
            setPendingPair(null);
            setSecError('Pairing request expired. Please send a new request.');
            setMode('secondary');
          }
        });
    }, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [mode, pendingPair, onSecondaryPaired]);

  async function handleConnectSecondary(e?: FormEvent) {
    e?.preventDefault();
    const electron = window.rasavaElectron;
    if (!electron) return;
    setSecError(null);
    setAddrError(null);
    setNameError(null);

    const baseUrl = normalizeLanBaseUrl(masterAddr);
    const trimmedName = deviceName.trim();
    let hasError = false;

    if (!baseUrl) {
      setAddrError('Select a Master Station or enter its IP address (e.g. 192.168.1.10).');
      hasError = true;
    }
    if (!trimmedName) {
      setNameError('Enter a name for this terminal.');
      hasError = true;
    }
    if (hasError) return;

    setSecBusy(true);
    try {
      const res = await electron.lanPairRequest({ baseUrl, deviceName: trimmedName });
      if (!res.ok || !res.data) {
        setLanCheck('unreachable');
        setSecError(res.error || `Could not reach ${baseUrl}. Check Wi-Fi and firewall port 47890.`);
        return;
      }
      setLanCheck('reachable');
      setPendingPair({
        baseUrl: res.baseUrl || baseUrl,
        requestId: res.data.request_id,
        pollSecret: res.data.poll_secret,
        matchCode: res.data.match_code,
        outletName: res.data.outlet_name,
      });
      setMode('secondary_waiting');
    } finally {
      setSecBusy(false);
    }
  }

  const steps =
    selectedKind === 'secondary' || mode === 'secondary' || mode === 'secondary_waiting'
      ? SECONDARY_STEPS
      : MASTER_STEPS;

  const activeStep = mode === 'choose' ? 0 : mode === 'secondary_waiting' ? 2 : 1;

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
            label="Request Pairing"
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
            Select your main billing PC on this Wi-Fi and approve this terminal from it.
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
              label="Terminal Name"
              description="Shown on the Master Station when approving this device."
              placeholder="Counter 2"
              value={deviceName}
              onChange={(v) => {
                setDeviceName(v);
                setNameError(null);
              }}
              status={nameError ? { type: 'error', message: nameError } : undefined}
              isRequired
              width="100%"
            />
          </FormLayout>
        </form>

        <Divider />

        <Collapsible
          defaultIsOpen={false}
          trigger={
            <Text weight="medium" color="secondary">
              How does pairing work?
            </Text>
          }
        >
          <List listStyle="decimal" density="compact" edge="flush">
            <ListItem label="Open Rasava Orbit on your main billing PC (Master Station) and sign in as a Manager." />
            <ListItem label="Select the Master Station above and click Request Pairing." />
            <ListItem label="Confirm the 4-digit match code on the Master Station and click Approve." />
            <ListItem label="Sign in with any staff account — permissions follow your role automatically." />
          </List>
        </Collapsible>
      </SetupShell>
    );
  }

  // Step 3B: Waiting for Tap-to-Approve on Master Station
  return (
    <SetupShell
      steps={[
        { label: 'Terminal role' },
        { label: 'Connect Wi-Fi', status: 'success' },
        { label: 'Approve' },
      ]}
      activeStep={2}
      footerStart={
        <Button
          label="Cancel"
          variant="ghost"
          onClick={() => {
            setPendingPair(null);
            setMode('secondary');
          }}
        />
      }
    >
      <Item
        align="center"
        density="compact"
        startContent={<Spinner size="md" />}
        label={
          <Heading level={2} weight="bold">
            Waiting for approval
          </Heading>
        }
        description={
          pendingPair?.outletName
            ? `Approve this terminal on ${pendingPair.outletName} (Master Station).`
            : 'Approve this terminal on the Master Station.'
        }
      />

      <Divider />

      <VStack gap={2} hAlign="center" width="100%">
        <Text color="secondary">Match code</Text>
        <Heading level={1} weight="bold">
          {pendingPair?.matchCode || '----'}
        </Heading>
        <Text type="supporting" color="secondary">
          Verify this code matches the prompt on the Master Station before approving.
        </Text>
      </VStack>
    </SetupShell>
  );
}
