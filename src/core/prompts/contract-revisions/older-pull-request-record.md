# The review record on a pull request that predates saved stories

The follow-up filed while issue 2844's pull request was updated: that request failed this project's "PR raised with Infinitary's Careful review" check, because the app wrote the review record only while publishing a saved story, and `prepare_change` saves none for a branch whose pull request was already open.
`open_change.record` now says it covers that request too: the record ends the description a crewmate passes with `body` to replace it, the same way it ends a saved story's own region, and the refusal that turns a crewmate away from such a request names that way.
No new setting and no new rule: the record is still written only where the project's checks read one or the crewmate asks, and only while a passed review and accepted live proof cover the version the request is at.
The rule keeps one home, `open_change`'s `record` parameter description; the prompt and the other tools repeat nothing of it.
Growth: 22 tokens on the crewmate's fixed context, measured at one head both ways, on the tightest row, `claude direct-pr/reviewed`, 33,728 to 33,750 of its 33,792 budget, which keeps 42 tokens of room (`tests/crewmate-fixed-context.test.ts`).

## Served sentence ledger

`node scripts/served-sentences.ts` lists one altered sentence, on the tool and on the command help that bridges it.

1. tool `open_change` · `record`, and command `infinitary-change-axi open` · `--record`
   Before: On GitHub, add the review record to the end of the saved story when a failed check asks for it and the project's own workflow files do not name it.
   After: On GitHub, add the review record to the end of the saved story, or of the description you pass with body for a pull request that predates saved stories, when a failed check asks for it and the project's own workflow files do not name it.
   Mark: kept: the sentence still says all it did, and now names the second description the record can end.
