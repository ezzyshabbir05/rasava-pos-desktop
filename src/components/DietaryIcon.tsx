import { Icon } from '@astryxdesign/core/Icon';
import type { SVGProps } from 'react';

export interface DietaryIconProps {
  type?: string | null;
  size?: 'xsm' | 'sm' | 'md' | 'lg';
  title?: string;
}

export const DIETARY_COLORS = {
  veg: '#16a34a',
  'non-veg': '#b91c1c',
  egg: '#d97706',
} as const;

export function normalizeDietaryType(raw?: string | null): 'veg' | 'non-veg' | 'egg' {
  const norm = (raw ?? '').trim().toLowerCase().replaceAll('_', '-');
  if (norm === 'non-veg' || norm === 'nonveg' || norm === 'nv') return 'non-veg';
  if (norm === 'egg' || norm === 'eggetarian') return 'egg';
  return 'veg';
}

function VegMark(props: SVGProps<SVGSVGElement>) {
  const color = DIETARY_COLORS.veg;
  return (
    <svg viewBox="0 0 24 24" shapeRendering="geometricPrecision" {...props}>
      <rect x="2" y="2" width="20" height="20" rx="3.5" ry="3.5" fill="none" stroke={color} strokeWidth="2" />
      <circle cx="12" cy="12" r="5.5" fill={color} />
    </svg>
  );
}

function NonVegMark(props: SVGProps<SVGSVGElement>) {
  const color = DIETARY_COLORS['non-veg'];
  return (
    <svg viewBox="0 0 24 24" shapeRendering="geometricPrecision" {...props}>
      <rect x="2" y="2" width="20" height="20" rx="3.5" ry="3.5" fill="none" stroke={color} strokeWidth="2" />
      <polygon points="12,6.5 17.5,17.5 6.5,17.5" fill={color} stroke={color} strokeWidth="0.8" strokeLinejoin="round" />
    </svg>
  );
}

function EggMark(props: SVGProps<SVGSVGElement>) {
  const color = DIETARY_COLORS.egg;
  return (
    <svg viewBox="0 0 24 24" shapeRendering="geometricPrecision" {...props}>
      <rect x="2" y="2" width="20" height="20" rx="3.5" ry="3.5" fill="none" stroke={color} strokeWidth="2" />
      <path d="M12 6.2C9.4 6.2 7.8 9.8 7.8 13.4C7.8 16.2 9.6 18 12 18C14.4 18 16.2 16.2 16.2 13.4C16.2 9.8 14.6 6.2 12 6.2Z" fill={color} />
    </svg>
  );
}

export function VegIcon({ size = 'sm', title = 'Vegetarian' }: Omit<DietaryIconProps, 'type'>) {
  return <Icon icon={VegMark} size={size} label={title} />;
}

export function NonVegIcon({ size = 'sm', title = 'Non-Vegetarian' }: Omit<DietaryIconProps, 'type'>) {
  return <Icon icon={NonVegMark} size={size} label={title} />;
}

export function EggIcon({ size = 'sm', title = 'Contains Egg' }: Omit<DietaryIconProps, 'type'>) {
  return <Icon icon={EggMark} size={size} label={title} />;
}

export function DietaryIcon({ type, ...props }: DietaryIconProps) {
  const norm = normalizeDietaryType(type);
  if (norm === 'non-veg') return <NonVegIcon {...props} />;
  if (norm === 'egg') return <EggIcon {...props} />;
  return <VegIcon {...props} />;
}
