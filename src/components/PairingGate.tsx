import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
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
import { Clock, CloudOff } from './icons.tsx';
import type { DiscoveredMaster, PairingSessionInfo } from '../lib/bridge-types.ts';
import type { BridgeLifecycleState, SecondaryTerminalConfig } from '../vite-env.d.ts';
import { SetupShell, type SetupStepItem } from './SetupShell.tsx';

type TerminalKind = 'master' | 'secondary';
type SetupMode = 'choose' | 'master' | 'secondary' | 'secondary_waiting';
type LanCheckState = 'idle' | 'checking' | 'reachable' | 'soft_update' | 'incompatible' | 'unreachable';

const DEFAULT_MASTER_TTL_SECS = 300;
const DEFAULT_LAN_TTL_SECS = 120;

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
  { label: 'Approve' },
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

function computeSafeDurationSecs(expiresAtMs: number, fallbackSecs: number): number {
  if (!Number.isFinite(expiresAtMs)) return fallbackSecs;
  const delta = Math.round((expiresAtMs - Date.now()) / 1000);
  // Protect against large local PC clock skew immediately expiring a fresh code.
  if (delta <= 15 || delta > 3600) return fallbackSecs;
  return delta;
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

  // Clock-skew-safe monotonic countdown for Master pairing code.
  const [masterTimer, setMasterTimer] = useState<{
    code: string;
    startedAtMs: number;
    totalSecs: number;
  } | null>(null);
  const expiredNotifiedRef = useRef<string>('');

  // Secondary LAN setup state
  const [masterAddr, setMasterAddr] = useState('');
  const [deviceName, setDeviceName] = useState('Counter 2');
  const [addrError, setAddrError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [secError, setSecError] = useState<string | null>(null);
  const [secBusy, setSecBusy] = useState(false);
  const [lanCheck, setLanCheck] = useState<LanCheckState>('idle');
  const [lanCheckMessage, setLanCheckMessage] = useState<string | null>(null);
  const [testedMasterLabel, setTestedMasterLabel] = useState<string | null>(null);
  const [secPollWarning, setSecPollWarning] = useState<string | null>(null);

  const [pendingPair, setPendingPair] = useState<{
    baseUrl: string;
    requestId: string;
    pollSecret: string;
    matchCode: string;
    outletName?: string;
    startedAtMs: number;
    totalSecs: number;
  } | null>(null);

  // mDNS discovery state for Secondary Terminal setup
  const [scanBusy, setScanBusy] = useState(false);
  const [hasScanned, setHasScanned] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredMaster[]>([]);
  const [selectedMasterUrl, setSelectedMasterUrl] = useState<string | null>(null);
  const [manualIpOpen, setManualIpOpen] = useState(false);

  const scanSeqRef = useRef(0);
  const healthSeqRef = useRef(0);
  const isBridgeReady = bridgeState === 'ready';

  const verifyMasterHealth = useCallback(async (rawUrl: string) => {
    const electron = window.rasavaElectron;
    if (!electron) return;
    const baseUrl = normalizeLanBaseUrl(rawUrl);
    if (!baseUrl) {
      setAddrError('Enter the Host Terminal IP address first.');
      return;
    }
    const seq = ++healthSeqRef.current;
    setAddrError(null);
    setSecError(null);
    setLanCheckMessage(null);
    setTestedMasterLabel(null);
    setLanCheck('checking');
    try {
      const res = await electron.lanHealth(baseUrl);
      if (seq !== healthSeqRef.current) return;
      if (!res.ok || !res.data) {
        setLanCheck('unreachable');
        setLanCheckMessage(
          res.error ||
            'Not reachable — keep both devices on the same Wi-Fi (avoid Guest Wi-Fi / AP isolation) and confirm the Host Terminal is open.',
        );
        return;
      }
      const label = res.data.outlet_name
        ? `${res.data.outlet_name}${res.data.station_code ? ` (${res.data.station_code})` : ''}`
        : baseUrl;
      setTestedMasterLabel(label);
      if (res.compat === 'UPGRADE_REQUIRED') {
        setLanCheck('incompatible');
        setLanCheckMessage(
          `Update this Node Terminal before pairing with ${label}${res.data.app_version ? ` (Host v${res.data.app_version})` : ''}.`,
        );
      } else if (res.compat === 'HOST_TOO_OLD') {
        setLanCheck('incompatible');
        setLanCheckMessage(
          `The Host Terminal (${label}) is running an older version. Update the Host Terminal first.`,
        );
      } else if (res.compat === 'SOFT_UPDATE') {
        setLanCheck('soft_update');
        setLanCheckMessage(
          `Verified ${label}, though a newer version of Rasava Orbit is recommended.`,
        );
      } else {
        setLanCheck('reachable');
        setLanCheckMessage(null);
      }
    } catch {
      if (seq !== healthSeqRef.current) return;
      setLanCheck('unreachable');
      setLanCheckMessage('Could not check Host Terminal reachability. Verify Wi-Fi and try again.');
    }
  }, []);

  const scanForMasters = useCallback(async () => {
    const electron = window.rasavaElectron;
    const seq = ++scanSeqRef.current;
    if (!electron) {
      setHasScanned(true);
      setManualIpOpen(true);
      return;
    }
    setScanBusy(true);
    setSecError(null);
    try {
      const res = await electron.lanDiscover();
      if (seq !== scanSeqRef.current) return;
      const list = res.ok && res.masters ? res.masters : [];
      setDiscovered(list);
      setHasScanned(true);
      if (list.length === 1 && !selectedMasterUrl && !masterAddr) {
        const only = list[0];
        setSelectedMasterUrl(only.base_url);
        setMasterAddr(`${only.ip}:${only.port}`);
        void verifyMasterHealth(only.base_url);
      } else if (list.length === 0) {
        setManualIpOpen(true);
      }
    } catch {
      if (seq !== scanSeqRef.current) return;
      setHasScanned(true);
      setManualIpOpen(true);
      setSecError('Wi-Fi discovery failed. Enter the Host Terminal IP address manually below.');
    } finally {
      if (seq === scanSeqRef.current) setScanBusy(false);
    }
  }, [masterAddr, selectedMasterUrl, verifyMasterHealth]);

  useEffect(() => {
    if (mode === 'secondary' && !hasScanned && !scanBusy) {
      void scanForMasters();
    }
  }, [mode, hasScanned, scanBusy, scanForMasters]);

  // Synchronize monotonic master pairing countdown without mutating refs during render.
  useEffect(() => {
    if (!session) {
      setMasterTimer(null);
      expiredNotifiedRef.current = '';
      return;
    }
    setMasterTimer((prev) => {
      if (prev && prev.code === session.user_code) return prev;
      const expiresAtMs = new Date(session.expires_at).getTime();
      return {
        code: session.user_code,
        startedAtMs: Date.now(),
        totalSecs: computeSafeDurationSecs(expiresAtMs, DEFAULT_MASTER_TTL_SECS),
      };
    });
    setNowMs(Date.now());
  }, [session]);

  const masterRemainingSecs =
    session && masterTimer && masterTimer.code === session.user_code
      ? Math.max(0, masterTimer.totalSecs - Math.floor((nowMs - masterTimer.startedAtMs) / 1000))
      : session
        ? DEFAULT_MASTER_TTL_SECS
        : 0;
  const masterTotalSecs =
    masterTimer && session && masterTimer.code === session.user_code
      ? masterTimer.totalSecs
      : DEFAULT_MASTER_TTL_SECS;
  const isMasterExpired = Boolean(session && masterTimer?.code === session.user_code && masterRemainingSecs === 0);

  useEffect(() => {
    if (mode !== 'master' || !session || isMasterExpired) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [mode, session, isMasterExpired]);

  useEffect(() => {
    if (mode !== 'master' || !session || !isMasterExpired) return;
    if (expiredNotifiedRef.current === session.user_code) return;
    expiredNotifiedRef.current = session.user_code;
    onPairingExpired();
  }, [mode, session, isMasterExpired, onPairingExpired]);

  // Monotonic countdown for Secondary LAN pairing approval wait.
  const secRemainingSecs = pendingPair
    ? Math.max(0, pendingPair.totalSecs - Math.floor((nowMs - pendingPair.startedAtMs) / 1000))
    : 0;
  const isSecExpired = Boolean(pendingPair && secRemainingSecs === 0);

  useEffect(() => {
    if (mode !== 'secondary_waiting' || !pendingPair) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [mode, pendingPair]);

  useEffect(() => {
    if (mode !== 'secondary_waiting' || !pendingPair || !isSecExpired) return;
    setPendingPair(null);
    setSecPollWarning(null);
    setSecError('Pairing request expired before it was approved on the Host Terminal. Send a new request to try again.');
    setMode('secondary');
  }, [mode, pendingPair, isSecExpired]);

  // Poll Host Terminal for tap-to-approve status.
  useEffect(() => {
    if (mode !== 'secondary_waiting' || !pendingPair) return;
    const electron = window.rasavaElectron;
    if (!electron) return;
    let cancelled = false;
    let inFlight = false;

    const timer = window.setInterval(() => {
      if (inFlight || cancelled) return;
      inFlight = true;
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
            setSecPollWarning(null);
            onSecondaryPaired(res.secondaryTerminal);
            return;
          }
          if (res.status === 'REJECTED') {
            setPendingPair(null);
            setSecPollWarning(null);
            setSecError('Link request was declined on the Host Terminal.');
            setMode('secondary');
            return;
          }
          if (res.status === 'EXPIRED') {
            setPendingPair(null);
            setSecPollWarning(null);
            setSecError('Pairing request expired. Please send a new request.');
            setMode('secondary');
            return;
          }
          if (res.status === 'UPGRADE_REQUIRED') {
            setPendingPair(null);
            setSecPollWarning(null);
            setSecError(res.error || 'Update this Node Terminal before pairing with the Host Terminal.');
            setMode('secondary');
            return;
          }
          if (res.status === 'NETWORK_ERROR' || res.status === 'ERROR' || res.status === 'RATE_LIMITED') {
            setSecPollWarning(res.error || 'Waiting to reconnect to the Host Terminal…');
            return;
          }
          setSecPollWarning(null);
          if (typeof res.expires_at === 'number') {
            const nextTotal = Math.max(
              1,
              Math.round(res.expires_at - Math.floor(pendingPair.startedAtMs / 1000)),
            );
            if (nextTotal > 0 && nextTotal <= 600 && Math.abs(nextTotal - pendingPair.totalSecs) > 5) {
              setPendingPair((prev) => (prev ? { ...prev, totalSecs: nextTotal } : prev));
            }
          }
        })
        .catch(() => {
          if (!cancelled) {
            setSecPollWarning('Could not reach the Host Terminal. Retrying automatically…');
          }
        })
        .finally(() => {
          inFlight = false;
        });
    }, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [mode, pendingPair, onSecondaryPaired]);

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
      setSecPollWarning(null);
      setPendingPair(null);
      setMode('secondary');
    }
  }

  function handleBackToChoose() {
    scanSeqRef.current += 1;
    healthSeqRef.current += 1;
    if (mode === 'master') {
      onCancelPairing();
    }
    setScanBusy(false);
    setHasScanned(false);
    setDiscovered([]);
    setSelectedMasterUrl(null);
    setManualIpOpen(false);
    setSecError(null);
    setSecPollWarning(null);
    setAddrError(null);
    setNameError(null);
    setPendingPair(null);
    setLanCheck('idle');
    setLanCheckMessage(null);
    setTestedMasterLabel(null);
    setMode('choose');
  }

  function handleStepClick(index: number) {
    if (index === 0 && (mode === 'master' || mode === 'secondary' || mode === 'secondary_waiting')) {
      handleBackToChoose();
    } else if (index === 1 && mode === 'secondary_waiting') {
      setPendingPair(null);
      setSecPollWarning(null);
      setMode('secondary');
    }
  }

  function handleMasterAddrChange(raw: string) {
    healthSeqRef.current += 1;
    setMasterAddr(raw.trim());
    setAddrError(null);
    setSecError(null);
    setLanCheck('idle');
    setLanCheckMessage(null);
    setTestedMasterLabel(null);
    setSelectedMasterUrl(null);
  }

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
      setAddrError('Select a Host Terminal or enter its IP address (e.g. 192.168.1.10).');
      hasError = true;
    }
    if (!trimmedName) {
      setNameError('Enter a name for this terminal.');
      hasError = true;
    }
    if (lanCheck === 'incompatible') {
      setSecError(lanCheckMessage || 'App versions between this terminal and the Host Terminal are incompatible.');
      return;
    }
    if (hasError) return;

    setSecBusy(true);
    try {
      const res = await electron.lanPairRequest({ baseUrl, deviceName: trimmedName });
      if (!res.ok || !res.data) {
        if (res.status === 426) {
          setLanCheck('incompatible');
        } else {
          setLanCheck('unreachable');
        }
        setSecError(res.error || `Could not reach ${baseUrl}. Check Wi-Fi and firewall port 47890.`);
        return;
      }
      setLanCheck('reachable');
      const now = Date.now();
      const serverExpiresMs =
        typeof res.data.expires_at === 'number' ? res.data.expires_at * 1000 : NaN;
      setPendingPair({
        baseUrl: res.baseUrl || baseUrl,
        requestId: res.data.request_id,
        pollSecret: res.data.poll_secret,
        matchCode: res.data.match_code,
        outletName: res.data.outlet_name,
        startedAtMs: now,
        totalSecs: computeSafeDurationSecs(serverExpiresMs, DEFAULT_LAN_TTL_SECS),
      });
      setSecPollWarning(null);
      setMode('secondary_waiting');
    } catch {
      setLanCheck('unreachable');
      setSecError(`Could not reach ${baseUrl}. Check Wi-Fi and confirm the Host Terminal is open.`);
    } finally {
      setSecBusy(false);
    }
  }

  const steps =
    selectedKind === 'secondary' || mode === 'secondary' || mode === 'secondary_waiting'
      ? SECONDARY_STEPS
      : MASTER_STEPS;

  const activeStep = mode === 'choose' ? 0 : mode === 'secondary_waiting' ? 2 : 1;

  const bridgeBanner = !isBridgeReady ? (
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
  ) : null;

  // Step 1: Role Selection
  if (mode === 'choose') {
    return (
      <SetupShell
        steps={steps}
        activeStep={0}
        footnote="One Host Terminal per outlet · Unlimited Node Terminals on local Wi-Fi"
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

        {bridgeBanner}

        <SelectableCardGroup
          label="Terminal role"
          isLabelHidden
          orientation="vertical"
          value={selectedKind}
          onChange={(v) => setSelectedKind(v as TerminalKind)}
        >
          <SelectableCard
            value="master"
            label="Host Terminal"
            padding={4}
            width="100%"
            renderIndicator={(props) => <RadioIndicator {...props} />}
          >
            <Item
              align="first-line"
              density="compact"
              descriptionLines={2}
              label={<Text weight="semibold">Host Terminal</Text>}
              description="Main counter PC. Links once to Rasava Meridian, keeps the offline database, and hosts Node Terminals over Wi-Fi."
            />
          </SelectableCard>

          <SelectableCard
            value="secondary"
            label="Node Terminal"
            padding={4}
            width="100%"
            renderIndicator={(props) => <RadioIndicator {...props} />}
          >
            <Item
              align="first-line"
              density="compact"
              descriptionLines={2}
              label={<Text weight="semibold">Node Terminal</Text>}
              description="Connects over shop Wi-Fi to an existing Host Terminal. Permissions follow each crew member's role."
            />
          </SelectableCard>
        </SelectableCardGroup>
      </SetupShell>
    );
  }

  // Step 2A: Master Station Cloud Link
  if (mode === 'master') {
    const isLowTime = masterRemainingSecs <= 60;

    return (
      <SetupShell
        steps={steps}
        activeStep={activeStep}
        onStepClick={handleStepClick}
        footerStart={
          <Button label="Back" variant="ghost" onClick={handleBackToChoose} />
        }
      >
        <VStack gap={1} width="100%">
          <Heading level={2} weight="bold">
            Link this billing PC
          </Heading>
          <Text color="secondary">
            Enter this one-time code in Rasava Meridian to connect this computer to your outlet.
          </Text>
        </VStack>

        {bridgeBanner}

        {pairBusy && !session ? (
          <Center paddingBlock={8} width="100%">
            <VStack gap={3} hAlign="center">
              <Spinner size="lg" />
              <VStack gap={0.5} hAlign="center">
                <Text weight="medium">Creating one-time link code…</Text>
                <Text type="supporting" color="secondary">
                  Connecting securely to Rasava Meridian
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
                'Unable to reach Rasava Meridian right now. Check your internet connection and try again.'
              }
              actions={
                <Button
                  label="Try Again"
                  variant="primary"
                  isLoading={pairBusy}
                  isDisabled={!isBridgeReady}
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
                <ListItem label="If your outlet already has a Host Terminal, choose Back and select Node Terminal." />
              </List>
            </Collapsible>
          </VStack>
        ) : isMasterExpired ? (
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
                isDisabled={!isBridgeReady}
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
                value={session.user_code}
                width="100%"
              />
              <Button
                label={copiedCode ? 'Copied' : 'Copy Code'}
                variant="primary"
                onClick={() => void copyText(session.user_code, 'code')}
              />
            </InputGroup>

            <List listStyle="decimal" density="compact" edge="flush">
              <ListItem
                align="first-line"
                label={
                  <Text>
                    Open{' '}
                    <Link href={session.verify_url} isExternalLink>
                      {getShortVerifyHost(session.verify_url)}
                    </Link>{' '}
                    and go to Terminal Fleet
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
                    {pollError ? 'Reconnecting to Rasava Meridian…' : 'Waiting for approval'}
                  </Text>
                </HStack>
                <Text type="supporting" color="secondary" hasTabularNumbers>
                  Expires in {formatCountdown(masterRemainingSecs)}
                </Text>
              </HStack>
              <ProgressBar
                label="Link code time remaining"
                isLabelHidden
                value={masterRemainingSecs}
                max={masterTotalSecs}
                variant={isLowTime ? 'warning' : 'accent'}
              />
            </VStack>

            <Divider />

            <MetadataList columns="single" label={{ position: 'start', width: 140 }}>
              {session.hostname && (
                <MetadataListItem label="Computer name">
                  <Code>{session.hostname}</Code>
                </MetadataListItem>
              )}
              <MetadataListItem label="Approval link">
                <InputGroup label="Approval link" isLabelHidden size="sm">
                  <TextInput
                    label="Approval link"
                    isLabelHidden
                    isReadOnly
                    value={session.verify_url}
                    width="100%"
                  />
                  <Button
                    label={copiedUrl ? 'Copied' : 'Copy'}
                    variant="secondary"
                    onClick={() => void copyText(session.verify_url, 'url')}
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
      : lanCheck === 'incompatible'
        ? { type: 'error' as const, message: lanCheckMessage || 'Incompatible app version.' }
        : lanCheck === 'soft_update'
          ? { type: 'warning' as const, message: lanCheckMessage || 'An update is recommended.' }
          : lanCheck === 'reachable'
            ? {
                type: 'success' as const,
                message: testedMasterLabel
                  ? `Verified Host Terminal: ${testedMasterLabel}`
                  : `Host Terminal reachable at ${normalizeLanBaseUrl(masterAddr)}`,
              }
            : lanCheck === 'unreachable'
              ? {
                  type: 'warning' as const,
                  message:
                    lanCheckMessage ||
                    'Not reachable — keep both devices on the same Wi-Fi (avoid Guest Wi-Fi / AP isolation) and confirm the Host Terminal is open.',
                }
              : undefined;

    return (
      <SetupShell
        steps={steps}
        activeStep={1}
        onStepClick={handleStepClick}
        footnote="No internet required · Devices communicate directly over shop Wi-Fi"
        footerStart={
          <Button label="Back" variant="ghost" onClick={handleBackToChoose} />
        }
        footerEnd={
          <Button
            type="submit"
            form="secondary-connect-form"
            label="Request Pairing"
            variant="primary"
            isLoading={secBusy}
            isDisabled={!isBridgeReady || lanCheck === 'incompatible'}
          />
        }
      >
        <VStack gap={1} width="100%">
          <Heading level={2} weight="bold">
            Connect to Host Terminal
          </Heading>
          <Text color="secondary">
            Select your main billing PC on this Wi-Fi and approve this terminal from it.
          </Text>
        </VStack>

        {bridgeBanner}

        {secError && (
          <Banner status="error" container="card" title="Could not connect" description={secError} />
        )}

        {!manualIpOpen && (lanCheck === 'incompatible' || lanCheck === 'soft_update' || lanCheck === 'unreachable') && lanCheckMessage && (
          <Banner
            status={lanCheck === 'incompatible' ? 'error' : 'warning'}
            container="card"
            title={
              lanCheck === 'incompatible'
                ? 'Version mismatch'
                : lanCheck === 'soft_update'
                  ? 'Update recommended'
                  : 'Host unreachable'
            }
            description={lanCheckMessage}
          />
        )}

        <VStack width="100%">
          <form
            id="secondary-connect-form"
            onSubmit={(e) => void handleConnectSecondary(e)}
            noValidate
          >
            <FormLayout direction="vertical">
              <VStack gap={2} width="100%">
                <HStack justify="between" vAlign="center" width="100%" gap={2}>
                  <Text type="label" weight="semibold">
                    Host Terminals on this Wi-Fi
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
                    <Text color="secondary">Searching for Host Terminal over local Wi-Fi…</Text>
                  </HStack>
                ) : discovered.length > 0 ? (
                  <SelectableCardGroup
                    label="Discovered Host Terminals"
                    isLabelHidden
                    orientation="vertical"
                    value={selectedMasterUrl}
                    onChange={(url) => {
                      const match = discovered.find((m) => m.base_url === url);
                      if (!match) return;
                      setSelectedMasterUrl(match.base_url);
                      setMasterAddr(`${match.ip}:${match.port}`);
                      void verifyMasterHealth(match.base_url);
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
                              {m.version ? ` · v${m.version}` : ''}
                            </Text>
                          }
                        />
                      </SelectableCard>
                    ))}
                  </SelectableCardGroup>
                ) : hasScanned ? (
                  <Text color="secondary">
                    No Host Terminal found automatically. Enter its IP address below.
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
                  label="Host Terminal IP Address"
                  description="Enter the IP address shown on your Host Terminal (e.g. 192.168.1.10)."
                  isRequired
                  status={ipStatus}
                >
                  <TextInput
                    label="Host Terminal IP Address"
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
                    onClick={() => void verifyMasterHealth(masterAddr)}
                  />
                </InputGroup>
              )}

              <TextInput
                label="Terminal Name"
                description="Shown on the Host Terminal when approving this Node Terminal."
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
        </VStack>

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
            <ListItem label="Open Rasava Orbit on your Host Terminal and sign in as a Manager." />
            <ListItem label="Select the Host Terminal above and click Request Pairing." />
            <ListItem label="Confirm the 4-digit match code on the Host Terminal and click Approve." />
            <ListItem label="Sign in with any crew member login — permissions follow your role automatically." />
          </List>
        </Collapsible>
      </SetupShell>
    );
  }

  // Step 3B: Waiting for Tap-to-Approve on Master Station
  const secTotalSecs = pendingPair?.totalSecs || DEFAULT_LAN_TTL_SECS;
  const isSecLowTime = secRemainingSecs <= 30;

  return (
    <SetupShell
      steps={[
        { label: 'Terminal role' },
        { label: 'Connect Wi-Fi', status: 'success' },
        { label: 'Approve' },
      ]}
      activeStep={2}
      onStepClick={handleStepClick}
      footerStart={
        <Button
          label="Cancel"
          variant="ghost"
          onClick={() => {
            setPendingPair(null);
            setSecPollWarning(null);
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
            ? `Approve this Node Terminal on ${pendingPair.outletName} (Host Terminal).`
            : 'Approve this Node Terminal on the Host Terminal.'
        }
      />

      {secPollWarning && (
        <Banner
          status="warning"
          container="card"
          title="Connection interrupted"
          description={secPollWarning}
        />
      )}

      <Divider />

      <VStack gap={2} hAlign="center" width="100%">
        <Text color="secondary">Match code</Text>
        <Heading level={1} weight="bold">
          {pendingPair?.matchCode || '----'}
        </Heading>
        <Text type="supporting" color="secondary" justify="center">
          Enter this 4-digit code in the approval prompt on the Host Terminal (or in Terminal Setup → Connected Terminals).
        </Text>
      </VStack>

      <Divider />

      <VStack gap={2} width="100%">
        <HStack justify="between" vAlign="center" width="100%" wrap="wrap" gap={2}>
          <Text type="supporting" color="secondary">
            {deviceName.trim() || 'Node Terminal'} → {pendingPair?.baseUrl}
          </Text>
          <Text type="supporting" color="secondary" hasTabularNumbers>
            Expires in {formatCountdown(secRemainingSecs)}
          </Text>
        </HStack>
        <ProgressBar
          label="Approval request time remaining"
          isLabelHidden
          value={secRemainingSecs}
          max={secTotalSecs}
          variant={isSecLowTime ? 'warning' : 'accent'}
        />
      </VStack>
    </SetupShell>
  );
}
