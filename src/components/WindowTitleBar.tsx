import { useEffect, useState } from 'react';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { HStack, StackItem } from '@astryxdesign/core/Layout';
import { NavIcon } from '@astryxdesign/core/NavIcon';
import { Section } from '@astryxdesign/core/Section';
import { Heading } from '@astryxdesign/core/Text';
import { Copy, Minus, RefreshCw, Square, X } from './icons.tsx';
import { RasavaLogo } from '../icons.tsx';

export interface WindowTitleBarProps {
  surfaceMode?: 'transparent' | 'section';
  pageTitle?: string;
  onSync?: () => void;
  syncBusy?: boolean;
}

export function WindowTitleBar({
  surfaceMode = 'transparent',
  pageTitle,
  onSync,
  syncBusy = false,
}: WindowTitleBarProps) {
  const bridge = typeof window !== 'undefined' ? window.rasavaElectron : undefined;
  const [isMaximized, setIsMaximized] = useState(false);
  const [isFullScreen, setIsFullScreen] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    void bridge.getWindowState().then((st) => {
      setIsMaximized(st.isMaximized);
      setIsFullScreen(st.isFullScreen);
    });
    return bridge.onWindowStateChanged((st) => {
      setIsMaximized(st.isMaximized);
      setIsFullScreen(st.isFullScreen);
    });
  }, [bridge]);

  if (!bridge) return null;

  return (
    <Section
      variant={surfaceMode}
      paddingInline={3}
      paddingBlock={0}
      height={48}
      dividers={surfaceMode === 'section' ? ['bottom'] : undefined}
      className={isFullScreen ? undefined : 'rasava-titlebar-drag'}
      aria-label="Window titlebar"
    >
      <HStack justify="between" vAlign="center" width="100%" height="100%" gap={2}>
        <StackItem size="fill">
          <HStack gap={2} vAlign="center" justify="start" width="100%">
            <NavIcon icon={<Icon icon={RasavaLogo} size="sm" />} />
            <Heading level={4} weight="semibold" maxLines={1}>
              Rasava Orbit
            </Heading>
          </HStack>
        </StackItem>

        {pageTitle && (
          <Heading level={4} weight="semibold" justify="center" maxLines={1}>
            {pageTitle}
          </Heading>
        )}

        <StackItem size="fill">
          <HStack gap={0.5} vAlign="center" justify="end" width="100%" className="rasava-titlebar-no-drag">
            {onSync && (
              <IconButton
                icon={<Icon icon={RefreshCw} size="sm" />}
                label="Sync now"
                tooltip="Sync now"
                variant="ghost"
                size="sm"
                isLoading={syncBusy}
                onClick={onSync}
              />
            )}
            {!isFullScreen && (
              <>
                <IconButton
                  icon={<Icon icon={Minus} size="xsm" />}
                  label="Minimize window"
                  variant="ghost"
                  size="sm"
                  onClick={() => void bridge.minimizeWindow()}
                />
                <IconButton
                  icon={<Icon icon={isMaximized ? Copy : Square} size="xsm" />}
                  label={isMaximized ? 'Restore window' : 'Maximize window'}
                  variant="ghost"
                  size="sm"
                  onClick={() => void bridge.toggleMaximizeWindow()}
                />
                <IconButton
                  icon={<Icon icon={X} size="xsm" />}
                  label="Close window"
                  variant="ghost"
                  size="sm"
                  className="rasava-win-close-btn"
                  onClick={() => void bridge.closeWindow()}
                />
              </>
            )}
          </HStack>
        </StackItem>
      </HStack>
    </Section>
  );
}
