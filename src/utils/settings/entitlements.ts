import { feature } from 'bun:bundle'
import { z } from 'zod/v4'
import {
  EXTERNAL_PERMISSION_MODES,
  PERMISSION_MODES,
  type PermissionMode,
} from '../../types/permissions.js'

/**
 * Settings fields that exist only in some build configurations, grouped into
 * feature slices. The settings schemas (SettingsSchema, PermissionsSchema)
 * are built from the slices whose buildGate is true.
 */
const SETTINGS_FEATURE_NAMES = [
  'autoMode',
  'deepLink',
  'voice',
  'assistant',
  'briefView',
] as const

export type SettingsFeature = (typeof SETTINGS_FEATURE_NAMES)[number]

type FeatureSlice = {
  buildGate: () => boolean
  // Fields added to the top level of the settings schema
  shape: () => z.ZodRawShape
  // Fields added to the permissions section
  permissionsShape?: () => z.ZodRawShape
  // Modes added to the permissions.defaultMode enum
  permissionModes?: () => PermissionMode[]
}

const ASSISTANT_SHAPE = feature('KAIROS')
  ? {
      assistant: z
        .boolean()
        .optional()
        .describe(
          'Start Claude in assistant mode (custom system prompt, brief view, scheduled check-in skills)',
        ),
      assistantName: z
        .string()
        .optional()
        .describe(
          'Display name for the assistant, shown in the claude.ai session list',
        ),
    }
  : {}

const SETTINGS_FEATURES = {
  autoMode: {
    buildGate: () => (feature('TRANSCRIPT_CLASSIFIER') ? true : false),
    shape: () => ({
      skipAutoPermissionPrompt: z
        .boolean()
        .optional()
        .describe('Whether the user has accepted the auto mode opt-in dialog'),
      useAutoModeDuringPlan: z
        .boolean()
        .optional()
        .describe(
          'Whether plan mode uses auto mode semantics when auto mode is available (default: true)',
        ),
      autoMode: z
        .object({
          allow: z
            .array(z.string())
            .optional()
            .describe(
              'Rules for the auto mode classifier allow section. Include the literal string "$defaults" to inherit the built-in rules at that position.',
            ),
          soft_deny: z
            .array(z.string())
            .optional()
            .describe(
              'Rules for the auto mode classifier SOFT BLOCK section — destructive/irreversible actions that user intent can clear. Include the literal string "$defaults" to inherit the built-in rules at that position.',
            ),
          hard_deny: z
            .array(z.string())
            .optional()
            .describe(
              'Rules for the auto mode classifier HARD BLOCK section — security boundaries that user intent does NOT clear. Include the literal string "$defaults" to inherit the built-in rules at that position.',
            ),
          ...(process.env.USER_TYPE === 'ant' && {
            // Back-compat alias for ant users; external users use soft_deny
            deny: z.array(z.string()).optional(),
          }),
          environment: z
            .array(z.string())
            .optional()
            .describe(
              'Entries for the auto mode classifier environment section. Include the literal string "$defaults" to inherit the built-in entries at that position.',
            ),
        })
        .optional()
        .describe('Auto mode classifier prompt customization'),
    }),
    permissionsShape: () => ({
      disableAutoMode: z
        .enum(['disable'])
        .optional()
        .describe('Disable auto mode'),
    }),
    permissionModes: () =>
      PERMISSION_MODES.filter(
        mode => !(EXTERNAL_PERMISSION_MODES as readonly string[]).includes(mode),
      ),
  },
  deepLink: {
    buildGate: () => (feature('LODESTONE') ? true : false),
    shape: () => ({
      disableDeepLinkRegistration: z
        .enum(['disable'])
        .optional()
        .describe(
          'Prevent claude-cli:// protocol handler registration with the OS',
        ),
    }),
  },
  voice: {
    buildGate: () => (feature('VOICE_MODE') ? true : false),
    shape: () => ({
      voiceEnabled: z
        .boolean()
        .optional()
        .describe('Enable voice mode (hold-to-talk dictation)'),
    }),
  },
  assistant: {
    buildGate: () => (feature('KAIROS') ? true : false),
    shape: () => ASSISTANT_SHAPE,
  },
  briefView: {
    buildGate: () =>
      feature('KAIROS') || feature('KAIROS_BRIEF') ? true : false,
    shape: () => ({
      defaultView: z
        .enum(['chat', 'transcript'])
        .optional()
        .describe(
          'Default transcript view: chat (SendUserMessage checkpoints only) or transcript (full)',
        ),
    }),
  },
} satisfies Record<SettingsFeature, FeatureSlice>

type UnionToIntersection<U> = (
  U extends unknown ? (arg: U) => void : never
) extends (arg: infer I) => void
  ? I
  : never

// The merged top-level shape of all slices, typed as if every slice were
// enabled so SettingsJson keeps its fields.
type FeatureSettingsShape = UnionToIntersection<
  {
    [K in SettingsFeature]: ReturnType<(typeof SETTINGS_FEATURES)[K]['shape']>
  }[SettingsFeature]
>

type FeaturePermissionsShape = ReturnType<
  (typeof SETTINGS_FEATURES)['autoMode']['permissionsShape']
>

/** Slices whose build gate is on. */
export function getEnabledSettingsFeatures(): SettingsFeature[] {
  return SETTINGS_FEATURE_NAMES.filter(name =>
    SETTINGS_FEATURES[name].buildGate(),
  )
}

/** Top-level settings fields contributed by the given slices. */
export function getFeatureSettingsShape(
  features: readonly SettingsFeature[],
): FeatureSettingsShape {
  let shape = {}
  for (const name of features) {
    shape = { ...shape, ...SETTINGS_FEATURES[name].shape() }
  }
  return shape as FeatureSettingsShape
}

/** permissions section fields contributed by the given slices. */
export function getFeaturePermissionsShape(
  features: readonly SettingsFeature[],
): FeaturePermissionsShape {
  let shape = {}
  for (const name of features) {
    shape = {
      ...shape,
      ...(SETTINGS_FEATURES[name] as FeatureSlice).permissionsShape?.(),
    }
  }
  return shape as FeaturePermissionsShape
}

/** Extra permissions.defaultMode values contributed by the given slices. */
export function getFeaturePermissionModes(
  features: readonly SettingsFeature[],
): PermissionMode[] {
  const modes: PermissionMode[] = []
  for (const name of features) {
    modes.push(
      ...((SETTINGS_FEATURES[name] as FeatureSlice).permissionModes?.() ?? []),
    )
  }
  return modes
}
