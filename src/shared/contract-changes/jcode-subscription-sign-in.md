Adds the optional `alsoOn` list to a provider view, naming `jcode` where Jcode signs the provider's accounts in beside its own sign-in (Claude and Grok on this computer).
Adds the optional `backend: "jcode"` to `inf:accounts:add`'s options, which signs the new account in through Jcode instead of the provider's own sign-in.
A side without the change ignores both: its provider chip offers today's sign-in alone, and an account row the new side recorded as `jcode` reads by its `backend` field as before.
A request that names a computer that runs work with `backend` is refused, since only this computer offers the choice.
