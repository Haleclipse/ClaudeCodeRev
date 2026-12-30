/** Frame links on frame.antspace.dev and art.antspace.dev. */

/** The subdomain of a `https://<id>.(frame|art).antspace.dev` link, else null. */
export function parseAntspaceFrameId(url: string): string | null {
  return (
    url.match(
      /^https:\/\/([a-z][a-z0-9-]{0,62})\.(?:frame|art)\.antspace\.dev(?:[/?#]|$)/,
    )?.[1] ?? null
  )
}
