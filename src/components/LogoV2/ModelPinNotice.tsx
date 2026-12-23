import * as React from 'react'
import { useMemo } from 'react'
import { useMainLoopModelSetting } from '../../hooks/useMainLoopModel.js'
import { Box, Text } from '../../ink.js'
import {
  getModelSourceAnnotation,
  renderModelSetting,
} from '../../utils/model/model.js'

/**
 * Startup header line naming the settings file the current model came from.
 * Renders nothing when the model was not set by project or managed settings.
 */
export function ModelPinNotice(): React.ReactNode {
  'use no memo'

  const model = useMainLoopModelSetting()
  const annotation = useMemo(getModelSourceAnnotation, [model])
  if (!annotation) return null
  return (
    <Box paddingLeft={2}>
      <Text dimColor>
        Using {renderModelSetting(model)}
        {annotation} · /model to change
      </Text>
    </Box>
  )
}
