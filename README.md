# echo-context

`echo-context` is ECHO's standalone context-layer package and daemon. It owns
coding-session capture, normalization, append-only SQLite storage, bounded
retrieval, readiness health, and the six read-only context MCP tools sealed in
`context-tools.v2.json`.

It intentionally does **not** contain product coordination, Slack, backlog
workers, enrichment loops, or permanent raw filesystem-change capture.

## Runtime model

The daemon opens a compact checkpoint table before starting capture watchers.
Codex and Claude Code resume from those checkpoints and catch up through
coalesced, capped, serial queues. Health stays `starting` or `catching_up` until
that work completes. SQLite retrieval is paged and has hard row, stored-byte,
and scan-page budgets; free-text search advances through bounded keyset pages.

Defaults:

- home: `~/.echo-context`
- database: `~/.echo-context/data/context.db`
- MCP: `http://127.0.0.1:38478/mcp`
- health: `http://127.0.0.1:38478/healthz`
- record of recent tool calls: `http://127.0.0.1:38478/mcp/recent-calls`
- live capture: Codex and Claude Code only
- historical compatibility: migrated Cursor events remain queryable and normalized

The HTTP server refuses non-loopback binds. Runtime configuration is isolated
under `ECHO_CONTEXT_*`; it does not inherit Project_echo product secrets.

## When a session file changes

A session file is known by its inode. Touching it, appending to it, or a
reboot that gives the disk another device number never makes capture read it
again from the start. A file is read again only when it was replaced by
another file, cut short, or rewritten before the point capture had reached.

On such a re-read every turn is compared with what is already stored for the
file. A turn that is already stored is not stored again, wherever it now sits
in the file, and `wait_for_new_turns` does not report it. Any other turn is
stored beside what is there. A first read stores events under the same ids as
0.1.0-beta.11, so the two versions can take turns on one database.

A stored event is the same turn when both of these hold:

