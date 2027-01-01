import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, StackItem } from '@astryxdesign/core/Layout';
import { Section } from '@astryxdesign/core/Section';
import { Heading } from '@astryxdesign/core/Text';
import { ArrowLeft } from './icons.tsx';

export interface WorkspaceHeaderProps {
  title?: string;
  onBack?: () => void;
  backLabel?: string;
}

export function WorkspaceHeader({ title, onBack, backLabel = 'Back' }: WorkspaceHeaderProps) {
  return (
    <Section variant="transparent" paddingInline={4} paddingBlock={0} height={48} dividers={['bottom']}>
      <HStack justify="between" vAlign="center" width="100%" height="100%" gap={2}>
        <StackItem size="fill">
          <HStack justify="start" vAlign="center" width="100%">
            {onBack && (
              <Button
                label={backLabel}
                size="sm"
                variant="secondary"
                icon={<Icon icon={ArrowLeft} size="sm" />}
                onClick={onBack}
              />
            )}
          </HStack>
        </StackItem>

        {title && (
          <Heading level={4} weight="semibold" justify="center" maxLines={1}>
            {title}
          </Heading>
        )}

        <StackItem size="fill">
          <HStack justify="end" vAlign="center" width="100%" />
        </StackItem>
      </HStack>
    </Section>
  );
}
