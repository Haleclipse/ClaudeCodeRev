export function setSlashCommandSubmitCallback(
  callback: (commandName: string) => void,
): void {
  slashCommandSubmitCallback = callback
}
export function getSlashCommandSubmitCallback():
  | ((commandName: string) => void)
  | null {
  return slashCommandSubmitCallback
}
let slashCommandSubmitCallback: ((commandName: string) => void) | null = null
