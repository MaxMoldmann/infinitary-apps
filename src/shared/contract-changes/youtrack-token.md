YouTrack rows: one more MCP row whose token is kept in Secrets.
`inf:integrations:youtrack` adds a YouTrack instance from its address and a permanent token, or keeps a new token for a row YouTrack signed out; its answer never carries the token.
A row of the integrations view may carry `youtrack: true`, which Settings reads to ask a signed-out row for a new token.
A view whose home does not list this change gets the field left out and never sends the request, since its strict view knows no such field.
