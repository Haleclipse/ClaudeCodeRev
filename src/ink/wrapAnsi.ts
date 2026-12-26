type WrapAnsiOptions = {
  hard?: boolean
  wordWrap?: boolean
  trim?: boolean
}

/** Non-positive (or NaN) widths return the text unchanged. */
export function wrapAnsi(
  input: string,
  columns: number,
  options?: WrapAnsiOptions,
): string {
  if (!(columns > 0)) return input
  return Bun.wrapAnsi(input, columns, options)
}
