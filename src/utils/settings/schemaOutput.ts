import { toJSONSchema } from 'zod/v4'
import { jsonStringify } from '../slowOperations.js'
import type { SettingsFeature } from './featureSlices.js'
import { createSettingsSchema, SettingsSchema } from './types.js'

export function generateSettingsJSONSchema(
  buildFeatures?: readonly SettingsFeature[],
): string {
  const schema = buildFeatures
    ? createSettingsSchema(buildFeatures)
    : SettingsSchema()
  const jsonSchema = toJSONSchema(schema, { unrepresentable: 'any' })
  return jsonStringify(jsonSchema, null, 2)
}
