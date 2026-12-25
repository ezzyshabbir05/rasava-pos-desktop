export function formatUnixIST(unix: number | undefined | null): string {
  if (!unix) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(new Date(unix * 1000));
}

export function formatUnixDateTimeIST(unix: number | undefined | null): string {
  if (!unix) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(unix * 1000));
}
