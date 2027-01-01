# A YouTrack row's mark file

A YouTrack row is an MCP server saved in `integrations/mcp.json` like any other, at the instance's own MCP address (`<instance>/mcp`), with nothing in its entry that says it is YouTrack's.
`integrations/mcp-youtrack.json`, 0600 beside it, names each such row: `{"rows": [{"id", "base", "token", "account"?, "signedOut"?}]}`, where `id` is the row's server id, `base` the instance's address, `token` the Secrets reference of its permanent token (never the token), `account` who the token is and `signedOut` that YouTrack refused it.
It is written when a row is first marked, and a file whose last row was removed holds an empty list (`YouTrackStore` in `mcpYouTrack`; `docs/integrations.md`, "YouTrack").

`mcp.json` keeps the shape it had, so an older build, which reads it strictly, reads every server whole.
An older build never reads the mark file, so a YouTrack row there is an ordinary web MCP server that asks for a sign-in: it lists no tools and offers Sign in again, which tries the instance's own sign-in page, and Remove does not forget the token, which stays in Secrets as a hidden entry until this build removes it.
The row's rules and its Always allow are kept as any MCP row's are.

This build writes a row's mark before the server it marks, so a stop between the two leaves a mark no server has, and the next start forgets it and its token.
A file that cannot be read, or holds a field this build does not know, is left as it is and no row is written or forgotten through it: a row it held is then an ordinary row that is signed out until the file is readable again.
