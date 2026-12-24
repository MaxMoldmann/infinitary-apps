# The captain's click can allow one task to push the default branch

The captain asked that telling a crewmate to push the default branch be easy, and picked a click on the card the crewmate raises.
Every crewmate is now told, in a paragraph of its own, the one exception to never pushing a default branch from its shell: on a direct push the captain asked for, put up a decision card with `allows.gate` `default-branch-push`, and push only after the click.
`emit_card`'s `allows` description names that gate too: it stops no call, lets this task alone push the default branch, and the app draws what it allows.
The paragraph is the rule's one home in the crewmate prompt, and the `allows` description its home on the card tool; merging and working branches are unchanged.
The Firstmate's core and fixed context gain no rule; a crewmate's prompt grows by about 100 tokens and the description by about 40.