1. It says the same: the same text and the same metadata. Everything stored
   is compared except where the turn sat and when it was read (`turn_index`,
   `byte_offset`, `mtime`, `source_generation`, and `project` and
   `session_id`, which come from the file's path); what was sampled from the
   disk at that time (`git_state`, `branch`, `canonical_root`,
   `project_key`); and session state carried in from earlier records
   (`codex`, `history_mode`, `observation_kind`), which changes when Codex
   rewrites a file without its copied history; which extractor read the file
   (`source_app`); and two counts only earlier versions wrote
   (`tool_call_total`, `tool_calls_truncated`).
2. It is that turn. If the stored event carries a provider turn id, the
   turn's id must be equal and time plays no part. If the stored event has no
   id, it must be stored within one second of the turn, and one stored event
   stands for one turn only: a second turn that says the same within that
   second has to find an event of its own, or is stored.

The order of concern is: never lose a turn that is new or changed; then never
report an unchanged turn as new; a turn stored once more is the lesser fault.
So whatever is not surely the same turn is stored, at its own time, which a
waiter that has read the file is already past. These are stored once more on
a re-read by design:

- A turn whose provider turn id changed, or that was stored with one and no
  longer has it.
- A turn without a turn id whose time moved by more than a second, or whose
  stored time ran more than a second ahead of its own because thousands of
  events before it shared one timestamp and have since left the file.
- A turn first stored in two segments, because the session paused for more
  than a minute: it is stored as one whole turn.
- A Codex turn with tool calls that 0.1.0-beta.10 or earlier stored. Those
  versions kept only the name of each tool call; the new event also carries
  its arguments and output.
- Events of one file beyond the 100,000 stored events capture keeps in mind
  for the files it is re-reading. Capture logs
  `stored_turns_not_all_remembered` once for such a file, with the counts.

Known limits:

- A new turn, with a turn id or without, is not stored when all of these
  hold: the daemon restarted after the file's last re-read; the turn says the
  same as a stored turn of the file that has no id; and the turn's own time
  is earlier than the turn before it, so that it would be stored within a
  second of that stored turn.
- A new turn that says exactly the same as a stored event without a turn id,
  within one second of it, is taken to be that event's turn when that turn
  has left the file: nothing is stored for it and, if it carries a turn id,
  the id is not recorded. If that turn is still in the file further down, it
  is the one stored once more.
- Two segments of one turn that say exactly the same, with no tool call in
  either, are one stored event after a re-read.
- If 0.1.0-beta.11 is killed part-way through a re-read and this version
  finishes it, and every stored event of the file lies within one second (a
  short file, or a fork's copied history at one timestamp), the turns without
  a turn id that were still to come are stored once more and reported as new,
  as that version would have done itself.
- If this version is killed part-way through a re-read and 0.1.0-beta.11
  finishes it, that version stores every turn of the page it resumes in once
  more.
- A change to an early turn that keeps the file's inode and length is not
  noticed, whether or not the file's modification time moves: capture proves
  the file's length and the last page it read, not the whole file.
- One record larger than a read window is stored as raw fragments, each with
  its byte range. If part of such a record changes, only the changed fragments
  are stored again, in a second group. A reader rebuilds the changed record by
  taking, for each byte range of the same file and record start, the fragment
  with the highest `source_generation`. If a range later changes back to
  earlier bytes nothing is stored, so that rule then returns the version in
  between; every version's bytes remain stored.

## Logical activity model

The event ledger remains append-only: every physical source observation is
preserved under its original stored ID. Codex and Claude Code capture stable
logical-turn identity, original occurrence time, observation time, thread
lineage, initiator, and canonical project identity when their source records
provide that evidence. Ambiguous evidence stays `unknown`; capture never
reconstructs identity from matching text.

A turn is one logical conversational turn: `(provider, logical_turn_id)`. A
long turn is stored as several segments, each a row with its own ID that
`get_atoms` returns. A segment is known by where it ends in its source file and
what it says there: the same place read twice is one segment whichever read
stored it, the same words further on are another, and a turn whose text, tool
calls or thinking changed in place is listed once for each version. Capture
compares more than a reader does: it stores a turn again when any metadata
that comes from the turn has changed, such as its model, and those rows are
one version, listed once. Of two
versions, the later read is the row with the higher `source_generation` in
its metadata; a first read has none. If a turn changed back to an earlier
text nothing new was stored, so the later read is then not the current text. A copy in
another file, and a row stored before places were recorded, is known by its
text.

`find_clusters` folds raw observations onto segments before grouping, never
treats a later inherited copy as new activity, and reports the three counts
separately: `unique_turn_count` (turns), `segment_count` (the IDs a group
lists) and `raw_observation_count` (stored rows). If a bounded scan contains
only inherited observations, one representative is retained and evaluated at
the turn's original occurrence time. A row without a provider turn ID is its
own turn.

## Discovery

`find_clusters` lists what happened in a time window by the identity each row
stored, and by nothing else:

- `group_by: "thread"` (the default): a root thread with its sub-agents, per
  project and app. Rows that name no thread, such as commits and meeting
  notes, are listed together per project and app.
- `group_by: "project"`: every row of a project, with a `repo_path` that can
  be passed back to scope later retrieval. Rows that stored no project are
  listed together.

Every turn, commit and note in the window is in exactly one group of each
view. Groups are ordered by their newest row. Nothing is ranked, labelled or
left out, and no row is given a project or thread it did not store. Rows that
no provider reads are not listed. `get_atoms` reads any of them by ID. Search
finds coordination rows only when given a `coord:` source, and finds neither
the fragments of an oversized record (`wait_for_new_turns` returns those for
their exact source) nor raw file notifications.

A thread group may carry `unanswered_question_atom_id`: its last turn in
that window and project, where a person is known to have started it and the
assistant's last text there ends with a question mark. An answer after the
window or in another project is not seen, and rows from earlier releases, which
do not say who started a turn, never carry the field. It is a fact about those
rows and does not move the group.

Each group reports its counts, source coverage, a time range, and a few
representative IDs (the newest row of each app, then the newest rows). Group
pages use the top-level `next_cursor`. A group larger than its representatives
has a `membership_cursor`; the representatives plus its member pages are the
whole group, each ID once. A cursor freezes the resolved window and fails
closed if the rows in it changed.

Historical git commits are listed under their project, in a group of their
own. Earlier releases also attached a commit to the Claude Code session that
had touched the same file; that link is gone. On the ledger measured before
the change it existed in 353 day-window clusters holding 2,630 commits, all
captured before 17 July 2026, and nowhere since. The commits and the sessions
are all still stored and reachable: by `search_memories` (a SHA, a path, or
`source_app: "git"`), by `find_clusters` for the project, and by `get_atoms`.

Run the synthetic fork/copy regression benchmark with:

```sh
node --import tsx tools/benchmark-context-topology.ts
```

It is a deterministic synthetic regression, not a substitute for capture and
SQLite integration tests. It verifies raw-ledger preservation, logical
collapse, canonical project scope, seven thread groups, complete
`find_clusters` → `get_atoms` hydration, wire size, and bounded latency under
a 10× inherited-copy stress case.

## Search and reading

`search_memories` finds rows by a literal substring. A match carries the row's
content and its short scalar metadata (ids, paths, times) and names the other
metadata keys in `metadata_omitted`; `fields: ["content", "metadata"]` returns
whole metadata instead. A page holds as many matches as fit one 80,000-byte
result and `next_cursor` continues it.

`get_atoms` returns rows as stored, up to 100 IDs a call. It reads each row's
id and timestamp first and its body only when the page has reached it, so a
call holds one stored row and one result at a time however many IDs it is
given. When the page fills, repeat the same IDs and options with
`next_cursor`. `atoms_missing_ids` do not exist; `atoms_deferred` existing
atoms wait behind `next_cursor`. An atom larger than one result comes back
clipped and marked in `truncations`; sending that ID alone with `offset: 0`
and following `next_offset` returns all of its JSON text, piece by piece.

The daemon serves `/mcp`, `/healthz` and `/mcp/recent-calls`, each only to a
request whose Host is its own loopback address, and no other path.

## Agent instruction ownership

This repository is the canonical source for the `using-echo-mcp` skill. The
source sync operator installs the same reviewed skill bytes directly for Codex
and Claude Code and refreshes only their managed ECHO banner blocks:

```sh
npm run sync:agents -- --mcp-url http://127.0.0.1:<live-port>/mcp
npm run check:agents
```

The operator does not configure Cursor, import product workflows, or use
`Project_echo` as an intermediate source. Agent-global synchronization is an
explicit operator action rather than a side effect of candidate daemon
installation.
The first sync fails closed unless an explicit loopback MCP URL is supplied or
the canonical registry already contains one; it never guesses a live port.

Founder-live version journals remain mutable release evidence outside Git.
Their selector registry lives at
`~/.local/share/echo-context/state/dogfooding-journals.json`; journal payloads
live beside the exact accepted release under
`~/.local/share/echo-context/releases/`. The installed helper validates the
live runtime version and artifact digest before resolving or appending to the
Codex or Claude shard. Missing mappings require founder confirmation and an
explicit accepted-release journal path. Customer installs with no enabled
registry are unaffected.

## Adapter incubation boundary

The provider registry holds one definition per provider: its app name, the
reader for its stored rows, and, when it captures, its startup priority and
factory. The app name is the provider's only name. Capture writes it on every
row it stores as `metadata.source_app`; storage keeps it in one indexed column;
`source_app` filters, most-recent lookup, waits and normalization all go by
that value, so a session directory may be anywhere. A row stored before the
name was recorded is told by its source path, which is how Cursor, Git and
Granola rows and earlier Codex and Claude Code rows are still read.

Core normalization accepts the list of readers from that outer layer; it does
not import the registry or capture code. Concrete extractor code loads only
when its provider starts. Codex and Claude Code capture. Cursor, Git, and
Granola are read-only definitions, so historical data stays readable without
silently activating provider access or background work.

The runtime starts enabled capture registrations sequentially and stops them in
reverse order. Adding an incubating source here does not make it an Echo Brain
operational adapter: this package owns only capture, normalization, storage, and
retrieval. Product actions, credentials, coordination, and client-facing
capability selection remain outside this boundary.

Every current TypeScript file under `src/` is part of the package build closure.
Retired incubation prototypes stay recoverable in Git history instead of living
as dormant source. The immutable item-135 parity records describe the accepted
extraction baseline; their operator replay materializes that exact Git commit.
They are not a requirement to retain every historical file in the current
package.

## Install the technical preview

The beta is distributed from the
[GitHub prereleases](https://github.com/EchoBrain-org/echo-context/releases),
not from the npm registry. For `0.1.0-beta.12`, download all three assets from
the same release:

- `echo-context-0.1.0-beta.12.tgz`
- `echo-context-0.1.0-beta.12.tgz.sha256`
- `beta-release-manifest.v1.json`

The manifest binds the version and tag to the reviewed source commit, tarball
SHA-256, runtime manifest, local CI, independent review, and package smoke.
Verify the downloaded tarball before installing it. On Linux use
`sha256sum -c`; on macOS use `shasum -a 256 -c`:

```sh
sha256sum -c echo-context-0.1.0-beta.12.tgz.sha256
# macOS: shasum -a 256 -c echo-context-0.1.0-beta.12.tgz.sha256
```

On Windows PowerShell:

```powershell
$expected = (Get-Content .\echo-context-0.1.0-beta.12.tgz.sha256).Split()[0].ToLower()
$actual = (Get-FileHash .\echo-context-0.1.0-beta.12.tgz -Algorithm SHA256).Hash.ToLower()
if ($actual -ne $expected) { throw "ECHO Context tarball checksum mismatch" }
```

Use the reviewed Node `22.22.1` and npm `10.9.4`. Install the tarball into a
new local consumer directory; do not run `npm pack` or rebuild it:

```sh
node --version
npm --version
mkdir echo-context-preview
cd echo-context-preview
npm init -y
npm install --save-exact /absolute/path/to/echo-context-0.1.0-beta.12.tgz
./node_modules/.bin/echo-context version
./node_modules/.bin/echo-context daemon run
```

On Windows PowerShell, use the `.cmd` launcher for every ECHO Context CLI
command:

```powershell
.\node_modules\.bin\echo-context.cmd version
.\node_modules\.bin\echo-context.cmd daemon run
```

Keep the foreground daemon terminal open. In another terminal, verify it and
register the loopback MCP endpoint:

```sh
./node_modules/.bin/echo-context status
codex mcp add echo --url http://127.0.0.1:38478/mcp
claude mcp add --scope user --transport http echo http://127.0.0.1:38478/mcp
```

The Windows status command is:

```powershell
.\node_modules\.bin\echo-context.cmd status
```

If the MCP client already has an `echo` entry, update or remove that entry with
the client's own MCP command before adding it again. Start a fresh client
session, or reconnect its MCP servers, after changing the endpoint.

Installing the repository-owned usage skill and managed ECHO banners is a
separate, explicit action:

```sh
node ./node_modules/echo-context/tools/sync-agent-instructions.mjs --mcp-url http://127.0.0.1:38478/mcp
```

This preview supports foreground `daemon run` on Linux, Windows, and macOS.
There is no systemd or Windows Service installer. Managed background
installation remains macOS launchd-only, and Cursor live capture remains
retired. The supported live capture adapters are Codex and Claude Code.

## Continuous integration

Pull requests into `main` and pushes to `main` run the canonical read-only
source gate on the reviewed Node `22.22.1` and npm `10.9.4` toolchain. The gate
is also available locally from a clean, committed worktree:

```sh
npm run ci
```

That command verifies the exact toolchain, installs and verifies the pinned
secret scanner, snapshots and scans complete remote Git history plus the
candidate commit, runs a clean dependency install, type-checks, lints, runs the
ordinary test suite, and checks Git object integrity. Temporary scanner files
are removed before it returns.

The separate onboarding workflow proves the portable, manual-daemon path on
fresh hosted runners:

| Runner       | Architecture | Portable proof                                                                            |
| ------------ | ------------ | ----------------------------------------------------------------------------------------- |
| Ubuntu 24.04 | x64          | tarball install, loopback daemon, Codex + Claude live capture, MCP retrieval |
| Windows 2025 | x64          | tarball install, loopback daemon, Codex + Claude live capture, MCP retrieval |
| macOS 15     | arm64        | tarball install, loopback daemon, Codex + Claude live capture, MCP retrieval |

Each lane packs once, installs that disposable tarball into an isolated local
consumer, starts the installed `dist/cli.js` against scratch state, writes new
Codex and Claude Code turns only after health is green, and retrieves both
through search and `find_clusters`. The tarball never leaves the
runner and is not a release or promotion artifact. Windows process termination
is forceful, so that lane proves bounded teardown and scratch cleanup rather
than graceful signal handling.

This matrix does not install a background service. Native `launchd`
installation remains macOS-only and stays in the explicit local promotion
workflow; this package has no systemd or Windows Service installer. The manual
beta workflow remains a read-only hosted tag-and-source validator, while beta
artifact construction, promotion smoke, tagging, draft creation, and
publication remain explicit local operator actions.

## Deeper checks before a release

Three checks are not part of `npm run ci`. Run each, once, on the exact commit
to be released, one at a time:

```sh
VITEST_MAX_FORKS=4 VITEST_MAX_THREADS=4 npm run verify:guarantees
npm run verify:operator -- --previous "$PREVIOUS_RELEASE_PREFIX"
npm run verify:search -- "$DATABASE"
```

`verify:guarantees` breaks one rule at a time in a scratch copy of the tree
and requires the test named for that rule to fail. Its last line must read
`N of N violations caught`; the table above it gives, for each rule, the test
that failed and the first line of its failure. Read that line: a named test
that failed on an error unrelated to the rule is not proof. A test that ran
out of time does not count unless its entry says `byTimeout`. One
invocation runs each test file's unmodified baseline once (about 13 minutes
on an 18-core Mac). Do not split it into batches, which repeat the slowest
baseline in each; while editing, run the affected rules alone with
`--only '<regex of ids>'`. `ANCHOR LOST` means a refactor moved the code a
violation names: point the entry at the new code, do not delete it.

`verify:operator` installs the package built from this commit into a scratch
home and drives the real CLI through install, upgrade, interruption, restore
and uninstall against a stand-in for `launchctl`, then runs every command
block of "Install, upgrade and restore" below as printed. `--previous` names
the prefix of the installed previous release, which is only read; without it
the "previous" version is a second copy of this build and the step that needs
an older schema is skipped, so that run does not prove a version transition.
It exits 0 only when every step passed. It does not exercise the real
`launchd`: `--real-launchd` does, and needs the owner's approval.

`verify:search` checks search on a real history. It copies the database at
`$DATABASE`, which it only reads, to a scratch folder it removes at the end.
It then compares what search returns with a plain reading of every row, and
times a search for text that is nowhere, which reads the whole history. It
exits 0 only when every result agrees, the median time is within 5 s and no
search held the process for over 1 s. It prints counts and times, never text.

`npm run replay:extraction` is none of these: it replays the frozen item-135
extraction evidence from Git history and says nothing about the current tree.

## Beta release gate

The minimum beta gate publishes one GitHub prerelease from one reviewed,
smoke-tested tarball. It does not publish to npm and it does not promote or cut
over a live daemon. `0.1.0-beta.6` predates this gate;
`0.1.0-beta.7` is the first candidate governed by it.

The one-time repository policy is part of the gate: create a `beta-release`
environment with at least one named user reviewer, prevent self-review, disable
administrator bypass, add exactly one selected tag rule named
`v*-beta.*`, and keep the environment free of secrets. Enable immutable
releases for the repository. `beta:draft` and `beta:publish` fail closed when
the machine-readable parts of that policy drift, and publication also requires
GitHub's approval history to name a configured reviewer other than the run's
triggering actor. On GitHub Free, Pro, and Team, required environment reviewers
are available only while this repository is public; re-check the account plan
before making it private.

First update the package, shrinkwrap, and `src/version.ts` to one new
beta version, and add its notes as `release-notes/<version>.md`; `beta:stage`
refuses a version without that file. Merge its feature branch only after
GitHub's `verify` check and an independent approval pass on the exact
branch-head commit. Once that commit is reachable from `origin/main`, check out
that reviewed commit and stage it:

```sh
npm run beta:stage
```

`beta:stage` refuses a dirty tree, an unmerged or unreviewed source commit, a
stale approval, a failed or foreign `verify` check, a reused version, or an
existing release directory. It runs canonical CI, invokes `npm pack` exactly
once, and installs and smokes that tarball exactly once in a new durable prefix.
The command prints a canonical result containing the release root, source SHA,
artifact SHA-256, and promotion-receipt SHA-256. A failed root is preserved as
evidence and cannot silently be rebuilt under the same identity.

The tarball holds its own dependencies. npm applies a shrinkwrap only to a
package whose registry metadata announces one, so a tarball installed from a
file would otherwise get whatever versions its ranges allow that day. The
build refuses unless `node_modules` is the tree `npm-shrinkwrap.json` pins
(install it with `npm ci`, as a real folder: npm bundles only part of a linked
one), and the package smoke refuses a tarball that lacks a pinned package and
an installed tree that differs from the shrinkwrap in either direction.

The shrinkwrap pins what npm fetched; `bundled-dependencies.json` pins what is
bundled, as a count and digest of each dependency's files as npm would pack
them. The build refuses, naming the package, when a file under `node_modules`
is not the pinned one, and lists every bundled file in the artifact manifest,
so the artifact digest covers them. After a reviewed change of the
shrinkwrap, run `npm ci` and `node tools/pinned-dependencies.mjs --pin`, and
commit both.

The native SQLite module is bundled as source; npm runs its install script,
which downloads the prebuilt binary for the platform or builds it. Nothing
pins that binary before the release is installed: not the shrinkwrap, whose
integrity is of the source package, nor the artifact digest. From the one
installation `beta:stage` makes it is covered by the promotion receipt, whose
installed-tree digest holds its content, and so by the reviewed receipt digest
and by every `install`, `upgrade` and start.

Create a GitHub draft from those exact local bytes, substituting the absolute
`release_root` emitted above:

```sh
npm run beta:draft -- --release-root /absolute/path/from/beta-stage
```

This re-verifies the local tarball, installed tree, receipt, review, and CI
evidence; creates and pushes the exact annotated beta tag; creates a draft
prerelease containing only the tarball, checksum, and sanitized
`beta-release-manifest.v1.json`; downloads those assets again to verify the
remote draft; then dispatches the hosted gate and records the exact returned run
ID. The `beta-release` environment requires a second person to approve that
run. The hosted job creates no deployment record and performs no dependency
install, build, package smoke, artifact transfer, release access, or mutation.
It validates the checked-out tag, package version, `main` ancestry, latest
`verify` result, and current independent pull-request approval.

After the `beta-release-gate` run succeeds, publish the same draft by copying
the two confirmations from `beta-stage-result.json`:

```sh
npm run beta:publish -- \
  --release-root /absolute/path/from/beta-stage \
  --confirm-source-sha REVIEWED_40_HEX_COMMIT \
  --confirm-artifact-sha REVIEWED_64_HEX_TARBALL_SHA256
```

Publication refuses to proceed unless GitHub immutable releases are enabled,
the independently approved environment is still configured for beta tags, the
exact recorded hosted run succeeded on the same source, GitHub records an
approval from a configured reviewer other than the triggering actor, and the
local and re-downloaded remote manifests are byte-identical. It changes only
the existing GitHub draft to a prerelease, then proves the published release is
immutable and revalidates its assets. It never rebuilds, reinstalls, or
reuploads the artifact. Immediately before making the draft public, it writes a
local intent bound to the release ID, gate run, source, manifest, and tarball.
If the process stops after GitHub publishes but before the local result is
written, rerun the same command to verify and finish that exact publication;
an already-published release without the prior intent is rejected.

Founder-live and later stages reuse the exact CLI, prefix, artifact digest, and
promotion receipt already recorded inside the durable release root. For the
operator examples below, set `EXACT_CLI` to that root's
`prefix/bin/echo-context`; do not resolve it from another installation.

## Install, upgrade and restore

A managed installation is four things, each with one owner:

| What | Where | Changed by |
| --- | --- | --- |
| The code | a release prefix that `beta:stage` installed and smoke-tested once | nothing, afterwards |
| Which code runs, and its configuration | `~/Library/LaunchAgents/com.echo.context.plist` | `install`, `upgrade`, `restore`, `uninstall` |
| The history | one database, named by the plist | the daemon; `upgrade` and `restore` while it is proven stopped |
| An upgrade in flight, and the way back | `~/.echo-context-authority/com.echo.context.upgrade.json`, one backup file, and one folder for each time a restore replaced the database | `upgrade`, `restore` |

There is one launch agent, one home and one database. Every command below
takes `--label` for a second, isolated installation (a rehearsal on a copy,
another port); the default is `com.echo.context`.

### First installation

```sh
"$EXACT_CLI" install \
  --expected-artifact-digest "$REVIEWED_ARTIFACT_DIGEST" \
  --expected-promotion-receipt-digest "$REVIEWED_PROMOTION_RECEIPT_DIGEST"
"$EXACT_CLI" status
```

`install` verifies the package against its promotion receipt (its own files,
the tarball, the Node executable and every file of the installed prefix),
creates the database if there is none, writes the plist, starts the service and
accepts it only when version, per-install nonce, artifact digest, receipt
digest and database id all match, the launchd process owns the listening
socket, no component is `unhealthy`, and the service either reports `healthy`
for three consecutive probes or has reported `catching_up`, as one process,
for 30 seconds. After that, every start verifies the
release against the receipt its plist names (the package's own files, the Node
executable's path and version, and every file of the installed prefix, the
bundled dependencies and the native SQLite binary among them) and checks the
database id; a changed file anywhere in the prefix keeps the service from
starting. Only the tarball is left to `install` and `upgrade`, so it may be
tidied away once the release is installed (not that of 0.1.0-beta.11 or an
earlier release, which checks its tarball at every start). A database an older version left is first
backed up to `<home>/backup/context.before-install.db`, checked, and then
migrated. Runtime options (`--home`, `--db`, `--port`) and capture options
(`--no-capture-codex`, `--no-capture-claude`, the two session-folder options)
are written into the plist. `install --replace` with only the two digests
keeps all of them, as the plist has them: the shell's environment and the
defaults play no part, so an agent on another port or home stays there. It
changes only the options it is given, and it refuses another `--home` or
`--db`, which would start the agent on another database and leave its history
behind, unless `--switch-database` is given too. `--replace` under a label
that has no installed agent is refused: there is no port, home or database to
keep.
`--health-timeout SECONDS` sets how long the service gets to start (default
300). The deadline answers "did the right program start and open the
database", not "has capture caught up": a service that has been `catching_up`
for 30 seconds is accepted, the command says so, and `status` reports
`healthy` when the catch-up, which can take many minutes over a long history,
is done. The 30 seconds are there because providers are caught up one after
another: one that has not begun cannot yet report that its capture fails, so
a service is not taken at its first answer. They still cannot see a provider
that begins after a longer catch-up, so after "still catching up" watch
`status` until it says `healthy`. A deadline shorter than 30 seconds accepts
only `healthy`. A service that is unreachable, another artifact, `unhealthy`,
restarted within the 30 seconds, or catching up while one of its components
reports `unhealthy` (a provider whose capture is failing) does not count as
started, and at the deadline that is a failure.

`install` refuses, before it changes anything, while another agent of this
package names the same port in `~/Library/LaunchAgents` and is enabled or
loaded: whichever started first at a login would take the port. The message
names the agent and the two commands, in the order they must run, since
`disable` alone leaves a loaded agent loaded:

```sh
launchctl bootout gui/$(id -u)/com.echo.context.live   # "No such process" is fine
launchctl disable gui/$(id -u)/com.echo.context.live
```

A plist there that cannot be read is refused too, by its path; a folder or a
dangling link with that ending is passed over.

`install` also refuses a label, a home or a database that an unfinished
upgrade names in its record, whichever label that record is for: it would
start a service on a database that `restore` or `upgrade` is still to write.
The message names the record and the two commands that finish it.

To bring in a database from elsewhere (an old `echo.db`, a copy for a
rehearsal), copy it with SQLite to where no database is yet, and install on
the copy. The first command stops the line when a database is already there,
so nothing is written over:

```sh
test ! -e "$HOME/.echo-context/data/context.db" &&
  mkdir -p "$HOME/.echo-context/data" &&
  sqlite3 "$SOURCE_DB" ".backup '$HOME/.echo-context/data/context.db'"
```

Capture is enabled by default for Codex and Claude Code. A missing source is
reported as optional/absent, while an existing unreadable source is unhealthy.
Cursor live capture is retired; its stored rows stay readable.

### Upgrade

Stage the new release (`beta:stage`), then run the new version's CLI:

```sh
"$EXACT_CLI" upgrade \
  --expected-artifact-digest "$REVIEWED_ARTIFACT_DIGEST" \
  --expected-promotion-receipt-digest "$REVIEWED_PROMOTION_RECEIPT_DIGEST"
```

The configuration is read from the installed plist and carried forward; there
is nothing to retype. In order, and recording each step:

1. Refuse, with the service still running, unless the artifact verifies, no
   other agent can start on the port, the database's log belongs to it, its
   schema is not newer than this version, the installed release could be
   returned to (it is checked as it checks itself at a start, see below), the
   backup folder can be written, and there is room for the upgrade and for one
   return from it: twice the database beside the backup (the backup, and the
   copy a return keeps) and once more on the database's volume (a restore
   writes the whole database through its log). On one volume that is three
   times the database.
2. Write the record: the previous plist in full, the new artifact, the
   database and backup paths.
3. Stop the service, disable its label so a login cannot start it, and prove
   three times that it is gone and nothing listens on the port.
4. Back the database up with SQLite's online backup to
   `<home>/backup/context.db` (`--backup-dir` puts it elsewhere). The copy must
   pass `quick_check` and hold the same schema version, row count and last row
   as the database. `quick_check` walks every page of every table and index,
   so it catches a torn or short write, a bad block and a broken free list; it
   does not compare index contents with their tables. On a 3.8 GB database the
   copy takes about 8 s and the check about 12 s. Only after this is the
   database written.
5. Migrate the database.
6. Write the new plist.
7. Start the service and wait, until `--health-timeout`, for it to answer as
   exactly this artifact on this database with no component `unhealthy`, and
   to report `healthy`, or `catching_up` for 30 seconds as one process.

If anything after step 2 fails, or the deadline passes, the command puts the
previous version back: it stops the new service, restores the backup into the
database file, writes the previous plist, starts it and waits for it with the
same deadline and the same test. It prints what it did, step by step, and
exits 1. It exits 0 only when the new version has started.

If the command is killed, run it again. It reads the record and continues from
the last finished step; the backup is never retaken once the database may have
been written. A second run after success changes nothing, unless another
release has been installed over it since. While an upgrade is
part-way, `upgrade` with another artifact and `install` are refused, and
`restore` returns to the previous version instead.

One backup is kept: the one the last upgrade took. A new one replaces it only
once verified.

### Restore: going back

```sh
"$EXACT_CLI" restore
```

returns to the version the last upgrade replaced, on the database as it was
backed up, whether that upgrade completed, failed or was interrupted. Run it
again if it is killed.

The rule it keeps: nothing writes the backup over the database without first
copying the database's files exactly as they are (`context.db`, and
`context.db-wal` and `context.db-shm` when they are there) into a new folder
beside the backup, with the service proven stopped, the copy synced and its
path written into the record. The copy is the first thing that touches the
stopped database: nothing opens it, in any mode, between the stop and the
copy, and what the command reports about the database is read from the copy.
Every such write has its own copy, and no command reuses or removes one, or
changes the file or the log in it. If the copy cannot be written, the
database is not touched and the command stops. Once the record says
`returned`, the database is not written from the backup again for that
upgrade, whatever has been captured into it since: `restore` and `upgrade`
then only put the plist back, start the previous version and wait for it.

