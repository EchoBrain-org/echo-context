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
not from the npm registry. For `0.1.0-beta.11`, download all three assets from
the same release:

- `echo-context-0.1.0-beta.11.tgz`
- `echo-context-0.1.0-beta.11.tgz.sha256`
- `beta-release-manifest.v1.json`

The manifest binds the version and tag to the reviewed source commit, tarball
SHA-256, runtime manifest, local CI, independent review, and package smoke.
Verify the downloaded tarball before installing it. On Linux use
`sha256sum -c`; on macOS use `shasum -a 256 -c`:

```sh
sha256sum -c echo-context-0.1.0-beta.11.tgz.sha256
# macOS: shasum -a 256 -c echo-context-0.1.0-beta.11.tgz.sha256
```

On Windows PowerShell:

```powershell
$expected = (Get-Content .\echo-context-0.1.0-beta.11.tgz.sha256).Split()[0].ToLower()
$actual = (Get-FileHash .\echo-context-0.1.0-beta.11.tgz -Algorithm SHA256).Hash.ToLower()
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
npm install --save-exact /absolute/path/to/echo-context-0.1.0-beta.11.tgz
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

## Additive migration

Never point a candidate at the legacy database in place. Copy it through
SQLite's online-backup API and apply migrations only to the copy:

```sh
LEGACY_DB="$HOME/Library/Application Support/ECHO/echo.db"
COPY_DB="$HOME/.echo-context-copy/data/context.db"
"$EXACT_CLI" migrate \
  --from "$LEGACY_DB" \
  --to "$COPY_DB"
```

The command pins one read snapshot, opens the source read-only, refuses in-place
conversion and destination overwrite, verifies snapshot event-count parity and
SQLite integrity, and publishes the completed copy atomically. Event IDs,
sources, content, metadata, and embeddings are preserved. Migration 0003
canonicalizes legacy timestamps to UTC `Z`; migration 0005 additively backfills
an indexed normalized source key; migration 0007 replaces the path-derived
source-family mask and its five indexes with one virtual `source_app` column
and one index, without rewriting a row. The legacy database is never rewritten.
A database at schema 7 is not opened by 0.1.0-beta.11 or earlier.

Capture is enabled by default for Codex and Claude Code. Use
`--no-capture-codex` or `--no-capture-claude` for an unused source; source paths
also have explicit CLI overrides. A missing source is reported as
optional/absent, while an existing unreadable source is unhealthy. Cursor live
capture is retired; migration preserves its existing atoms, and the retrieval
and normalization layers continue to recognize those historical records.

## Founder-live and cutover

First prove the exact installed artifact in an isolated lane. Its database,
home, port, and launchd label are intentionally separate from final authority.
Give it a port that no other agent uses: `install` refuses a port that another
enabled or running agent of this package names in its plist, and says which.

```sh
FOUNDER_HOME="$HOME/.echo-context-founder-live"
"$EXACT_CLI" migrate \
  --from "$LEGACY_DB" \
  --to "$FOUNDER_HOME/data/context.db"

"$EXACT_CLI" install \
  --expected-artifact-digest "$REVIEWED_ARTIFACT_DIGEST" \
  --expected-promotion-receipt-digest "$REVIEWED_PROMOTION_RECEIPT_DIGEST" \
  --home "$FOUNDER_HOME" \
  --db "$FOUNDER_HOME/data/context.db" \
  --port 39479 \
  --label com.echo.context.candidate

"$EXACT_CLI" status --port 39479
```

Exercise health, all six MCP tools, capture catch-up, bounded
queries, and memory use. After founder acceptance, unload only the candidate;
preserve its database and test evidence:

```sh
"$EXACT_CLI" uninstall --label com.echo.context.candidate
```

Create a fresh final copy immediately before authority transfer. The destination
must not already exist; migration never overwrites a database. The cutover gate
also rejects the copy if the legacy ledger advances after its snapshot, in which
case archive the rejected non-authority copy and migrate again:

```sh
FINAL_HOME="$HOME/.echo-context"
FINAL_DB="$FINAL_HOME/data/context.db"
"$EXACT_CLI" migrate --from "$LEGACY_DB" --to "$FINAL_DB"

