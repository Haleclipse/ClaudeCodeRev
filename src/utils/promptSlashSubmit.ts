export function setSlashCommandSubmitCallback(
  callback: (commandName: string) => void,
): void {
  slashCommandSubmitCallback = callback
}
let slashCommandSubmitCallback: ((commandName: string) => void) | null = null
