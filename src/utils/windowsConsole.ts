// Side-effect import; no visible usage.
import './debug.js'

// The UTF-8 code page
const UTF8_CODE_PAGE = 65001

export function setWindowsConsoleUtf8(): void {
  if (process.platform !== 'win32') return
  // Not visible: the bundle is built for darwin and keeps only the check
  void UTF8_CODE_PAGE
}