"$EXACT_CLI" cutover \
  --legacy-label com.echo.daemon \
  --legacy-db "$LEGACY_DB" \
  --expected-artifact-digest "$REVIEWED_ARTIFACT_DIGEST" \
  --expected-promotion-receipt-digest "$REVIEWED_PROMOTION_RECEIPT_DIGEST" \
  --home "$FINAL_HOME" \
  --db "$FINAL_DB" \
  --label com.echo.context
```

`--legacy-db` is the database the legacy agent runs on. For an agent of this
package that is the `ECHO_CONTEXT_DB_PATH` in its plist, and `cutover` refuses
any other path; the copy check below compares the new database against it.

`cutover` unloads the named legacy service when it is running, starts the exact
package at the configured endpoint, and accepts readiness only
when version, per-install nonce, verified package manifest, promotion receipt,
and database identity all match for three consecutive probes, and the launchd
PID owns the listening socket. If installation or readiness fails, it stops the candidate before it
restores and re-verifies the preserved legacy state. If legacy was already
stopped at preparation, recovery keeps its label stopped and proves the endpoint
is unowned instead of bootstrapping it. Any stop whose result cannot be proven
remains explicitly ambiguous rather than claiming rollback.

After a successful cutover, explicit rollback starts the preserved legacy
service even if it was stopped before cutover. Pass the same runtime endpoint
arguments recorded by cutover (including a nondefault port, when used):

```sh
"$EXACT_CLI" rollback \
  --legacy-label com.echo.daemon \
  --expected-artifact-digest "$REVIEWED_ARTIFACT_DIGEST" \
  --expected-promotion-receipt-digest "$REVIEWED_PROMOTION_RECEIPT_DIGEST" \
  --home "$FINAL_HOME" \
  --db "$FINAL_DB" \
  --label com.echo.context

# Settle an interrupted cutover or rollback on one accepted service.
"$EXACT_CLI" recover \
  --expected-artifact-digest "$REVIEWED_ARTIFACT_DIGEST" \
  --expected-promotion-receipt-digest "$REVIEWED_PROMOTION_RECEIPT_DIGEST" \
  --home "$FINAL_HOME"
```

Both services share one port, and launchd starts every enabled agent at login,
so the two are never enabled together. Each command disables one agent
(`launchctl disable`) before it enables the other, and a command that fails
puts enablement back: a failed cutover leaves the legacy agent enabled or
disabled as it found it and the next agent disabled; a failed rollback leaves
the next agent enabled and the legacy agent disabled. If a command is killed
part-way, at most one agent can start at the next login, and sometimes none;
`recover` settles it. For an interrupted cutover it returns to the legacy
service and gives it as long to become healthy as a cutover gives the next one;
if that is not long enough it reports so and leaves the service running, and
running it again finishes the recovery. For an interrupted rollback it finishes
the rollback; if the legacy service does not become healthy in time it returns
to the next service, as `rollback` itself does. It then reports `next` as the
accepted authority, prints why the rollback was not finished
(`rollbackNotFinished`), and exits with status 2 rather than 0, because the
service running is the one the operator was leaving.

`cutover`, `rollback` and `recover` manage only the two labels they are given.
Any other agent that uses the same port could win it at the next login, so
`cutover` and `install` first read `~/Library/LaunchAgents` and refuse, before
changing anything, while another agent of this package names the same port
and is enabled or loaded. The message names the agent and the commands. A
plist there that cannot be read is refused too, by its path, since it may
name the port; a folder or a dangling link with that ending is passed over. A
machine upgraded from 0.1.0-beta.10 still has that version's agent,
`com.echo.context.live`, enabled and not loaded. Either boot it out and
disable it, with both commands in this order, since `disable` alone leaves a
loaded agent loaded:

```sh
launchctl bootout gui/$(id -u)/com.echo.context.live   # "No such process" is fine
launchctl disable gui/$(id -u)/com.echo.context.live
```

or cut over onto its label, which replaces its plist (here from an agent
labelled `com.echo.context.beta11`, whose database is the
`ECHO_CONTEXT_DB_PATH` in its plist; add the port if it is not the default):

```sh
"$EXACT_CLI" cutover \
  --label com.echo.context.live --replace \
  --legacy-label com.echo.context.beta11 \
  --legacy-db "$BETA11_DB" \
  --expected-artifact-digest "$REVIEWED_ARTIFACT_DIGEST" \
  --expected-promotion-receipt-digest "$REVIEWED_PROMOTION_RECEIPT_DIGEST" \
  --home "$FINAL_HOME" --db "$FINAL_DB"
