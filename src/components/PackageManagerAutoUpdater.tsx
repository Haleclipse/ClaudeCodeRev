import { homedir } from 'os'
import { join } from 'path'
import * as React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { logEvent } from 'src/services/analytics/index.js'
import { useInterval } from 'usehooks-ts'
import { Box, Text } from '../ink.js'
import { useAppState, useSetAppState } from '../state/appStoreContext.js'
import {
  getLatestVersionForHomebrew,
  getLatestVersionFromGcs,
  getMaxVersion,
  shouldSkipVersion,
} from '../utils/autoUpdater.js'
import { isAutoUpdaterDisabled } from '../utils/config.js'
import { logForDebugging } from '../utils/debug.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { execFileNoThrowWithCwd } from '../utils/execFileNoThrow.js'
import {
  getHomebrewCaskName,
  getPackageManager,
  type PackageManager,
} from '../utils/nativeInstaller/packageManagers.js'
import { getAutoUpdatesChannel } from '../utils/releaseChannel.js'
import { gt, gte } from '../utils/semver.js'

type Props = {
  isUpdating: boolean
  onChangeIsUpdating: (isUpdating: boolean) => void
  showSuccessMessage: boolean
  verbose: boolean
}

let lastUpgradeFailureAt = 0
// Check every 30 minutes
const CHECK_INTERVAL_MS = 30 * 60 * 1000

function getUpgradeArgs(
  packageManager: PackageManager,
  homebrewCask: string | null,
): string[] | null {
  switch (packageManager) {
    case 'homebrew':
      return ['brew', 'upgrade', '--cask', homebrewCask ?? 'claude-code']
    case 'winget': {
      const localAppData = process.env.LOCALAPPDATA
      return [
        localAppData
          ? join(localAppData, 'Microsoft', 'WindowsApps', 'winget.exe')
          : 'winget',
        'upgrade',
        '--id',
        'Anthropic.ClaudeCode',
        '--exact',
        '--silent',
        '--disable-interactivity',
      ]
    }
    default:
      return null
  }
}

// pacman, deb, and rpm don't get specific commands because they each have
// multiple frontends (pacman: yay/paru/makepkg, deb: apt/apt-get/aptitude/nala,
// rpm: dnf/yum/zypper)
function getUpdateCommand(
  packageManager: PackageManager,
  homebrewCask: string | null,
): string {
  switch (packageManager) {
    case 'homebrew':
      return `brew upgrade ${homebrewCask ?? 'claude-code'}`
    case 'winget':
      return 'winget upgrade Anthropic.ClaudeCode'
    case 'mise':
      return 'mise upgrade claude'
    case 'apk':
      return 'apk upgrade claude-code'
    default:
      return 'your package manager update command'
  }
}

