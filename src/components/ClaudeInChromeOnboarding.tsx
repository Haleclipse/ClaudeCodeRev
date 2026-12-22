import React, { useEffect, useState } from 'react'
import { logEvent } from 'src/services/analytics/index.js'
import { Box, Link, Newline, Text } from '../ink.js'
import { isChromeExtensionInstalled } from '../utils/claudeInChrome/setup.js'
import { saveGlobalConfig } from '../utils/config.js'
import { logError } from '../utils/log.js'
import { Dialog } from './design-system/Dialog.js'

const CHROME_EXTENSION_URL = 'https://claude.ai/chrome'
const CHROME_PERMISSIONS_URL = 'https://clau.de/chrome/permissions'

type Props = {
  onDone(): void
}

export function ClaudeInChromeOnboarding({ onDone }: Props): React.ReactNode {
  const [isExtensionInstalled, setIsExtensionInstalled] = useState(false)

  useEffect(() => {
    logEvent('tengu_claude_in_chrome_onboarding_shown', {})
    isChromeExtensionInstalled().then(setIsExtensionInstalled).catch(logError)
    saveGlobalConfig(current => {
      return { ...current, hasCompletedClaudeInChromeOnboarding: true }
    })
  }, [])

  return (
    <Dialog
      title="Claude in Chrome (Beta)"
      onCancel={onDone}
      color="chromeYellow"
    >
      <Box
        flexDirection="column"
        gap={1}
        tabIndex={0}
        autoFocus
        // Handle Enter to continue
        onKeyDown={e => {
          if (e.key === 'return' && !e.ctrl && !e.meta) {
            e.preventDefault()
            onDone()
          }
        }}
      >
        <Text>
          Claude in Chrome works with the Chrome extension to let you control
          your browser directly from Claude Code. You can navigate websites,
          fill forms, capture screenshots, record GIFs, and debug with console
          logs and network requests.
          {!isExtensionInstalled && (
            <>
              <Newline />
              <Newline />
              Requires the Chrome extension. Get started at{' '}
              <Link url={CHROME_EXTENSION_URL} />
            </>
          )}
        </Text>

        <Text dimColor>
          Site-level permissions are inherited from the Chrome extension. Manage
          permissions in the Chrome extension settings to control which sites
          Claude can browse, click, and type on
          {isExtensionInstalled && (
            <>
              {' '}
              (<Link url={CHROME_PERMISSIONS_URL} />)
            </>
          )}
          .
        </Text>
        <Text dimColor>
          For more info, use{' '}
          <Text bold color="chromeYellow">
            /chrome
          </Text>{' '}
          or visit <Link url="https://code.claude.com/docs/en/chrome" />
        </Text>
      </Box>
    </Dialog>
  )
}