The copy is a plain copy of files, so a database that SQLite can no longer
read is copied like any other and then replaced by its backup; a file SQLite
will not open, or will read and not write (one wrong byte in its header is
enough), is emptied in place first, so it stays the same file.

The stop is proven by launchd and the port. A process outside the label that
has the database open is looked for twice, without opening the database: the
writer row in the copy must not name a running process, and, as the last
thing before the write, after the backup has passed its check, the
database's file and log must still have the size and modification time they
had when they were copied. Either refusal leaves the database as it is and
the copy on disk; stop that process and run `restore` again.

Before it stops anything, it checks that it can finish: the backup is there
and is byte for byte the file the upgrade verified (by its SHA-256 in the
record), the backup folder can be written and has room for the copy, the
database's volume has room for the write, and the previous release would
start. That release is checked as it checks itself at every start, against
the receipt its plist names: its own files, its Node, every file of its
prefix and, for 0.1.0-beta.11 and earlier releases, the tarball it was
installed from. If not, it refuses and the service keeps running. So until
the next upgrade keep the previous release folder whole, with its `.tgz` for
0.1.0-beta.11, do not open it in Finder (one `.DS_Store` in the prefix and the
release refuses to start), and leave the backup alone. `upgrade` makes the
same check of the installed release before it starts, since a failed upgrade
returns to it.

