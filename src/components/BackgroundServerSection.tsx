// The "Background server" section of /doctor.

import React, { Suspense, use, useMemo } from 'react'
import { type BgDaemonStatus, getBgDaemonStatus } from '../daemon/status.js'
import { Box, Text } from '../ink.js'
import { plural } from '../utils/stringUtils.js'
import { Tree } from './design-system/Tree.js'

function BackgroundServerStatus({
  promise,
}: {
  promise: Promise<BgDaemonStatus>
}): React.ReactNode {
  const status = use(promise)
  const supervisor = status.supervisor
  const bgWorkerCount = status.workersLive ?? status.workersRoster
  return (
    <>
      {supervisor === null ? (
        <Tree.Node>Status: not running</Tree.Node>
      ) : (
        <Tree.Node>
          Status: running · pid {supervisor.pid} · v{supervisor.version} · {bgWorkerCount} bg{' '}
          {plural(bgWorkerCount, 'worker')}
          {status.controlReachable ? '' : ' · control.sock unreachable'}
        </Tree.Node>
      )}
      <Tree.Node>
        Mode: {status.serviceInstalled ? 'service-managed' : 'ephemeral'}
      </Tree.Node>
      {supervisor !== null && supervisor.version !== MACRO.VERSION ? (
        <Tree.Node color="warning">
          Server version v{supervisor.version} differs from this CLI (v
          {MACRO.VERSION}). It will restart on next use.
        </Tree.Node>
      ) : null}
      {status.serviceInstalled ? (
        <Tree.Node color="warning">
          A persistent launchd/systemd unit is installed. The next server start
          will remove it; run <Text dimColor>claude daemon uninstall</Text> to
          remove it now.
        </Tree.Node>
      ) : null}
      {status.configuredWorkers > 0 ? (
        <Tree.Node color="warning">
          {status.configuredWorkers} configured background{' '}
          {plural(status.configuredWorkers, 'worker')} (daemon.json) will only
          run while a Claude Code session is open. They will not run after reboot
          or after you close all sessions.
        </Tree.Node>
      ) : null}
      <Tree.Node dimColor>
        See <Text dimColor>claude daemon status</Text> for details
      </Tree.Node>
    </>
  )
}

export function BackgroundServerSection(): React.ReactNode {
  // Probed once when the section mounts
  const statusPromise = useMemo(() => getBgDaemonStatus(), [])
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>Background server</Text>
      <Tree variant="tree">
        <Suspense
          fallback={
            <Tree.Node dimColor>Probing background server…</Tree.Node>
          }
        >
          <BackgroundServerStatus promise={statusPromise} />
        </Suspense>
      </Tree>
    </Box>
  )
}
