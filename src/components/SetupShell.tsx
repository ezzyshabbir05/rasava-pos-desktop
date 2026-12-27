import type { ReactNode } from 'react';
import { Card } from '@astryxdesign/core/Card';
import { Center } from '@astryxdesign/core/Center';
import { HStack, Layout, LayoutContent, VStack } from '@astryxdesign/core/Layout';
import { Section } from '@astryxdesign/core/Section';
import { Step, Stepper } from '@astryxdesign/core/Stepper';
import { Text } from '@astryxdesign/core/Text';
import { LoginBackground } from './LoginBackground.tsx';
import { WindowTitleBar } from './WindowTitleBar.tsx';

export interface SetupStepItem {
  label: string;
  description?: string;
  status?: 'accent' | 'success' | 'warning' | 'error';
  isOptional?: boolean;
}

export function SetupShell({
  steps,
  activeStep,
  onStepClick,
  footerStart,
  footerEnd,
  footnote,
  maxWidth = 680,
  children,
}: {
  steps: ReadonlyArray<SetupStepItem>;
  activeStep: number;
  onStepClick?: (index: number) => void;
  footerStart?: ReactNode;
  footerEnd?: ReactNode;
  footnote?: string;
  maxWidth?: number;
  children: ReactNode;
}) {
  const hasFooter = Boolean(footerStart || footerEnd);

  return (
    <LoginBackground>
      <Layout
        height="fill"
        style={{ background: 'transparent' }}
        header={<WindowTitleBar surfaceMode="transparent" />}
        content={
          <LayoutContent padding={0} isScrollable>
            <Center axis="both" padding={6} minHeight="100%">
              <VStack gap={3} width="100%" maxWidth={maxWidth} hAlign="center">
                <Card padding={0} width="100%" elevation="low">
                  <Section variant="muted" paddingInline={6} paddingBlock={4} dividers={['bottom']}>
                    <Stepper
                      activeStep={activeStep}
                      orientation="horizontal"
                      indicatorPosition="on-track"
                      density="compact"
                      onStepClick={onStepClick}
                      label="Terminal setup progress"
                      horizontalOptions={{
                        minimumStepWidth: 112,
                        collapsedVariant: 'withLabel',
                      }}
                    >
                      {steps.map((s, idx) => (
                        <Step
                          key={s.label}
                          step={idx}
                          label={s.label}
                          description={s.description}
                          status={s.status}
                          indicator="number"
                          isOptional={s.isOptional}
                          isDisabled={idx > activeStep}
                        />
                      ))}
                    </Stepper>
                  </Section>

                  <Section variant="transparent" padding={6}>
                    <VStack gap={5} width="100%">
                      {children}
                    </VStack>
                  </Section>

                  {hasFooter && (
                    <Section variant="muted" paddingInline={6} paddingBlock={4} dividers={['top']}>
                      <HStack
                        justify={footerStart ? 'between' : 'end'}
                        vAlign="center"
                        gap={3}
                        width="100%"
                        wrap="wrap"
                      >
                        {footerStart && (
                          <HStack gap={2} vAlign="center">
                            {footerStart}
                          </HStack>
                        )}
                        {footerEnd && (
                          <HStack gap={2} vAlign="center">
                            {footerEnd}
                          </HStack>
                        )}
                      </HStack>
                    </Section>
                  )}
                </Card>

                {footnote && (
                  <Text type="supporting" color="secondary" justify="center">
                    {footnote}
                  </Text>
                )}
              </VStack>
            </Center>
          </LayoutContent>
        }
      />
    </LoginBackground>
  );
}
