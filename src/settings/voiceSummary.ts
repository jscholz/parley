export function vocabularySummary(count: number): string {
  return count ? `${count} term${count === 1 ? '' : 's'}` : 'None';
}

// An unavailable capabilities document leaves the server choice intact.
export function speechSummary(engine: string, provider: string | null | undefined): string {
  if (engine === 'local') return 'Local (browser)';
  return provider === undefined ? 'Server' : provider || 'Set up';
}
