import React, { type ReactNode, useEffect, useState } from 'react'
import { Box, Text } from '../../ink.js'
import { useKeybinding } from '../../keybindings/useKeybinding.js'
import { plural } from '../../utils/stringUtils.js'
import { ConfigurableShortcutHint } from '../ConfigurableShortcutHint.js'
import { Select } from '../CustomSelect/select.js'
import { Byline } from '../design-system/Byline.js'
import { ErrorText } from '../design-system/ErrorText.js'
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js'
import { LoadingState } from '../design-system/LoadingState.js'
import TextInput from '../TextInput.js'
import { useWizard, type WizardContextValue } from '../wizard/index.js'
import { WizardDialogLayout } from '../wizard/WizardDialogLayout.js'
import { readGcloudProjectIds } from './gcloudProjects.js'
import { VERTEX_STEP, type VertexWizardData } from './steps.js'

const MANUAL_ENTRY = '__manual__'
const MAX_LISTED_PROJECTS = 12

type ProjectsState = { phase: 'loading' } | { phase: 'ready'; projects: string[] }

export function ProjectStep(): ReactNode {
  const { goBack, goToStep, updateWizardData, wizardData } =
    useWizard<VertexWizardData>()
  const [state, setState] = useState<ProjectsState>({ phase: 'loading' })

  useEffect(() => {
    let cancelled = false
    void readGcloudProjectIds().then(projects => {
      if (!cancelled) setState({ phase: 'ready', projects })
    })
    return () => {
      cancelled = true
    }
  }, [])

  if (state.phase === 'loading') {
    return (
      <WizardDialogLayout subtitle="GCP project">
        <LoadingState message="Reading ~/.config/gcloud…" />
      </WizardDialogLayout>
    )
  }

  return (
    <ProjectChooser
      projects={state.projects}
      wizardData={wizardData}
      goBack={goBack}
      goToStep={goToStep}
      updateWizardData={updateWizardData}
    />
  )
}

function ProjectChooser({
  projects,
  wizardData,
  goBack,
  goToStep,
  updateWizardData,
}: {
  projects: string[]
  wizardData: VertexWizardData
  goBack: () => void
  goToStep: (index: number) => void
  updateWizardData: WizardContextValue<VertexWizardData>['updateWizardData']
}): ReactNode {
  const tooMany = projects.length > MAX_LISTED_PROJECTS
  const currentNotListed = Boolean(
    wizardData.projectId && !projects.includes(wizardData.projectId),
  )
  const [manualEntry, setManualEntry] = useState(
    projects.length === 0 || tooMany || currentNotListed,
  )
  const [value, setValue] = useState(wizardData.projectId ?? '')
  const [cursorOffset, setCursorOffset] = useState(value.length)
  const [error, setError] = useState<string | null>(null)

  useKeybinding('confirm:no', goBack, {
    context: 'Settings',
    isActive: manualEntry,
  })

  const selectProject = (projectId: string): void => {
    updateWizardData({ projectId })
    goToStep(VERTEX_STEP.REGION)
  }

  if (!manualEntry) {
    return (
      <WizardDialogLayout subtitle="GCP project">
        <Box flexDirection="column" gap={1}>
          <Text dimColor>
            Found {projects.length} {plural(projects.length, 'project')} in
            your gcloud configurations.
          </Text>
          <Select
            options={[
              ...projects.map(id => ({ label: id, value: id })),
              { label: 'Type a different project…', value: MANUAL_ENTRY },
            ]}
            defaultValue={
              wizardData.projectId && projects.includes(wizardData.projectId)
                ? wizardData.projectId
                : undefined
            }
            onChange={value => {
              if (value === MANUAL_ENTRY) setManualEntry(true)
              else selectProject(value)
            }}
            onCancel={goBack}
          />
        </Box>
      </WizardDialogLayout>
    )
  }

  const handleSubmit = (): void => {
    const trimmed = value.trim()
    if (!trimmed) {
      setError('Project ID is required')
      return
    }
    setError(null)
    selectProject(trimmed)
  }

  return (
    <WizardDialogLayout
      subtitle="GCP project ID"
      footerText={
        <Byline>
          <KeyboardShortcutHint chord="enter" action="continue" />
          <ConfigurableShortcutHint
            action="confirm:no"
            context="Settings"
            fallback="Esc"
            description="go back"
          />
        </Byline>
      }
    >
      <Box flexDirection="column">
        <Text>The project where Vertex AI is enabled.</Text>
        {tooMany && (
          <Text dimColor>
            Found {projects.length} projects — too many to list.
          </Text>
        )}
        <Text dimColor>
          Find it with `gcloud config get-value project` or in the GCP console
          header.
        </Text>
        <Box marginTop={1}>
          <TextInput
            value={value}
            onChange={setValue}
            onSubmit={handleSubmit}
            placeholder="my-gcp-project"
            columns={60}
            cursorOffset={cursorOffset}
            onChangeCursorOffset={setCursorOffset}
            focus
            showCursor
          />
        </Box>
        {error && (
          <Box marginTop={1}>
            <ErrorText error={error} />
          </Box>
        )}
      </Box>
    </WizardDialogLayout>
  )
}
