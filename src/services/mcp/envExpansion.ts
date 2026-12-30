/**
 * Shared utilities for expanding environment variables in MCP server configurations
 */

/**
 * Expand environment variables in a string value
 * Handles ${VAR} and ${VAR:-default} syntax; VAR must be an identifier, so
 * other `${...}` forms such as POSIX parameter expansions stay as they are
 * @returns Object with expanded string and list of missing variables
 */
export function expandEnvVarsInString(value: string): {
  expanded: string
  missingVars: string[]
} {
  const missingVars: string[] = []

  const expanded = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?)\}/g, (match, varContent) => {
    // Split on the first :- only, so the default value may itself contain :-
    // (split(':-', 2) would drop everything after a second :-)
    const separatorIndex = varContent.indexOf(':-')
    const varName =
      separatorIndex === -1 ? varContent : varContent.slice(0, separatorIndex)
    const defaultValue =
      separatorIndex === -1 ? undefined : varContent.slice(separatorIndex + 2)
    const envValue = process.env[varName]

    if (envValue !== undefined) {
      return envValue
    }
    if (defaultValue !== undefined) {
      return defaultValue
    }

    // Track missing variable for error reporting
    missingVars.push(varName)
    // Return original if not found (allows debugging but will be reported as error)
    return match
  })

  return {
    expanded,
    missingVars,
  }
}
