import { useId, useState, type FormEvent } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { FormLayout } from '@astryxdesign/core/FormLayout';
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from '@astryxdesign/core/Layout';
import { TextInput } from '@astryxdesign/core/TextInput';
import type { PermissionCode } from '../../lib/permissions';

export interface ManagerApprovalResult {
  approvalToken: string;
  approverLabel: string;
}

export interface ManagerApprovalDialogProps {
  isOpen: boolean;
  title?: string;
  subtitle?: string;
  requiredPermission: PermissionCode;
  requestedAmountMinor?: number;
  requestedBps?: number;
  onClose: () => void;
  onApproved: (result: ManagerApprovalResult) => void;
}

export function ManagerApprovalDialog({
  isOpen,
  title = 'Manager Approval Required',
  subtitle = 'Enter an authorized Manager or Owner username and password to continue.',
  requiredPermission,
  requestedAmountMinor,
  requestedBps,
  onClose,
  onApproved,
}: ManagerApprovalDialogProps) {
  const electron = window.rasavaElectron;
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const formId = useId();

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!electron || !username.trim() || !password) return;
    setBusy(true);
    setError(null);
    try {
      const res = await electron.bridge<{
        approval_token: string;
        name: string;
        role_name: string;
      }>('/local/staff/verify-approval', {
        method: 'POST',
        body: {
          username: username.trim(),
          password,
          required_permission: requiredPermission,
          requested_amount_minor: requestedAmountMinor,
          requested_bps: requestedBps,
        },
      });
      if (!res.ok || !res.data?.approval_token) {
        setError(res.error?.message || 'Credentials not authorized for this action.');
        return;
      }
      setUsername('');
      setPassword('');
      onApproved({
        approvalToken: res.data.approval_token,
        approverLabel: `${res.data.name} (${res.data.role_name})`,
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog isOpen={isOpen} onOpenChange={(o) => !o && onClose()} purpose="form" width={400}>
      <Layout
        header={
          <DialogHeader
            title={title}
            subtitle={subtitle}
            onOpenChange={(o) => !o && onClose()}
          />
        }
        content={
          <LayoutContent>
            <form id={formId} onSubmit={handleSubmit}>
              <FormLayout>
                <VStack gap={3} width="100%">
                  {error && <Banner status="error" title="Authorization Denied" description={error} />}
                  <TextInput
                    label="Manager Username"
                    placeholder="e.g. owner"
                    value={username}
                    onChange={(v) => {
                      setUsername(v);
                      setError(null);
                    }}
                    width="100%"
                    isRequired
                  />
                  <TextInput
                    label="Manager Password"
                    type="password"
                    placeholder="Enter password"
                    value={password}
                    onChange={(v) => {
                      setPassword(v);
                      setError(null);
                    }}
                    width="100%"
                    isRequired
                  />
                </VStack>
              </FormLayout>
            </form>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack gap={2} hAlign="end">
              <Button label="Cancel" variant="secondary" onClick={onClose} />
              <Button
                label="Authorize"
                variant="primary"
                type="submit"
                form={formId}
                isLoading={busy}
                isDisabled={!username.trim() || !password}
              />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
