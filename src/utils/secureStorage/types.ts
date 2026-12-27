// @generated-stub — missing from sourcemap, see scripts/gen-stubs.ts
// Type definitions inferred from codebase usage patterns

export type SecureStorageData = Record<string, unknown>
export type SecureStorage = {
  read(): SecureStorageData
  readAsync(): Promise<SecureStorageData | null>
  invalidateCache?(): void
  mutate(
    updater: (current: SecureStorageData) => SecureStorageData,
  ): Promise<{ success: boolean; warning?: string }>
  update(
    data: SecureStorageData,
  ): Promise<{ success: boolean; warning?: string }>
  delete(): Promise<boolean>
}
