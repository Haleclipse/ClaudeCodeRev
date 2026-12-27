/**
 * What the terminal a process runs in is and supports, read from the
 * process's environment and platform. The process can be passed in.
 */
export class TerminalCapabilities {
  private readonly proc: NodeJS.Process

  constructor(proc: NodeJS.Process = process) {
    this.proc = proc
  }

  isJetBrainsIdeTerminal(): boolean {
    return this.proc.env.TERMINAL_EMULATOR === 'JetBrains-JediTerm'
  }

  isMicrosoftWindowsTerminal(): boolean {
    // Windows Terminal sets WT_SESSION environment variable
    return this.proc.platform === 'win32' && !!this.proc.env.WT_SESSION
  }

  isMintty(): boolean {
    // mintty 3.1.5+ sets TERM_PROGRAM to 'mintty'
    if (this.proc.env.TERM_PROGRAM === 'mintty') {
      return true
    }
    // GitBash/MSYS2/MINGW use mintty and set MSYSTEM
    if (this.proc.platform === 'win32' && this.proc.env.MSYSTEM) {
      return true
    }
    return false
  }

  windowsConsoleSupportsVirtualTerminalSequences(): boolean {
    if (this.isMicrosoftWindowsTerminal()) {
      return true
    }

    // VS Code integrated terminal on Windows with ConPTY support
    if (
      this.proc.platform === 'win32' &&
      this.proc.env.TERM_PROGRAM === 'vscode' &&
      this.proc.env.TERM_PROGRAM_VERSION
    ) {
      return true
    }

    // mintty (GitBash/MSYS2/Cygwin) supports modern escape sequences
    if (this.isMintty()) {
      return true
    }

    return false
  }
}

export const terminalCapabilities = new TerminalCapabilities()
