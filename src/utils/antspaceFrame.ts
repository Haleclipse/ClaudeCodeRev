/** Frame links on art.antspace.dev. */

/** The subdomain of a `https://<id>.art.antspace.dev` link, else null. */
export function parseAntspaceFrameId(url: string): string | null {
  return (
    url.match(
      /^https:\/\/([a-z][a-z0-9-]{0,62})\.art\.antspace\.dev(?:[/?#]|$)/,
    )?.[1] ?? null
  )
}
