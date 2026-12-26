import { useState, type FormEvent } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from '@astryxdesign/core/Layout';
import { TextInput } from '@astryxdesign/core/TextInput';

export interface ManagerPinDialogProps {
  isOpen: boolean;
  title?: string;
  subtitle?: string;
  requiredPermission?: string;
  onClose: () => void;
  onApproved: (approverName: string) => void;
}

export function ManagerPinDialog({
  isOpen,
  title = 'Manager PIN Required',
  subtitle = 'Enter an authorized Manager or Owner Quick PIN to continue.',
  requiredPermission,
  onClose,
  onApproved,
}: ManagerPinDialogProps) {
  const electron = window.rasavaElectron;
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!electron || pin.trim().length < 4) return;
    setBusy(true);
    setError(null);
    try {
      const res = await electron.bridge<{ name: string; role_name: string }>('/local/staff/pin-verify', {
        method: 'POST',
        body: { pin: pin.trim(), required_permission: requiredPermission },
      });
      if (!res.ok || !res.data) {
        setError(res.error?.message || 'PIN not authorized for this action.');
        return;
      }
      setPin('');
      onApproved(`${res.data.name} (${res.data.role_name})`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog isOpen={isOpen} onOpenChange={(o) => !o && onClose()} purpose="form" width={380}>
      <form onSubmit={handleSubmit}>
        <Layout height="auto">
          <DialogHeader title={title} subtitle={subtitle} onOpenChange={(o) => !o && onClose()} hasDivider />
          <LayoutContent padding={4}>
            <VStack gap={3}>
              {error && <Banner status="error" title="Authorization Denied" description={error} />}
              <TextInput
                label="Manager Quick PIN"
                type="password"
                placeholder="4–6 digit PIN"
                value={pin}
                onChange={(v) => {
                  setPin(v.replace(/\D+/g, '').slice(0, 6));
                  setError(null);
                }}
                width="100%"
              />
            </VStack>
          </LayoutContent>
          <LayoutFooter padding={4} hasDivider>
            <HStack justify="end" gap={2} width="100%">
              <Button label="Cancel" variant="ghost" size="sm" onClick={onClose} />
              <Button
                label="Authorize"
                variant="primary"
                size="sm"
                type="submit"
                isLoading={busy}
                isDisabled={pin.trim().length < 4}
              />
            </HStack>
          </LayoutFooter>
        </Layout>
      </form>
    </Dialog>
  );
}
