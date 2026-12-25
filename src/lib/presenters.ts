export type BadgeStatusVariant = 'info' | 'warning' | 'success' | 'neutral' | 'error';

export type NormalizedTableStatus = 'vacant' | 'occupied' | 'in_kitchen' | 'served' | 'billed';

export const TABLE_STATUS_CONFIG: Record<
  NormalizedTableStatus,
  {
    label: string;
    badgeVariant: BadgeStatusVariant;
    textColor: string;
    bgTone: string;
    borderTone: string;
  }
> = {
  vacant: {
    label: 'Vacant',
    badgeVariant: 'success',
    textColor: 'var(--color-text-green)',
    bgTone: 'color-mix(in srgb, var(--color-background-green) 14%, var(--color-background-card))',
    borderTone: 'color-mix(in srgb, var(--color-border-green) 45%, var(--color-border))',
  },
  occupied: {
    label: 'Occupied',
    badgeVariant: 'warning',
    textColor: 'var(--color-text-yellow)',
    bgTone: 'color-mix(in srgb, var(--color-background-yellow) 15%, var(--color-background-card))',
    borderTone: 'color-mix(in srgb, var(--color-border-yellow) 50%, var(--color-border))',
  },
  in_kitchen: {
    label: 'In Kitchen',
    badgeVariant: 'warning',
    textColor: 'var(--color-text-orange)',
    bgTone: 'color-mix(in srgb, var(--color-background-orange) 15%, var(--color-background-card))',
    borderTone: 'color-mix(in srgb, var(--color-border-orange) 55%, var(--color-border))',
  },
  served: {
    label: 'Served',
    badgeVariant: 'info',
    textColor: 'var(--color-text-blue)',
    bgTone: 'color-mix(in srgb, var(--color-background-blue) 14%, var(--color-background-card))',
    borderTone: 'color-mix(in srgb, var(--color-border-blue) 50%, var(--color-border))',
  },
  billed: {
    label: 'Billed',
    badgeVariant: 'error',
    textColor: 'var(--color-text-red)',
    bgTone: 'color-mix(in srgb, var(--color-background-red) 14%, var(--color-background-card))',
    borderTone: 'color-mix(in srgb, var(--color-border-red) 50%, var(--color-border))',
  },
};
