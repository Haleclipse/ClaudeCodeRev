/**
 * Suffix appended after the version wherever it is displayed. Release builds
 * append nothing; scripts/build.ts defines no MACRO.BUILD_REF_NAME.
 */
export function getVersionSuffix(
  _buildRefName: string | undefined = MACRO.BUILD_REF_NAME,
): string {
  return ''
}
