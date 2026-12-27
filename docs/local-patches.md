# Local patches

A copy run from source can keep changes of its own and still move forward with updates.
The changes live in a queue of named patches in `local-patches/`,
which nothing tracks and an update never sees,
and the tool in `scripts/local-patches.ts` applies them again on each new upstream commit.
`pnpm local:patches` runs it.

This serves a copy run by `pnpm dev` (`docs/alpha.md`, "Updates from source") and the builds someone packages from that copy.
It never serves the installed app: a signed, notarized release carries its own code, and editing that bundle breaks its signature.

## Why a queue rather than a branch

A branch with a rebase is the same three-way merge and needs no code.
The queue adds four things a rebase cannot:
a per-item intent and proving command,
retirement by git's patch id once upstream makes the change itself,
a lockfile that is regenerated rather than merged,
and one recorded state the app's own update path can read and drive.
A patch does not remove a conflict.
It makes each one small, named, reversible and proved, which is what makes an update cheap rather than free.

A change that adds something beside Pi, such as a second model runtime, is a patch; a change that removes Pi is a fork.
A fork is not maintained this way: every upstream change to what it replaced would come back as a conflict.

## The folder

`local-patches/` holds one mailbox patch and one metadata file per concern, and one state file the tool alone writes.

```
local-patches/items/01-jcode-runtime.patch
local-patches/items/01-jcode-runtime.json
local-patches/items/02-jcode-docs.patch
local-patches/items/02-jcode-docs.json
local-patches/state.json
```

The file names sort into the order the items apply, and a save numbers its item after the highest here, so an item saved onto a queue with a gap or a duplicate number still applies last.
An item's metadata names what the tool and a person need:

- `name`: a few lowercase words joined by hyphens, from the file names, and what `drop` takes.
- `intent`: why the change exists, as a phrase that follows "It is there to", such as `run model sessions through Jcode`.
- `files`: each tracked file the change touches.
- `prove`: the command that proves the concern on a new base, such as `pnpm test src/core/pi`; empty when it has none.
- `retires`: how an upstream change makes the item obsolete, in one phrase.
- `packages`: it changes dependency inputs, so the tool regenerates the lockfile after applying it.
- `commits`: each local commit it was saved from, by subject and git's patch id.

The tool adds `local-patches/` to `.git/info/exclude`, which is this copy's own and is never fetched, so no tracked file changes and an update never carries, removes or conflicts with the queue.
The queue is the only state: the folder copied aside and put back makes the same update run the same way.

## The commands

```
pnpm local:patches save <name> --intent <phrase> [--prove <command>] [--retires <how>] [--from <commit>]
pnpm local:patches update [--to <commit>] [--no-prove] [--no-install] [--rollback]
pnpm local:patches status
pnpm local:patches continue
pnpm local:patches abort
pnpm local:patches back
pnpm local:patches drop <name>
```

`save` turns the commits the copy has that the branch it follows does not into one item.
It refuses a copy with no such commits, and an update that is under way or stopped.
A change of two concerns is two items with two intents and two proving commands: they are saved one after another as each concern's commits are made.

`update` fetches the branch the copy follows, resets the copy to its newest commit and applies each item in order with `git am -3`, so git's three-way merge does the carrying.
It turns on `rerere` in this copy's own git config, so a conflict resolved once resolves itself the next time.
The state records as the upstream commit the one the copy is built on, never a fetched tip it does not hold, so `update --to HEAD` after a commit of your own keeps the base where it was.
It applies nothing over edited files, and it puts the copy back when an install or a proving command fails.

An item whose change the new commit already carries is skipped, and the commit that carries it is named; the item is found by git's patch id, which is the same whatever the base.
A lockfile hunk is never carried:
the item's patch leaves `pnpm-lock.yaml` and the other lockfiles out,
the tool runs `pnpm install --lockfile-only` with pnpm's repeat-install shortcut off (`LOCKFILE_INSTALL`),
and it amends the item's commit with the regenerated file.
So an upstream lockfile change and a local package change never conflict.

`status` names each item with its intent, files, proving command and retirement rule, whether upstream already carries it and in which commit, and where the copy stands.
`drop` retires one item: its files leave the queue, and the tool applies the rest again on the upstream commit the copy is built on.
`back` returns the copy to the last state an update finished in.

## A conflict is a stop, not a failure

A patch that does not come across stops the update naming the item, the file it met and the intent it serves.
The copy is then mid-apply, with git's conflict markers in the file, and does not run the app until the person decides:

- resolve the file the way any conflict is resolved, `git add` it, and run `pnpm local:patches continue`.
  The tool finishes the item, runs its proving command, applies the rest and records the new state.
- run `pnpm local:patches abort`, which puts the copy back exactly as the update found it: git's apply abandoned and the head reset to the commit it ran, the queue untouched.
- run `pnpm local:patches back` when an update has finished before and the copy should return to that state.

An update the app starts leaves the copy mid-apply the same way,
but starts the app from a saved copy of the commit it ran (`scripts/dev-starter.ts`),
so the first mate can resolve the main copy while the app keeps running.
The saved copy is a git worktree with the main copy's packages linked in, and it is removed when the app ends.
Once the queue is at the new commit, the starter installs, prepares and starts the app again; if that fails, it says to run `pnpm install`, then `pnpm dev`.

## Update and restart in the app

The app offers Update and restart on a copy that carries a queue, and drives it (`src/core/update/sourceUpdates.ts`, `scripts/dev-starter.ts`).
The starter writes the queue's digest and how many items it holds into its session,
so the app knows the copy's own commit is that queue applied;
an item added since the last start,
or a commit made by hand,
is not,
and the row says the copy cannot move forward until it is saved or set aside.
An offered update hands the starter its request with the same digest, and the starter applies the queue itself before installing and starting again.
A patch that does not come across leaves the copy mid-apply and starts the app from a saved copy of the commit it ran, and the update row says which patch it was and what that patch is for.
The row also says how many local patches the copy carries, so the person knows what the update re-applies.

Nothing about this reaches an installed copy.
A copy updated from a release keeps its signature and its channel, and needs none of this.

## Adding the first items

The Jcode change is the queue's first user, and it is one item: its 96 commits are one concern, the runtime beside Pi with its config, docs and tests.
Its intent and proving command are the item's own, and its `retires` names the upstream change that will make it unnecessary.
Once an item's change merges upstream, the next update names the commit that carries it and skips it, and `pnpm local:patches drop <name>` retires it for good.
The skip is decided by the commits the update moves over:
an item still in the queue after its change has moved into history applies again on the update after that,
so drop it once upstream carries it.
