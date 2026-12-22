import React, { type ReactNode, useRef, useState } from 'react'
import { WizardProvider } from '../wizard/index.js'
import { AuthMethodStep } from './AuthMethodStep.js'
import { ConfirmStep } from './ConfirmStep.js'
import { PinModelsStep } from './PinModelsStep.js'
import { ProjectStep } from './ProjectStep.js'
import { RegionStep } from './RegionStep.js'
import { ServiceAccountStep } from './ServiceAccountStep.js'
import type { VertexWizardData } from './steps.js'
import { VerifyStep } from './VerifyStep.js'

type Props = {
  onComplete: (message: string) => void
  onCancel: () => void
}

export function VertexSetupWizard({ onComplete, onCancel }: Props): ReactNode {
  const onCompleteRef = useRef(onComplete)
  onCompleteRef.current = onComplete

  // Step order must match VERTEX_STEP.
  const [steps] = useState(() => [
    AuthMethodStep,
    ServiceAccountStep,
    ProjectStep,
    RegionStep,
    VerifyStep,
    PinModelsStep,
    () => (
      <ConfirmStep onComplete={message => onCompleteRef.current(message)} />
    ),
  ])

  return (
    <WizardProvider<VertexWizardData>
      steps={steps}
      initialData={{}}
      onComplete={() => {}}
      onCancel={onCancel}
      title="Set up Google Vertex AI"
      showStepCounter={false}
    />
  )
}