What a restore leaves, all in `<home>/backup` unless `--backup-dir` said
otherwise:

| What | Name | Remove it |
| --- | --- | --- |
| The backup the upgrade took | `context.db` | not by hand; the next upgrade replaces it once its own is verified |
| The database's files as they were, one folder for each time the database was written over | `context.before-restore.<time>.<random>/` | by hand, once you are sure nothing in it is wanted: `rm -r "$COPY"` |
| A copy a killed run did not finish | the same name ending `.partial` | by hand, at any time |

A folder is a full copy, not a clone: it is as large as the database it
copies and takes the time of copying it, and the checks made before anything
is stopped count on that room. A restore that is killed and run again makes
another. Every result of `upgrade` and `restore` lists,
under `putAside`, each folder that is still on disk: its `path`, the database
it is a copy `of`, when it was taken (`at`), how many events it held that
what replaced it did not (`notInReplacement`, `null` when the copy could not
be read as a database: a damaged file, or an empty one), and two commands.
The path is
recorded before the folder is made, so a folder that is on disk is always
listed. To look inside one (reading a copy rewrites its `-shm`, an index that
holds no rows, and can leave an empty `-wal`; its file and log stay as they
were):

```sh
sqlite3 -readonly "$COPY/context.db" "SELECT count(*) FROM events"
```

