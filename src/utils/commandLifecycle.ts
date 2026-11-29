export type CommandLifecycleState = 'started' | 'completed'

export type CommandLifecycleListener = (
  uuid: string,
  state: CommandLifecycleState,
) => void