export function PackageManagerAutoUpdater({
  isUpdating,
  onChangeIsUpdating,
  showSuccessMessage,
  verbose,
}: Props): React.ReactNode {
  const autoUpdaterResult = useAppState(s => s.autoUpdaterResult)
  const setAppState = useSetAppState()
  const [updateAvailable, setUpdateAvailable] = useState<string | null>(null)
  const [packageManager, setPackageManager] =
    useState<PackageManager>('unknown')
  const [homebrewCask, setHomebrewCask] = useState<string | null>(null)
  const isUpdatingRef = useRef(isUpdating)
  useEffect(() => {
    isUpdatingRef.current = isUpdating
  })
  const autoUpdaterResultRef = useRef(autoUpdaterResult)
  useEffect(() => {
    autoUpdaterResultRef.current = autoUpdaterResult
  })

  useEffect(() => {
    void getPackageManager().then(pm => {
      setPackageManager(pm)
      if (pm === 'homebrew') setHomebrewCask(getHomebrewCaskName())
    })
  }, [])

  const checkForUpdates = useCallback(async () => {
    if (
      "production" === 'test' ||
      "production" === 'development'
    ) {
      return
    }

    if (isUpdatingRef.current) return
    if (autoUpdaterResultRef.current?.status === 'success') return
    if (isAutoUpdaterDisabled()) return

    if (autoUpdaterResultRef.current?.status === 'install_failed') {
      if (Date.now() - lastUpgradeFailureAt < CHECK_INTERVAL_MS) return
      autoUpdaterResultRef.current = null
      setAppState(prev =>
        prev.autoUpdaterResult?.status === 'install_failed'
          ? { ...prev, autoUpdaterResult: null }
          : prev,
      )
    }

    const [configuredChannel, pm] = await Promise.all([
      getAutoUpdatesChannel(),
      getPackageManager(),
    ])

    // Homebrew installs follow the cask's channel: claude-code@latest →
    // latest, any other cask → stable
    let channel = configuredChannel
    let cask: string | null = null
    if (pm === 'homebrew') {
      cask = getHomebrewCaskName()
      channel = cask === 'claude-code@latest' ? 'latest' : 'stable'
    }

    let latest =
      pm === 'homebrew'
        ? await getLatestVersionForHomebrew(cask ?? 'claude-code', channel)
        : await getLatestVersionFromGcs(channel)

    // Check if max version is set (server-side kill switch for auto-updates)
    const maxVersion = await getMaxVersion()
    let isCapped = false

    if (maxVersion && latest && gt(latest, maxVersion)) {
      logForDebugging(
        `PackageManagerAutoUpdater: maxVersion ${maxVersion} is set, capping update from ${latest} to ${maxVersion}`,
      )
      if (gte(MACRO.VERSION, maxVersion)) {
        logForDebugging(
          `PackageManagerAutoUpdater: current version ${MACRO.VERSION} is already at or above maxVersion ${maxVersion}, skipping update`,
        )
        setUpdateAvailable(null)
        return
      }
      latest = maxVersion
      isCapped = true
    }

    const hasUpdate =
      latest && !gte(MACRO.VERSION, latest) && !shouldSkipVersion(latest)

    setUpdateAvailable(hasUpdate ? latest : null)
    if (!hasUpdate) return

    logForDebugging(
      `PackageManagerAutoUpdater: Update available ${MACRO.VERSION} -> ${latest}`,
    )

    const autoUpdateEnabled = isEnvTruthy(
      process.env.CLAUDE_CODE_PACKAGE_MANAGER_AUTO_UPDATE,
    )
    const upgradeArgs = getUpgradeArgs(pm, cask)
    if (!autoUpdateEnabled || !upgradeArgs || isCapped) return
    if (isUpdatingRef.current) return
    onChangeIsUpdating(true)

    const startTime = Date.now()
    const metadata = {
      pm_homebrew: pm === 'homebrew',
      pm_winget: pm === 'winget',
    }
    logEvent('tengu_pkg_manager_auto_updater_start', metadata)

    const [command, ...args] = upgradeArgs
    const result = await execFileNoThrowWithCwd(command!, args, {
      cwd: homedir(),
      timeout: 5 * 60 * 1000,
      env:
        pm === 'homebrew'
          ? { ...process.env, HOMEBREW_NO_AUTO_UPDATE: '' }
          : undefined,
    })
    const latencyMs = Date.now() - startTime
    onChangeIsUpdating(false)

    if (result.code === 0) {
      logEvent('tengu_pkg_manager_auto_updater_success', {
        ...metadata,
        latency_ms: latencyMs,
      })
      setAppState(prev => {
        const existing = prev.autoUpdaterResult
        if (existing?.version === latest && existing?.status === 'success') {
          return prev
        }
        return {
          ...prev,
          autoUpdaterResult: { version: latest, status: 'success' },
        }
      })
    } else {
      logForDebugging(
        `PackageManagerAutoUpdater: ${command} exited ${result.code}: ${result.stderr || result.error || result.stdout}`,
      )
      logEvent('tengu_pkg_manager_auto_updater_fail', {
        ...metadata,
        latency_ms: latencyMs,
        exit_code: result.code,
      })
      lastUpgradeFailureAt = Date.now()
      setAppState(prev => {
        if (prev.autoUpdaterResult?.status === 'install_failed') return prev
        return {
          ...prev,
          autoUpdaterResult: { version: latest, status: 'install_failed' },
        }
      })
    }
  }, [onChangeIsUpdating, setAppState])

  // Initial check
  useEffect(() => {
    void checkForUpdates()
  }, [checkForUpdates])

  useInterval(checkForUpdates, CHECK_INTERVAL_MS)

  if (autoUpdaterResult?.status === 'success') {
    if (!showSuccessMessage) return null
    return (
      <Box flexDirection="row" gap={1}>
        {verbose && (
          <Text dimColor wrap="truncate">
            current: {MACRO.VERSION} · latest:{' '}
            {autoUpdaterResult.version}
          </Text>
        )}
        <Text color="success" wrap="truncate">
          ✓ Update installed{packageManager !== 'unknown' && ` via ${packageManager}`} · Restart to apply
        </Text>
      </Box>
    )
  }

  if (isUpdating) {
    const label =
      packageManager === 'unknown'
        ? 'Updating…'
        : `Updating via ${packageManager}…`
    return (
      <Text dimColor wrap="truncate">
        {label}
      </Text>
    )
  }

  const isFailed = autoUpdaterResult?.status === 'install_failed'
  if ((!updateAvailable && !isFailed) || packageManager === 'unknown') {
    return null
  }

  return (
    <>
      {verbose && (
        <Text dimColor wrap="truncate">
          currentVersion: {MACRO.VERSION}
        </Text>
      )}
      <Text color="warning" wrap="truncate">
        Update available! Run:{' '}
        <Text bold>{getUpdateCommand(packageManager, homebrewCask)}</Text>
        {isFailed && <Text dimColor> (auto-update failed)</Text>}
      </Text>
    </>
  )
}
