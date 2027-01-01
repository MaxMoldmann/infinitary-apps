# integration-add names a YouTrack instance and its setup

Part 1 of the approved plan for a YouTrack connection (the captain chose "An MCP server row with a permanent token"): the first mate's `integration-add` with kind `mcp` and a YouTrack instance's own address puts up a card whose click opens YouTrack's setup in Settings → Integrations, with the name and address filled in, and it never takes a token.
A permanent token is made in the captain's YouTrack profile and pasted in the setup alone; a call that gives `token` is refused with words saying so.

What the first mate is now told, in `integration-add`'s line (its one home):

- A YouTrack instance is an `mcp` kind whose `runs` is the instance's own address.
- Its card opens YouTrack's setup for the captain's permanent token, beside Slack's, X's and Discord's.

No other sentence changes; the line grows by about 30 tokens (characters / 4).

The one altered served sentence, marked:

- Kept, meaning unchanged and widened: "… Slack's being https://mcp.slack.com/mcp and X's https://api.x.com/mcp; optional host): …" now reads "… Slack's being https://mcp.slack.com/mcp and X's https://api.x.com/mcp, and a YouTrack instance's being its own address, whose card opens YouTrack's setup for the captain's permanent token; optional host): …". The closing "The sign-in, a bot's token and a provider's key are always theirs." is unchanged.
