export const SHARE_ONBOARDING_GUIDE_TOOL_NAME = 'ShareOnboardingGuide'

export const DESCRIPTION = `Upload the ONBOARDING.md in the current directory and return a share link teammates can open in Claude Code. Call this after the user has confirmed the final content.

If a guide already exists for this org and you have not yet asked the user, the tool returns its share link without uploading. Ask the user whether to update that link or create a new one, then call again with the chosen mode.`
