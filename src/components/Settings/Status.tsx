import * as React from 'react'
import { Suspense, use } from 'react'
import { getSessionId } from '../../bootstrap/state.js'
import type { LocalJSXCommandContext } from '../../commands.js'
import { useIsInsideModal } from '../../context/modalContext.js'
import { Box, Text, useTheme } from '../../ink.js'
import { getComplianceTaints } from '../../services/policyLimits/index.js'
import type { AppState } from '../../state/AppStateStore.js'
import { useAppState } from '../../state/appStoreContext.js'
import { getCwd } from '../../utils/cwd.js'
import { logForDebugging } from '../../utils/debug.js'
// Side-effect import; no visible usage.
import '../../utils/file.js'
// Side-effect import; no visible usage.
import '../../utils/releaseChannel.js'
import {
  getCurrentSessionAiTitle,
  getCurrentSessionTitle,
} from '../../utils/sessionStorage.js'
import {
  buildAccountProperties,
  buildAPIProviderProperties,
  buildIDEProperties,
  buildInstallationDiagnostics,
  buildInstallationHealthDiagnostics,
  buildMcpProperties,
  buildMemoryDiagnostics,
  buildSandboxProperties,
  buildSettingSourcesProperties,
  type Diagnostic,
  getModelDisplayLabel,
  type Property,
} from '../../utils/status.js'
import type { ThemeName } from '../../utils/theme.js'
import { getVersionSuffix } from '../../utils/versionSuffix.js'
import { ConfigurableShortcutHint } from '../ConfigurableShortcutHint.js'
import { StatusIcon } from '../design-system/StatusIcon.js'
import { Table } from '../design-system/Table.js'

type Props = {
  context: LocalJSXCommandContext
  diagnosticsPromise: Promise<Diagnostic[]>
}

function buildPrimarySection(): Property[] {
  const sessionId = getSessionId()
  const customTitle = getCurrentSessionTitle(sessionId)
  const nameValue = customTitle ?? getCurrentSessionAiTitle(sessionId) ?? (
    <Text dimColor>/rename to add a name</Text>
  )

  return [
    { label: 'Version', value: `${MACRO.VERSION}${getVersionSuffix()}` },
    // Gated; contents not visible.
    ...[],
    { label: 'Session name', value: nameValue },
    { label: 'Session ID', value: sessionId },
    // Gated; contents not visible.
    ...[],
    // Gated; contents not visible.
    ...[],
    { label: 'cwd', value: getCwd() },
    ...buildAccountProperties(),
    ...buildComplianceProperties(),
    ...buildAPIProviderProperties(),
  ]
}

function getComplianceTaintLabel(taint: string): string {
  switch (taint) {
    case 'hipaa':
      return 'HIPAA'
    case 'zdr':
      return 'ZDR (Zero Data Retention)'
    default:
      logForDebugging(`Unknown compliance_taint '${taint}' from policyLimits`, {
        level: 'warn',
      })
      return taint
  }
}

function buildComplianceProperties(): Property[] {
  const taints = getComplianceTaints()
  return taints.length > 0
    ? [{ label: 'Compliance', value: taints.map(getComplianceTaintLabel) }]
    : []
}

function buildSecondarySection({
  mainLoopModel,
  mcp,
  theme,
  context,
}: {
  mainLoopModel: AppState['mainLoopModel']
  mcp: AppState['mcp']
  theme: ThemeName
  context: LocalJSXCommandContext
}): Property[] {
  const modelLabel = getModelDisplayLabel(mainLoopModel)

  return [
    { label: 'Model', value: modelLabel },
    ...buildIDEProperties(
      mcp.clients,
      context.options.ideInstallationStatus,
      theme,
    ),
    ...buildMcpProperties(mcp.clients, theme),
    ...buildSandboxProperties(),
    ...buildSettingSourcesProperties(),
  ]
}

export async function buildDiagnostics(): Promise<Diagnostic[]> {
  return [
    ...(await buildInstallationDiagnostics()),
    ...(await buildInstallationHealthDiagnostics()),
    ...(await buildMemoryDiagnostics()),
  ]
}

function PropertyValue({
  value,
}: {
  value: Property['value']
}): React.ReactNode {
  if (Array.isArray(value)) {
    return (
      <Box flexWrap="wrap" columnGap={1} flexShrink={99}>
        {value.map((item, i) => {
          return (
            <Text key={i}>
              {item}
              {i < value.length - 1 ? ',' : ''}
            </Text>
          )
        })}
      </Box>
    )
  }

  if (typeof value === 'string') {
    return <Text>{value}</Text>
  }

  return value
}

export function Status({
  context,
  diagnosticsPromise,
}: Props): React.ReactNode {
  const mainLoopModel = useAppState(s => s.mainLoopModel)
  const mcp = useAppState(s => s.mcp)
  const [theme] = useTheme()

  // Sections are synchronous — compute in render so they're never empty.
  // diagnosticsPromise is created once in Settings.tsx so it resolves once
  // per pane invocation instead of re-fetching on every tab switch (Tab
  // unmounts children when not selected, which was causing the flash).
  const sections = React.useMemo(
    () => [
      buildPrimarySection(),
      buildSecondarySection({ mainLoopModel, mcp, theme, context }),
    ],
    [mainLoopModel, mcp, theme, context],
  )

  // flexGrow so the "Esc to cancel" footer pins to the bottom of the
  // Modal's inner ScrollBox when content is short. The ScrollBox content
  // wrapper has flexGrow:1 (fills at least the viewport), so this stretches
  // to match. Without it, short Status content floats at the top and the
  // footer sits mid-modal with 2-3 trailing blank rows below. Outside a
  // Modal (non-fullscreen), leave layout alone — no ScrollBox to fill.
  const grow = useIsInsideModal() ? 1 : undefined

  return (
    <Box flexDirection="column" flexGrow={grow}>
      <Box flexDirection="column" gap={1} flexGrow={grow}>
        <Table box="plain" columns={[{ bold: true }, {}]}>
          {sections
            .filter(properties => properties.length > 0)
            .flatMap((properties, i) => [
              i > 0 && (
                <Table.Row key={`gap-${i}`}>
                  <>{' '}</>
                  <>{''}</>
                </Table.Row>
              ),
              ...properties.map(({ label, value }, j) => (
                <Table.Row key={`${i}-${j}`}>
                  <>{label !== undefined ? `${label}:` : ''}</>
                  <PropertyValue value={value} />
                </Table.Row>
              )),
            ])}
        </Table>

        <Suspense fallback={null}>
          <Diagnostics promise={diagnosticsPromise} />
        </Suspense>
      </Box>
      <Text dimColor>
        <ConfigurableShortcutHint
          action="confirm:no"
          context="Settings"
          fallback="Esc"
          description="cancel"
        />
      </Text>
    </Box>
  )
}

function Diagnostics({
  promise,
}: {
  promise: Promise<Diagnostic[]>
}): React.ReactNode {
  const diagnostics = use(promise)
  if (diagnostics.length === 0) return null
  return (
    <Box flexDirection="column" paddingBottom={1}>
      <Text bold>System diagnostics</Text>
      {diagnostics.map((diagnostic, i) => (
        <Box key={i} flexDirection="row" gap={1} paddingX={1}>
          <StatusIcon status="warning" />
          {typeof diagnostic === 'string' ? (
            <Text wrap="wrap">{diagnostic}</Text>
          ) : (
            diagnostic
          )}
        </Box>
      ))}
    </Box>
  )
}
