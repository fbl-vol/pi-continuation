# pi-continuation

An experimental **ordinary Pi extension** for Herdr-managed Pi TUI sessions. It supervises explicitly enrolled workers and runs bounded read-only queues from ordinary chat. Load it through normal Pi startup; no SDK launcher, first-command-line-option rule or Pi fork is required. Installation alone registers and activates nothing.

**This version: `v0.7.27`, for controlled trials—not general replacement readiness.** Check [GitHub releases](https://github.com/fbl-vol/pi-continuation/releases) for published versions; npm publication remains disabled (`private: true`). The coordinating-owner workflow was exercised in isolated tests and scripted Linux Pi/Herdr rehearsals. Representative real-agent and installed-release acceptance are not established. The known same-decision reassessment limitation remains. Native Windows and macOS runtime support is not verified; macOS validation is deferred. Existing-worker migration is not included. [The bounded parity scenarios](docs/extension-parity.md) define the outcome; [the contract](docs/contract.md) and [validation](docs/validation.md) describe protections and limits.

## What it does

- Pins a worker's current saved Pi session, checkpoint, terminal, pane, cwd and workspace. A replacement/fork never silently inherits registration.
- Uses Pi lifecycle/persistence/messaging and Herdr's existing identity/status reporting. The dedicated supervisor interprets the final reply and checkpoint against the **whole assignment**, including follow-ups. A favorable review alone is not completion; interpretation never grants new authority.
- Shows assignment owners completed child reports as incoming mail. A settled delegated worker can hand off a review-ready result without being paused or marked complete; a genuine blocker still pauses it. A busy owner gets an alert immediately and the report in context after its current tools finish, without starting an extra turn. A paused owner or an owner with protected input sees an alert without a wake or a change to the pending decision. The report stays pending until the exact owner can receive it; it is not marked sent until it enters the owner's session. Blocker and decision notice delivery is unchanged.
- Gives blocked workers attention even mid-turn, before an assistant stop exists. Herdr status evidence is explicitly labeled, not a fabricated worker reply or resumable native stop. Blocked/held workers cannot be resumed or declared complete. Genuine approval requests require a decision/pause, not invented approval.
- Keeps human-confirmed global, route and worker control. Only the scoped delegation path can enroll its newly created worker without per-worker confirmation; model tools cannot otherwise activate scopes or clear user holds. Escape, failed settled turns and observed shared-UI prompts create sticky holds. Since v0.3.3, intermediate tool failures no longer latch a hold by themselves; v0.3.2 retains the earlier behavior. In the start workflow, ordinary submitted tasks release only their provisional typing fence; alpha.1/advanced registration retains its existing sticky keyboard hold.
- Delivers through a worker-owned local receiver, not `agent.prompt`. A final Herdr identity/status/sequence check precedes addressed delivery; the receiver rechecks exact native stop, session, owner, hold and pauses. One-use receipts prevent replay. Uncertain delivery pauses for inspection, not retry.
- Bounds unchanged progress at two nudges and unresolved supervisor attention at one corrective wake before worker-local escalation. Material completion/blocker/decision notices go only to an exact coordinator; definite deferral stays pending, uncertainty pauses, stale completion is discarded.
- Retains selected-worker ownership fencing and paused handoff/rollback history. Source preparation is not authorization to install an adapter or migrate live supervision.

## Install v0.7.27 after publication

Once the tag is available on GitHub, start with a disposable Pi profile and disposable Herdr sessions. The installed Herdr Pi integration must report saved session identity and state. Earlier advanced-workflow trials used Linux with Pi 1.5.2 and Herdr 0.9.5 (protocol 22); alpha.2's downloaded package was discovered and bound with Pi 1.5.0 and 1.5.2 without a model request.

```sh
pi install git:github.com/fbl-vol/pi-continuation@v0.7.27
```

Installation changes that profile's Pi settings; restart or reload the intended Pi session afterward. To upgrade an existing pinned installation, run the same install command with the new tag; `pi update --extensions` alone does not advance a pinned tag. Other running sessions keep their loaded code until individually restarted or reloaded. A full restart resolved a stale menu after `/reload` in a controlled trial; restart the intended session if reloading does not pick up the update. It does **not** register workers, activate scopes or replace an existing continuation owner. Use the explicit setup below. Do not run two continuation owners over the same worker or migrate an existing worker without a separately planned pilot.

Before using the launch, recovery or owner decision workflows, restart or reload the participating supervisor, owners and workers on the same version. Installation alone does not update running sessions or retry or clear a held launch. Older versions cannot read supervisor state written in the v0.4.6 schema; downgrading the package does not restore older state.

To remove this package from the same profile:

```sh
pi remove git:github.com/fbl-vol/pi-continuation@v0.7.27
```

Removal does not delete retained continuation state or session history. Release tarballs are also available as GitHub assets. See [the changelog](CHANGELOG.md).

## Everyday workflow (current source)

After a separately authorized installation, use `/start-implementation` in the planning session for an agreed assignment. It reuses or starts the intended supervisor, enrolls one coordinating owner, and gives that owner bounded delegation for one writer and read-only reviewers. To queue the next agreed assignment in the same tree, use ordinary planner chat: `Put B: <scope> after A`. The exact owner records completed independent review and applicable delivery at the final revision; eligible queued work then starts in the same owner and writer sessions. Use the explicit native close-and-start control for manual closeout or supported recovery, not to attest to missing review or delivery. In a supervised session, use `/continuation` for status, delivery preferences, Pause/Stop, Return and contextual recovery. The owner still delegates and waits using its native tools; an actual user finding selection is never inferred.

If the supervisor ended gracefully and its replacement is running, open `/continuation` in the exact surviving coordinating owner and choose **Restore read-only reviewer delegation** when offered. One confirmation restores read-only reviewer delegation to that replacement only. It cannot restore writer delegation, clear waits or pauses, or retry an earlier attempt. A shutdown without a recorded end (including one from an older build) is not eligible.

Manual supervision of an existing session remains a distinct advanced path: use `/continuation` → **Start supervisor here** in the intended supervisor, then `/continuation` → **Join this session to supervision** in each selected worker. Each action retains its native confirmation. Manual setup is not a prerequisite to `/start-implementation`. Neither installation nor opening the menu enrolls workers. Manual Join waits up to 15 seconds for the reply. If it is still awaiting confirmation, Pi can recognize the exact late commit without joining again. Separate holds and older ambiguous holds are not cleared.

If a live supervisor loses its Herdr connection, use `/continuation` → **Start global supervision** in that same supervisor to reconnect. This removes only the pause imposed by the observation outage; manual pauses and uncertain deliveries remain. If the menu still reports a connection, handshake, or snapshot failure, restore Herdr access first. Older builds need `/reload` followed by **Start supervisor here**. An ownership or persistence error requires inspection, not reconnect.

**Pinned-checkpoint registration:** Choose **Register with an existing checkpoint**
under `/continuation` for paused registration rather than joining active supervision.
Supply an existing file, not a directory. Choose **Observe only** or explicitly
supply an initial task before confirming. This does not migrate existing registrations.

**Blank-session start:** current source permits a fresh blank worker to join before Pi creates its journal. It sends no task and leaves journal creation to native Pi; continuation still requires a persisted session. Published alpha.2 lacks this fix: for that version, send a harmless ordinary message and let it finish before worker start.

**Pane-reuse recovery:** if this pane previously hosted another registered
session, current source offers a separate **retire old registration and start this
session** confirmation. It retains old history and registers a fresh worker, never
inherits approvals or silently follows a replacement. A still-live old session,
pending/uncertain delivery or unverifiable ownership blocks replacement. Cancelling
keeps the old registration and holds the new worker. Independent scope pauses stay
paused. Published alpha.2 lacks this workflow.

Then send ordinary tasks normally. Fresh registrations get an automatically maintained private checkpoint from native projected user/assistant text and compaction summaries—not system prompts, tool payloads, thinking or image bytes. No copied IDs, checkpoint declarations or separate scope activation are needed. Visible workers are never auto-enrolled; missing/conflicting ownership is refused. Existing manually pinned checkpoints remain manual and are not replaced.

Escape/interruption, observed external prompts and failed settled turns still stop continuation. After resolving the reason, use `/continuation` in the affected session to clear its hold or return it to supervision as applicable. Start never answers an unresolved approval or resets budgets/receipts. It enables that worker and a new route only; independently paused existing global/route scopes stay paused. Supervisor `start` explicitly enables its global scope while preserving worker/route pauses. Advanced scoped controls below remain available. This source workflow has isolated contract/native-API tests, not a new real-model or platform acceptance claim.

## Session management (since v0.3.0)

Use `/continuation` in a Herdr-managed Pi session to see its supervision status and
known supervised workers. Native menus show session labels and status; exact IDs
and checkpoint paths are available in Details rather than needed for normal use.
An unsupervised planning session can inspect or pause a selected exact worker.
Existing advanced commands remain available.

**Since v0.3.1:** the menu prefers your Herdr pane labels
and shows exact current bindings under **Current workers**. Closed/replaced
registrations are kept behind **Previous / unavailable registrations (N)** with
`Pane closed` or `Session changed` explanations and read-only Details. Missing
observations stay visibly unknown in Current workers, not hidden as old history.
Browsing never deletes registrations, resets history or activates scopes. Published
v0.3.0 uses the earlier flat list.

- **Pause** changes only the selected worker and leaves it listed. In the actual
  supervisor's chat, type `unpause <worker label or ID>` to lift just that pause
  without a second confirmation. Separate holds and workspace/global pauses remain.
- In a supervised pane, choose **Stop supervision for this session** directly
  from `/continuation`. A stopped session cannot be returned by chat unpause.
- **Stop supervising** withdraws the exact worker from the active list but retains
  its identity, checkpoint, history, spent budgets, handled stops and receipts.
  It refuses unresolved continuation, notices or delegated startup. This is not
  permanent retirement and never terminates the Pi session.
- **Clear this session hold** appears only for the exact held worker in its own menu. It requires confirmation after resolving the cause and reassesses the current report; it does not approve an action, lift a pause or replay an effect.
- **Submit owner decision** opens the exact owner's decision input. Enter the actual decision and its scope once. The separate **Release this owner decision wait** control retains the explicit recovery path for older or unsubmitted waits.
- **Return** is available in `/continuation` only in that worker's own session.
  It requires fresh explicit confirmation after Stop,
  not an old in-flight start. A pause that predated Stop remains paused on return,
  as do independent global/workspace pauses. Normal explicit worker activation
  remains a separate action when such a pause needs lifting.

Confirm Start/Return once. If Pi is still working, the extension waits for the
session to settle and then checks that the confirmed request is still valid. No
second confirmation is needed. To discard it while waiting, choose **Cancel
pending Start/Return** in `/continuation`. Replacing or closing the session, a new
interruption, or a separate prompt invalidates the waiting request so it cannot
clear a new hold. Resolve any already-open prompt yourself before confirming.

Return does not answer approvals, select review findings, reset budgets or replay
consumed/uncertain effects. Resolve the actual hold before returning. Changed
session/owner identity or ambiguous control delivery requires inspection, not
automatic retry. Installation alone still registers and activates nothing.

Current source also reports compact, expiring supervision labels in Herdr's
existing Agents/Spaces views. Native activity stays separate; badges never grant
permission. See the [one-time optional sidebar setup](docs/herdr-annotations.md).
No live configuration is rewritten and no extra plugin is required.

### Fewer noisy error holds (since v0.3.3)

Since v0.3.3, an intermediate failed command/lookup can recover
within the running agent turn without permanently holding continuation. The fresh
settled outcome and existing final-reply/checkpoint assessment still govern;
a successful tool alone never clears a hold. Newly recorded failed turns display
`Held: run failed`, and checkpoint-write failures display `Held: checkpoint`.
Details shows the cause, when the hold was recorded and the confirmed recovery
control. Existing unclassified holds remain `Held: error` until explicitly resolved;
no automatic migration, hold clearing or live-worker upgrade is included.
Published v0.3.2 retains its earlier tool-error holds. Since v0.6.0,
a managed checkpoint-write failure with an otherwise successful, unchanged
settled report can recover on session restore after a fresh successful write of
the identical checkpoint. The supervisor lifts only its matching automatic
checkpoint-unavailable pause; explicit pauses and other holds remain.
v0.5.0 requires confirmed manual recovery for this case.

## Run a read-only reader queue (since v0.7.24)

With a Continuation supervisor already running, ask for the work in ordinary
chat in the Pi pane where you want the results, including a pane already manually
joined to supervision (since v0.7.25). For example: “Review these four
records with two Luna readers. Reuse eligible readers, start only missing slots,
and refill as results arrive.” Pi shows the exact tasks, model, and existing/new
reader counts in one confirmation in that pane. Confirm once; there is no
coordinator registration, grant menu, scope re-entry, or manual result relay.

If you say not to open any panes, the queue only uses eligible existing readers.
Reuse is limited to previously enrolled readers with verified completed work;
unknown, held, or uncertain sessions are not taken over. See the
[queue contract](docs/extension-parity.md#ordinary-chat-read-only-queue) for details.

## Supervised delegation (since v0.3.0)

This is the optional advanced path for manually granting delegation authority,
not setup for the ordinary-chat reader queue. With the ordinary extension loaded
and the intended supervisor already running, the planning session need not enroll:

1. In the planning session, open `/continuation` → **Authorize scoped delegation**.
   Choose `writer` or `read-only`, enter the agreed assignment scope, and confirm.
2. The agent calls `continuation_spawn` with a stable `key`, `task`, and `role`
   (`writer` or `read-only`). It creates a new unfocused Herdr pane, starts normal
   Pi, verifies native identity, enrolls with that exact supervisor, and only then
   sends the task. No worker enrollment command or per-worker confirmation.
   If the task requests a model, pass `model` as its Pi model ID or `provider/modelId`.
   If omitted, Pi uses its normal startup selection. An unavailable or ambiguous
   model is reported before creating a pane; the new session must confirm the
   selected model before receiving work. No extra confirmation or fallback model.
3. New workers inherit the same scoped delegation authority. Read-only children
   cannot create writers. A writer may delegate read-only work, not a second writer
   against the same checkout. The planning parent must stop editing before handing
   implementation to a writer.

The grant pins the displayed supervisor session, cwd, scope and role ceiling.
Writer grants require Git on PATH and pin the canonical working tree;
subdirectories cannot acquire separate writer claims for that tree. Prior versions
used the Git common directory; v0.5.0 retains legacy claims until their original
tree can be verified.
The native scope grant is deliberate authorization, not automatic interpretation
of brainstorming or a model-controlled activation flag. Normal startup must load
this extension in the child profile/project; no installation/settings/SDK launcher
is performed. Missing loading or changed supervisor identity holds the attempt.
Global, route and parent-worker pauses/holds remain independent and are not lifted.
`/continuation` → **Revoke delegation** in the originating planning session or the
launched coordinating owner stops further delegation for the tree; existing worker
supervision is unchanged. Revoke the
current tree before authorizing a different scope in that same planning session.

Keep the same key for an assignment. Duplicate keys/exact tasks are refused;
uncertain effects and writer claims remain retained for inspection, never retried
or automatically released. Do not change keys or delete private claims to force
another spawn. Scope membership and read-only behavior still require cooperating
agents; this is not a filesystem sandbox. Delegation grants no new secrets,
deployment/publication authority or acceptance. Awaiting **user selection of review
findings** is a decision pause, not permission to resume and apply fixes.

Only isolated fake Pi/Herdr and temporary-state tests have exercised this path.
No live delegated-worker or native Windows/macOS runtime acceptance is claimed.
The [approved amendment and P1–P7 scenarios](docs/extension-parity.md) define its
bounded protections and recovery limits.

## Coordinating-owner workflow (since v0.4.0)

Agree on a plan in the unsupervised brainstorming session in the target Git
checkout, then enter `/start-implementation`. Since v0.6.0, the command can start
a dedicated supervisor space during that invocation if none is running; an
ordinary global pause on a running supervisor resumes without another prompt.
A retained ambiguous startup or supervisor lock blocks automatic startup in
`/start-implementation`. After a crash, open `/continuation` in an unsupervised
Pi pane and choose **Start supervisor here**. Explicit start can replace the lock
if the recorded process is gone and its IPC endpoint is not listening. If either
cannot be verified (including a reused PID), the lock stays in place. This does
not clear worker or workspace pauses, approval holds, or uncertain deliveries.
Released v0.5.0 still requires the intended global supervisor to be running
before `/start-implementation`.
Since v0.4.2, the bare command asks the configured model to identify the agreed plan in recent chat text; if it cannot identify one,
no pane is created. There is no separate skill step. You can still specify the
scope with `/start-implementation <agreed assignment>` (required in v0.4.1).
This one invocation authorizes
launching and enrolling a non-writing owner and giving it scoped delegation for
one writer and read-only reviewers. Continue in the owner pane the command reports;
there are no setup confirmations in that pane. A skill or ordinary model message
cannot replace invocation. If launch is held or uncertain, inspect the attempt
rather than retrying or rephrasing it. Since v0.6.0, an explicit
pre-split refusal with retained no-effect proof can use the same command and
scope after its prerequisite is fixed; a requested split or worktree effect
still requires inspection. Installed v0.5.0 retains its original claim behavior. A verified closed, paused worker with no
pending delivery does not block a new writer solely because its history is still
registered. Live or uncertain ownership and retained writer claims still block.
Genuine user decisions still pause the owner.

**Since v0.5.0:** a named or absolute local checkout
in the agreed assignment can be selected independently of the planning pane's cwd.
Ambiguous targets prompt once; the planner stays put while the owner and writer
start in the selected tree. When an exact live writer already owns it, the native
command can offer a confirmed new linked worktree, showing its base, branch and
path before creating and launching there. Cancelling leaves no worktree or owner;
uncertain prior creation or ownership still requires inspection, not retry. These
source/isolated tests and disposable Linux nested-checkout launch do not claim live,
Windows or macOS runtime acceptance.

**Since v0.6.0:** `/start-implementation --new-space -- <agreed assignment>`
(or bare `/start-implementation --new-space`) places the owner and writer together
in a newly named Herdr space; the planner stays in its current space. The normal
launch still uses the current space without prompting. Ambiguous checkout or
new-worktree choices include current/new-space placement in the same selection.
An occupied checkout offers one choice that displays the exact repository,
base, branch and path before creating the worktree, not a second confirmation.
When those exact details are already approved, use
`/start-implementation --options {"worktree":{"repository":"/absolute/checkout","base":"<HEAD>","branch":"work/approved","path":"/absolute/new-tree"},"space":"new"} -- <agreed assignment>`
to avoid another prompt; omit `space` for the no-prompt current-space default.
The base must still match HEAD. Lost creation responses and changed details
remain held, not retried under a different path or space.

**Delivery preferences (since v0.6.0):** `/continuation` → `Delivery preferences`
shows saved per-user defaults for new owner assignments, with Save or Escape/
Cancel. An exact owner may view or explicitly override only that assignment via
`This assignment: delivery`; `continuation_delivery_preferences` reads its
current assignment choices. Global edits never silently change an existing
assignment. Current source supports **Ask First** (default) and **Automatic** for
review fixes; older saved `Automatically Fix` values read as Ask First. Automatic
requires a compatible owner workflow and never overrides repository or assignment
rules requiring human selection, or releases existing waits, holds or pauses.
Preferences do not grant publication,
replace independent review, override repository restrictions, or alter live
supervision. The native 80/40-column settings view and assignment snapshot have
only disposable Linux Pi/Herdr evidence. Owner use of the choices has bounded
fake Git/Herdr effect samples, not native end-to-end, live settings or
cross-platform acceptance; the owner workflow is not part of this package.

For advanced manual setup with an intended global supervisor running, open
`/continuation` → **Register manual coordinator** → **Non-writing coordinating owner**.
Then reopen `/continuation` to **Join this session to supervision** and **Authorize scoped delegation**
with the bounded `writer` scope. The owner is a supervised non-writer and an exact
recipient for its delegated children, not another
supervisor. `continuation_owner_wait` records a child wait for named worker IDs or a
user-decision wait. Child notices never answer a decision. In current source, use
**Submit owner decision** in that exact owner pane and enter the chosen scope once.
The extension relays the submitted text to the existing eligible writer and releases
only that wait after a confirmed receipt. For an Ask First review with registered
numbered findings, ordinary owner chat such as `fix the first only` can select one
finding; a clarification leaves the exact wait in place. Other decisions retain
the explicit native control. An agent with terminal-input access could type the
same response; Pi/Herdr do not
identify who typed it. Existing holds and pauses remain in force. For older or
unsubmitted waits, the explicit release path still requires confirmation and a
successfully settled ordinary turn. An uncertain relay stays fenced for inspection;
do not repeat the decision through either path. See [P1–P7](docs/extension-parity.md) and [the contract](docs/contract.md)
for the bounded safeguards. No live owner bootstrap or unattended delivery is claimed.

## Development and disposable use

Run `npm ci --legacy-peer-deps --ignore-scripts`, then `npm run check` to run the same tests and package check as CI. Tests use fake sessions/transports, temporary state, loopback sockets and competing child processes—not real workers. The explicit package allowlist excludes tests, private records and experimental SDK launcher/resources. Pi 1.5.0 and Herdr protocol 22 are the development baseline, not a cross-platform certification.

To enable the tracked pre-push hook in a clone without an existing hook setup,
run `git config --local core.hooksPath .githooks`. The hook runs `npm run check`
against a clean checkout of the commit being pushed; push other commits from
their own clean checkout. On Linux the hook also runs `npm run check:native`;
make Python 3, Herdr 0.9.5 and Pi 1.5.2 available on `PATH`. Linux CI provisions
those versions and runs the same native check. It uses disposable Herdr and Pi
processes and a scripted loopback model to verify a real owner launch through
slow Bash startup, interactive readiness, exact enrollment and one observed assignment. It uses no
live profile or provider credentials. The regular Linux, macOS, and Windows CI
matrix still runs; this smoke test does not cover native macOS/Windows or model
judgment. For fixes, include evidence that the relevant check fails before the
fix and passes after it, when reproducible, before pushing or opening a PR.

Only for a **separately authorized disposable** environment, `pi install /absolute/path/to/pi-continuation` installs the normal package (and changes Pi settings). Start/reload Pi through its ordinary loading mechanism; no special launcher or first `-e` ordering is required. For advanced explicit setup with a pinned checkpoint:

1. In the worker, open `/continuation` → **Register with an existing checkpoint**. Enter the checkpoint path and choose **Observe only** to capture its current idle report without sending another task. If it is already working, wait for a fresh settled report. Save the worker ID; scopes remain paused. For a new first task only, choose **Send an initial task**, enter it explicitly, and confirm. Interrupted setup sends nothing; inspect before retrying. If the initial run is not observed within 30 seconds, the worker is held—do not blindly resend. Later keyboard input to a registered worker creates a human-input hold.
2. Optionally, in the intended coordinator use `/continuation` → **Register manual coordinator** → **Notice recipient**; save its ID.
3. In the dedicated supervisor, open `/continuation` → **Claim supervisor for manual bindings**. This does not enable Join or lift retained pauses. Reopen `/continuation` → **Manual supervisor controls** → **Bind a pinned worker** and enter the worker and workspace IDs. New worker and route scopes start paused. **Bind a route notice recipient** pins the optional recipient, possibly in another workspace.
4. Confirm any other continuation owner has stopped. Under **Manual supervisor controls** → **Pause or activate a scope**, separately confirm activation of the worker, route, and global scope. One scope never lifts another. **Show supervisor status** reports scopes and pending work; resolving an ambiguous action or uncertain notice does not replay it. **Clear this session hold** remains a separate confirmed action in the affected session after resolving the reason. It can make the unchanged held report available for reassessment, but does not approve an action, lift another pause, or reset budgets.

Registration rejects role collisions and duplicate canonical checkpoint paths. A changed checkpoint isolates its worker. Repeating setup preserves pauses; a coordinator cannot silently replace another. Explicit reactivation rearms unresolved attention once without resetting budget or replaying a delivered stop.

Supervisor attention carries current hold state and whether an exact coordinator is bound. It distinguishes a temporary held-action rejection from a stale report or an already handled/delivered action: fresh eligible attention can request reassessment of the same unchanged stop after human Clear, never blind retry or new authority. For whole-assignment completion, guidance requests one completion notice when a coordinator is bound, otherwise acknowledgement. This is model guidance, not a guarantee against misinterpretation.

The model tool `continuation_disposition` resumes, acknowledges, pauses or queues one material notice per stop/kind. Resume/completion require pinned checkpoint evidence; material holds can cite the final reply or labeled blocked status evidence. Completion also requires the full checkpoint `reportHash` supplied with attention. No mandatory structured worker declarations replace narrative interpretation. Acknowledgement is not independent acceptance; a hash proves freshness, not meaning.

## Approval limits and acceptance

The existing workflow used Herdr state and model interpretation, not authoritative interception of every native/third-party dialog. This extension preserves that bounded contract and its existing observed prompt/input/error protections. Model misinterpretation, hidden/unreported UI and changes between process checks remain limitations—not solved guarantees. No silent bypass of a genuine approval, user pause or review requirement is permitted. See P3 in [the parity scenarios](docs/extension-parity.md).

Clear hold preserves the same nonce only for a current unchanged successful held report. The start input mode can also park an unchanged idle report during typing/Escape and recover that same nonce on explicit return. Stale, missing and aborted/error reports are not rearmed; attempted/delivered/ambiguous work remains subject to existing no-replay guards. The supervisor must still interpret the report and cannot infer action approval from Clear. Source checks are not personal workflow acceptance; see [validation](docs/validation.md).

Source tests, synthetic narrative exercises, isolated package loads and a focused controlled real-model trial do not establish general reliability, whole-workflow or user acceptance. No exhaustive native-UI proof is a hidden delivery prerequisite. Real-worker rehearsal, installation, migration, secrets and npm publication still require their own scoped instruction.

## Recovery and archival experiment

State lives in the private per-user `~/.pi-continuation` directory, not the source tree. Lost Herdr subscription pauses global continuation. Missing/older hold records and completed stops without a bounded final reply remain held. Older bindings without pinned checkpoints restart paused. Crash, `sending` intent or `accepted` receipt requires inspection; never delete observations/reset budgets to force a retry. Use explicit supervisor start to recover a verifiably dead owner; do not delete the lock or socket to force a restart. Ownership handoff/rollback is described in [the contract](docs/contract.md#selected-worker-ownership-handoff-source-preparation).

The partial SDK/native-UI detour is preserved on [`experiment/sdk-host-native-ui-deferred`](https://github.com/fbl-vol/pi-continuation/tree/experiment/sdk-host-native-ui-deferred), explicitly **not accepted or part of ordinary package delivery**. Historical experimental source/tests remain in Git; the normal package ships neither its executable nor runtime/editor/trust resources. Their tests are historical regression evidence, not new parity requirements or a reason to expand native-UI work.

For an authorized disposable installation, `pi remove /absolute/path/to/pi-continuation` removes the package. This extension never autonomously installs packages, creates/replaces supervisors, migrates supervision, changes timers or publishes npm. Worker creation is limited to the explicitly scoped delegated path described above.

MIT licensed. Package name: `@fbl-vol/pi-continuation`. This alpha is available from GitHub, not npm.