```

A rollback to 0.1.0-beta.11 lasts only until the disk's device number changes,
which a reboot can do. That version then refuses its own database, the next
agent is disabled, and nothing runs; the agent's output is discarded, so no
message shows. `recover` cannot help, because the legacy service does not
start. Return to the next service by stopping and disabling the legacy agent
and reinstalling the next one with the arguments of the original cutover:

```sh
launchctl bootout gui/$(id -u)/com.echo.daemon   # "No such process" is fine
launchctl disable gui/$(id -u)/com.echo.daemon
"$EXACT_CLI" install --replace \
  --expected-artifact-digest "$REVIEWED_ARTIFACT_DIGEST" \
  --expected-promotion-receipt-digest "$REVIEWED_PROMOTION_RECEIPT_DIGEST" \
  --home "$FINAL_HOME" --db "$FINAL_DB" \
  --label com.echo.context
```

`install` refuses, and prints these two `launchctl` commands, while the legacy
agent named in the receipt can still start. When it succeeds it records the
next service as the accepted authority again, so `rollback` and `recover` keep
working. The same steps are the way out when `recover` reports that the
legacy service of an interrupted cutover cannot start, and when neither service
was accepted after a failed rollback.

If a command reports `authority receipt is not readable`, the receipt file it
names was damaged, by a power cut for instance. Move that file aside, stop and
disable the agent that should not run, and reinstall the other with
`install --replace`. `rollback` and `recover` need a new cutover after that.

### Restoring the database from a backup

The daemon is bound to its database by path and inode. Stop the service, then
restore into the file that is there:

```sh
sqlite3 "$FINAL_DB" ".restore '/path/to/backup.db'"
```

Do not copy a backup over the database. After a crash the old write-ahead log
(`context.db-wal`) is still beside it, and SQLite would write that log into
the copied file and damage it. The daemon checks for this before it opens the
database and refuses to start, leaving the file as it is, with
`context.db-wal does not belong to this database file`. The agent discards the
message; `install --replace` with the usual arguments makes the same check and
prints it. If the file was copied from a backup, delete
`context.db-wal` and `context.db-shm` and start the service again. The check
cannot see a log that was restarted after the backup was taken while the
database did not grow in between, so `.restore` remains the way to restore.

A restore that puts another file at the path is refused at start with
`configured database digest does not match runtime database identity`, which
the agent discards: `mv` into place, copying back a deleted file,
`VACUUM INTO` followed by a rename, `rsync -a`, or restoring the whole home
from a copy. When that has happened, run `install --replace` with the usual
arguments; the daemon then starts on the restored file. `recover` and
`rollback` remain refused for that receipt
(`next database identity no longer matches the authority receipt`).

Neither command deletes the legacy database or plist. `rollback` is retained as
an explicit operator action after a successful cutover. It preserves the next
database and reports whether state diverged, but does **not** reverse-merge
next-only events into the legacy database (`reverseMerged: false`). The authority
receipt at `$FINAL_HOME/state/cutover.json` records both database watermarks
and the preserved divergence window. It also binds the accepted endpoint,
artifact digest/source commit, promotion receipt digest, installed-tree digest,
Node executable, CLI and package realpaths, both database identities, and the
legacy/next plist hashes. Rollback rejects runtime endpoint
arguments that differ from this receipt; pass the original `--port` if the
accepted service did not use the default. The receipt also records whether the
legacy service was running before cutover so failure recovery is state-preserving.

## Authority and provenance

`echo-context/main` is the canonical source authority. The item-135 extraction
baseline and `provenance/runtime-inventory.v1.json` remain immutable historical
evidence. Runtime/state authority changes only after exact-artifact client-live
acceptance; until that gate succeeds, Project_echo's preserved service and
database remain the rollback authority.
