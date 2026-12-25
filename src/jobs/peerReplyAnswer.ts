/**
 * Lets a reply sent to a background session from outside answer the question it
 * is waiting on. The REPL registers the answerer; the rendezvous socket offers
 * it each reply.
 */

type Answerer = (text: string) => boolean

let answerer: Answerer | null = null

export function setPeerReplyAnswerer(next: Answerer | null): void {
  answerer = next
}

/** Whether the reply was taken as an answer. */
export function answerWithPeerReply(text: string): boolean {
  return answerer?.(text) ?? false
}