To put the new version on what it holds:

```sh
"$EXACT_CLI" restore --from-copy "$COPY"
```

This is the same write path as `restore`, with the copy in place of the
backup, so there is nothing to paste that writes a database by hand. With
the service still running it checks that the folder is one the record names,
that the copy passes SQLite's check, that the installed release is the one
running the command and that there is room. Then it stops the service, copies
the database's files as they are into a new folder that the record names,
writes the copy into the database file, migrates it if the copy was made
under the previous version, gives the service the database's id and starts
it. What the database held, the turns the previous version stored since
among it, is in the new folder. If it is killed, run it again. If it refuses
before it writes, the database is as it was and the service is started
again.

It needs the new version installed. After a `restore` the result prints the
two commands joined by `&&`, the upgrade first, so that nothing follows an
upgrade that was refused. A copy of a damaged database is refused; it is kept
for SQLite's own recovery tools.

Why a copy can matter: turns captured since the upgrade are not in the
backup. The previous version resumes from the capture checkpoints in the
backup and reads the session files again from there, so every such turn whose
session file is still on disk is captured again. A turn whose session file was
deleted or rewritten in between is only in the database `restore` replaces,
and from then on only in the copy.

If a return cannot be finished (the previous release is gone, or it no longer
starts), run `upgrade` again: it tries the return once more and, when that
fails, goes forward to the new version from where the database stands, with a
fresh backup if the database had already been returned, and still names every
copy. It does not go forward onto a database that fails SQLite's check.

