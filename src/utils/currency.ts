const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
  BRL: 'R$',
  CAD: 'CA$',
  AUD: 'A$',
  NZD: 'NZ$',
  SGD: 'S$',
}

// Amounts in these currencies are whole units, not hundredths
const ZERO_DECIMAL_CURRENCIES = new Set(['JPY', 'KRW', 'VND'])

/** The symbol for a currency code, or the code followed by a space. */
export function currencySymbol(currency: string): string {
  const code = currency.toUpperCase()
  return CURRENCY_SYMBOLS[code] ?? `${code} `
}

/**
 * Formats an amount given in minor units. `whole` rounds to whole units and
 * `fit` drops the decimals of a whole amount.
 */
export function formatMinorUnits(
  amount: number,
  currency: string,
  style: 'precise' | 'whole' | 'fit' = 'precise',
): string {
  const code = currency.toUpperCase()
  const symbol = currencySymbol(code)
  if (ZERO_DECIMAL_CURRENCIES.has(code)) {
    return `${symbol}${Math.round(amount)}`
  }
  const units = amount / 100
  if (style === 'whole') return `${symbol}${Math.round(units)}`
  if (style === 'fit' && units % 1 === 0) return `${symbol}${units}`
  return `${symbol}${units.toFixed(2)}`
}
