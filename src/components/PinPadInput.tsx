import { useEffect } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Grid } from '@astryxdesign/core/Grid';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Heading, Text } from '@astryxdesign/core/Text';

const PIN_LENGTH = 6;
const DIGITS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

/**
 * Strictly 6-digit numeric touchscreen PIN pad with full physical keyboard support.
 * Built purely with Astryx components and tokens.
 */
export function PinPadInput({
  value,
  onChange,
  onComplete,
  isDisabled = false,
  isKeyboardActive = true,
  label = 'Enter 6-digit PIN',
}: {
  value: string;
  onChange: (next: string) => void;
  onComplete?: (pin: string) => void;
  isDisabled?: boolean;
  isKeyboardActive?: boolean;
  label?: string;
}) {
  function pushDigit(d: string) {
    if (isDisabled || value.length >= PIN_LENGTH) return;
    const next = (value + d).slice(0, PIN_LENGTH);
    onChange(next);
    if (next.length === PIN_LENGTH) onComplete?.(next);
  }

  function backspace() {
    if (isDisabled || value.length === 0) return;
    onChange(value.slice(0, -1));
  }

  function clear() {
    if (isDisabled || value.length === 0) return;
    onChange('');
  }

  useEffect(() => {
    if (!isKeyboardActive || isDisabled) return;
    function onKeyDown(e: KeyboardEvent) {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (/^[0-9]$/.test(e.key)) {
        e.preventDefault();
        pushDigit(e.key);
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        backspace();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        clear();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  return (
    <VStack gap={3} width="100%" hAlign="center">
      <Text type="label" color="secondary">
        {label}
      </Text>

      <HStack gap={2} justify="center" vAlign="center" aria-label={`PIN entered: ${value.length} of ${PIN_LENGTH} digits`}>
        {Array.from({ length: PIN_LENGTH }).map((_, idx) => {
          const filled = idx < value.length;
          return (
            <Card
              key={idx}
              padding={2}
              variant={filled ? 'default' : 'muted'}
              elevation="none"
            >
              <Heading level={3} weight="bold">
                {filled ? '●' : '○'}
              </Heading>
            </Card>
          );
        })}
      </HStack>

      <Grid columns={3} gap={2} width="100%">
        {DIGITS.map((d) => (
          <Button
            key={d}
            type="button"
            label={d}
            size="lg"
            variant="secondary"
            width="100%"
            isDisabled={isDisabled}
            onClick={() => pushDigit(d)}
          />
        ))}
        <Button
          type="button"
          label="Clear"
          size="lg"
          variant="ghost"
          width="100%"
          isDisabled={isDisabled || value.length === 0}
          onClick={clear}
        />
        <Button
          type="button"
          label="0"
          size="lg"
          variant="secondary"
          width="100%"
          isDisabled={isDisabled}
          onClick={() => pushDigit('0')}
        />
        <Button
          type="button"
          label="⌫"
          size="lg"
          variant="ghost"
          width="100%"
          isDisabled={isDisabled || value.length === 0}
          onClick={backspace}
        />
      </Grid>
    </VStack>
  );
}