If `restore` itself fails, it says what it did and why it stopped. The
database is then either untouched or holds the backup, and what it replaced
is in a copy the message names; nothing is lost. Fix what it names and run
`restore` again, or run `upgrade`, which ends with one of the two versions
running. Until one of them has finished, `install` is refused for that label,
home and database. If neither works, set the record aside and install the new
release over the plist that is in `~/Library/LaunchAgents` (add `--label` when
that is an adopted agent's old label): it keeps that agent's port and database
path, backs the database up to `context.before-install.db` if it has to
migrate it, and starts it. It does not write the backup or a copy over the
database.

```sh
mv ~/.echo-context-authority/com.echo.context.upgrade.json \
   ~/.echo-context-authority/com.echo.context.upgrade.failed.json &&
  "$EXACT_CLI" install --replace \
    --expected-artifact-digest "$REVIEWED_ARTIFACT_DIGEST" \
    --expected-promotion-receipt-digest "$REVIEWED_PROMOTION_RECEIPT_DIGEST"
```

A return to 0.1.0-beta.11 or an earlier release lasts only until the disk's
device number changes, which a reboot can do: those releases then refuse their
own database, and the agent's output is discarded, so nothing shows. `upgrade`
again rather than stay on one.

### Restoring a backup by hand

`restore` is the way back, and `restore --from-copy` the way to a copy. The
upgrade prints both and no command that writes the database. Write a backup
over the database by hand only when neither can run, and then with these
lines, which keep the same rule: they stop at the first command that fails,
and the database's files are copied before anything is written over them.
Set `DB`, `BACKUP` (the backup to restore), `PORT` and the three variables of
the release first.

```sh
launchctl bootout gui/$(id -u)/com.echo.context   # "No such process" is fine
RECORD=~/.echo-context-authority/com.echo.context.upgrade.json
DB=$(realpath "$DB") &&
  COPY="$(dirname "$BACKUP")/context.by-hand.$(date -u +%Y%m%dT%H%M%SZ)" &&
  [ -s "$BACKUP" ] && [ -n "$PORT" ] &&
  [ "$(sqlite3 "$BACKUP" 'PRAGMA quick_check')" = ok ] &&
  ! lsof -nP -iTCP:"$PORT" -sTCP:LISTEN &&
  ! lsof "$DB" &&
  mkdir "$COPY" &&
  cp -p "$DB"* "$COPY"/ &&
  : > "$DB" &&
  rm -f "$DB-wal" "$DB-shm" &&
  sqlite3 "$DB" ".restore '$BACKUP'" &&
  { [ ! -e "$RECORD" ] || mv "$RECORD" "$RECORD.by-hand"; } &&
  "$EXACT_CLI" install --replace \
    --expected-artifact-digest "$REVIEWED_ARTIFACT_DIGEST" \
    --expected-promotion-receipt-digest "$REVIEWED_PROMOTION_RECEIPT_DIGEST"
```

In order: the path of the file itself, since SQLite keeps the log beside it
and not beside a symlink; a new folder beside the backup; the backup must be
a sound database that is not empty (`.restore` from a file that is not there
would write an empty database); `PORT` must be set, nothing may listen on it
and no program may have the database open; the database's file, log and
index are copied as they are; the file is emptied in place, so it stays the
same file and SQLite accepts it whatever damage it had, a damaged header
that makes every other command fail included; the backup is written
into it; the record of the upgrade, if there is one, is set aside, since
`install` refuses beside an unfinished one; and the new release takes the
database, migrating it and recording its id. The folder `$COPY` is yours to
keep or remove.

Take a backup of your own at any time, with the service running, into a file
of your own: `sqlite3 "$DB" ".backup '$MY_BACKUP'"`. Never write to the
upgrade's backup, `$BACKUP`: `restore` returns only to the file the upgrade
took and verified, and refuses one that was replaced or changed.

A database is known by a random id stored in it, which a backup carries. The
service accepts a restored backup of its own database on any file; it refuses
another database at its path, without touching it, with `the database at …
is not the one this service was installed on`. The agent's output is
discarded, so run `"$EXACT_CLI" status` after a restore.

Do not copy a backup over the database with `cp`. After a crash the old
write-ahead log (`context.db-wal`) is still beside it, and SQLite would write
that log into the copied file and damage it. The daemon checks for this
before it opens the database and refuses to start, leaving the file as it
is, with `context.db-wal does not belong to this database file`. If the file
was copied from a backup, move `context.db-wal` and `context.db-shm` out of
that folder, keeping them until the history is seen to be whole, and start
the service again. The check cannot see a log that was restarted after the
backup was taken while the database did not grow in between, so the lines
above remain the way to restore by hand.

### Coming from a versioned label

Releases through 0.1.0-beta.11 gave every version its own launch agent, home
and copy of the database. The first upgrade from one adopts that installation
into the one label, in place:

```sh
"$EXACT_CLI" upgrade --from-label com.echo.context.beta11 \
  --expected-artifact-digest "$REVIEWED_ARTIFACT_DIGEST" \
  --expected-promotion-receipt-digest "$REVIEWED_PROMOTION_RECEIPT_DIGEST"
```

It reads that agent's plist for the home, database and port, and does
everything above; the old label is stopped and disabled at step 3 and its
plist removed when the new one is written, and `restore` puts it back. The
database stays where it is. Any other old agent on the same port must be
booted out and disabled first, as `install` requires; the command names it.

Without `--from-label` on such a machine, `upgrade` finds no agent under the
one label, changes nothing, and names the agents it does find and the option.
Do not run `install` there: it would make a second, empty installation beside
the one that holds the history.

The adopted agent keeps its port, and `status` asks the default port, 38478,
unless told otherwise. For an agent adopted on another port, such as 39478:

```sh
"$EXACT_CLI" status --port "$PORT"
```

### Uninstall

```sh
"$EXACT_CLI" uninstall
```

stops the service and removes its plist (`--label` names another agent). The
home, the database and the backup are left.

## Authority and provenance

`echo-context/main` is the canonical source authority. The item-135 extraction
baseline and `provenance/runtime-inventory.v1.json` remain immutable historical
evidence. Runtime/state authority changes only after exact-artifact client-live
acceptance.
