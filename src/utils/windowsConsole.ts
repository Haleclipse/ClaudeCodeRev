// Side-effect import; no visible usage.
import './debug.js'

// The UTF-8 code page
const UTF8_CODE_PAGE = 65001

export function setWindowsConsoleUtf8(): void {
  if (process.platform !== 'win32') return
  // Windows only; contents not visible.
  void UTF8_CODE_PAGE
}
