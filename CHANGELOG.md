# Changelog

## [0.7.27] - 2026-12-06

- Stop rewriting supervisor state on every wake for pending notices whose recipient is unavailable and whose worker is already paused. The redundant writes could delay new worker joins. Notices stay pending, existing holds are preserved, and the Join deadline is unchanged.

## [0.7.26] - 2026-12-06

- Delegated workers, including queued readers, now get 15 seconds to join the supervisor instead of 2.5. The enclosing enrollment call waits up to 30 seconds to leave time for registration and checks. This does not retry or clear previously held attempts.

## [0.7.25] - 2026-12-06

- Manual Join waits 15 seconds for the supervisor. If the exact join commits later, Pi confirms it automatically without joining again or clearing a separate hold. Older ambiguous holds are unchanged.
- Manually supervised workers can confirm a read-only reader queue in ordinary chat without a separate delegation grant. Results and refills go through the same queue, with results delivered to the original session. Existing pause and no-replay protections still apply.

## [0.7.24] - 2026-12-06

- Start a bounded read-only reader queue from ordinary chat with one native Pi confirmation and an already-running supervisor. Results go to the exact requesting session. Eligible readers take confirmed follow-up tasks after delivery, without another confirmation or pane split.
- Reuse previously enrolled readers from verified finished queues, including after requester departure or graceful supervisor replacement. Requests that forbid new panes start none. Held, busy, uncertain, and unregistered panes are not taken over or automatically closed.

## [0.7.23] - 2026-12-06

- A coordinator can wait for already-working Herdr Pi readers without being paused. When a watched reader settles, becomes blocked, or becomes unavailable, the supervisor reassesses the same stop. This does not enroll or launch readers, change delegation grants, or clear existing pauses.

## [0.7.22] - 2026-12-05

- Supervised delegation can request a specific Pi model. The new session verifies that model before accepting work; an unavailable model is not silently replaced with the default.
- If a worker join commits but its reply is lost, the worker recognizes the saved registration without joining again. Reload restores affected existing registrations without replaying work or clearing unknown holds.

## [0.7.21] - 2026-12-04

- A settled delegated result can be handed to its exact owner for review without pausing the worker or claiming the whole assignment is done. A genuine blocker still pauses the worker.
- Prompt holds identify the observed source and UI kind where available, without storing dialog content or clearing unknown approvals.
- If a delegated enrollment reply is lost, Pi can reconcile the exact original child and continue before dispatch without starting another pane or repeating the task.
- `/start-implementation` can recover a settled assignment with a missing writer and an unsent review selection. When the original owner is also absent, the original requester can restore that owner's saved session in the same Herdr tab. Independent pauses and uncertain effects remain held.

## [0.7.20] - 2026-12-04

- Completed child reports are no longer marked sent when the owner only sees an alert. Reports stay pending while the owner is protected, then enter the exact owner's session once eligible. The alert does not answer a decision or lift a pause.

## [0.7.19] - 2026-12-04

- `/start-implementation` can offer to retire the exact historical startup when the original Herdr terminal is gone and the current supervisor confirms it is healthy, even if an earlier Herdr disconnect is still recorded. The old attempt is not retried. Active pauses and other faults still block, with a more specific explanation.
- Fix enrollment on Pi 1.8 when the new session's journal directory does not yet exist. Pi still creates the journal when the first real task starts.

## [0.7.18] - 2026-12-03

- Type `unpause <worker label or ID>` in the supervisor chat to unpause that worker without a second confirmation. A supervised pane now offers **Stop supervision for this session** directly in `/continuation`. Unpause does not return a stopped worker or clear separate holds.
- Completed child reports reach a working owner as non-interrupting mail. The owner sees an alert immediately and gets the report in context after its current tools finish, without an extra turn. Paused and decision-waiting owners see an alert without being woken or having their wait changed.

## [0.7.17] - 2026-12-02

- `/start-implementation` can retire a historical supervisor startup after one confirmation when the original Herdr terminal is gone and the current supervisor is healthy. It preserves the old attempt and its unknown outcome, then continues the new launch without retrying the old startup.

## [0.7.16] - 2026-12-02

- **Start global supervision** reconnects the same live supervisor after a Herdr observation outage. It waits for a fresh snapshot and removes only its outage-imposed pause; independent pauses, holds, and uncertain deliveries remain protected.
- Confirm worker **Join** or **Return** once, up front. If Pi is busy, the request waits for the session to settle without another confirmation. You can cancel it in `/continuation`; a new interruption or prompt invalidates it.

## [0.7.15] - 2026-11-30

- After a crash, `/continuation` → **Start supervisor here** can recover the stale lock if the recorded process is gone and the IPC endpoint is not listening. Uncertain ownership still blocks startup. Worker pauses, approval holds, and uncertain deliveries remain protected.

## [0.7.14] - 2026-11-29

- Manually supervised workers can wait for named checkout files without pausing supervision. After unrelated work is done, supplying all requested files and naming a requested path in the same pane lets supervision reassess without Clear or Return. File checks work from checkout subdirectories, waits survive Pi retries, and explicit pauses and approvals still apply.

## [0.7.13] - 2026-11-28

- A delegated writer can ask a multiple-choice question about already-approved work. The native picker opens in the exact owner pane without a slash command or focus change. **Answer later** or Escape defers the question; **Ctrl+Shift+Y** reopens it. The selection goes to the same writer once without clearing approvals or independent pauses.

## [0.7.12] - 2026-11-28

- A definitive Herdr busy rejection at supervisor startup is recorded when the readiness window expires, so it no longer blocks the next explicit `/start-implementation`. Startup activation and refusal share an attempt fence. Old records without proof and ambiguous outcomes still require inspection.

## [0.7.11] - 2026-11-28

- On Linux and macOS, `/start-implementation` waits out a transient Herdr busy rejection when launching the first supervisor. It retries only on the original pane when Herdr rejected the start before sending input. Lost responses and previously held attempts are not replayed or cleared.

## [0.7.10] - 2026-11-27

- Ordinary Pi now exposes `/start-implementation` for launching work and `/continuation` for management. Worker, supervisor, coordinator, owner decision, and delegation controls remain available in the menu.
- An exact durable `sent` receipt settles a lost worker reply without resending, including after supervisor restart. Missing or inconclusive receipts stay held. Confirmed recovery clears only the pause imposed for that delivery.
- Closing `/continuation` or reading Details restores the same settled report when the menu created the only provisional hold. Escape, external prompts, and independent holds remain in force.
- A numbered review selection entered while the exact writer is busy is saved and delivered once when the same writer is eligible. No repeat answer is needed; independent pauses and approval holds still block delivery.

## [0.7.9] - 2026-11-27

- Move read-only reviewer recovery into `/continuation`, replacing the `recover-reviewers` subcommand. The exact owner can confirm eligible recovery after a graceful supervisor replacement; writer authority and existing holds are unchanged.
- When graceful-shutdown evidence is missing, the owner's Details explains why recovery is unavailable without offering Restore. This release does not recover from an ungraceful shutdown.

## [0.7.8] - 2026-11-26

- Keep planning chat open while the coordinating owner and sole writer work.
  Queue the next agreed assignment in chat; once the exact owner records
  completed review and applicable delivery, queued work starts in the same
  owner and writer sessions with fresh scope and checkpoints.
- Request a separate assignment in chat. If the working tree already has a
  writer, choose whether to queue behind that assignment or authorize a
  separate worktree.
- For Ask First reviews with numbered findings, select one in ordinary owner
  chat. Clarification leaves the wait intact, and any selected finding goes
  only to the existing writer. Legacy decision controls remain available.
- Preserve queued scope through compaction. Show exact rollover blockers in
  the owner pane and supervisor status, and reconcile confirmed task receipts
  after restart without replaying uncertain dispatches.

Disposable scripted Linux Pi/Herdr rehearsals and regression tests exercised
these paths. They do not establish representative real-agent workflow
acceptance or acceptance of the installed release in the intended user profile.

## [0.7.7] - 2026-11-25

- Allow confirmed abandonment of an inactive assignment when its absent read-only reviewer has a decision from a different stop than its settled report. The old decision stays unanswered. A current decision, owner wait or uncertain delivery still blocks abandonment.

## [0.7.6] - 2026-11-25

- Persist **Ask First** or **Automatic** for review fixes alongside the other
  delivery preferences. Ask First remains the default, and old ineffective
  `Automatically Fix` values do not turn on automation during upgrade.
- Expose the saved choice to compatible owner guidance. The extension does not
  dispatch fixes by itself; mandatory human selection and existing waits still
  apply. Older releases cannot read newly saved `Automatic` values on rollback.

## [0.7.5] - 2026-11-24

- Use **Submit owner decision** in the exact waiting owner pane to enter a
  decision once. The extension relays it to the existing eligible writer and
  releases that wait only after a confirmed receipt. Earlier decisions on a
  different writer stop no longer block a new cycle.
- Keep explicit release for older or unsubmitted waits. Independent pauses and
  holds still apply; uncertain relays stay fenced and must not be retried.

The prompt trusts input in the exact owner pane; it cannot verify who typed it.
This is a controlled trial with disposable native Linux validation for one
cycle and isolated tests for repeat cycles. Use the same extension version in
participating sessions. Installation does not reload sessions or migrate workers.

## [0.7.4] - 2026-11-23

- The exact surviving assignment owner can confirm `/continuation-delegate recover-reviewers`
  once per healthy replacement after a recorded graceful supervisor shutdown.
  Recovery restores read-only reviewer delegation only; writer authority, claims,
  pauses, waits, and attempt history are unchanged. A proven no-effect writer
  preflight refusal does not block recovery and is not retried.

Missing graceful-end evidence (including shutdowns by older builds), ambiguous
identity, or unresolved effects still block recovery. Verified with isolated
checks and disposable Linux Pi/Herdr sessions, not live supervision or native
Windows/macOS. Installation does not reload sessions, clear holds, or migrate
existing supervision.

## [0.7.3] - 2026-11-21

- Allow the exact finished owner to close its settled assignment through a typed
  A→B command, while preserving the decision and pause fences.
- Scope Stop startup checks to the selected worker and refuse malformed child
  identity in its startup history.
- Withdraw a failed supervisor IPC endpoint before shutdown and wait for its
  drain so in-flight requests do not outlive teardown.

The focused native typed closeout probe succeeded once; a competing blocker
notice made repeatability inconclusive. Isolated checks and disposable native
launch pass. This remains a controlled-trial release; installation does not
reload sessions, clear holds, register workers or migrate live supervision.

## [0.7.2] - 2026-11-21

- Recognize specific legacy launch refusals that occurred before pane creation,
  so they no longer block recovery of an inactive assignment. Unknown attempts
  still block and are reported directly; old records are never replayed.
- Let the same preflight-refused launch continue after a newly confirmed
  abandonment choice. If Pi exits after saving that choice but before requesting
  retirement, retry the same command from the same session after restart. The
  extension rechecks the selected workers and writer claim without asking again.

Reload or restart the participating sessions before using the new recovery flow.
Installing this release does not change live supervision or retire old work.

## [0.7.1] - 2026-11-21

- Offer one choice to retire the exact verified inactive assignment set and its
  matching writer claim before starting new work. Preserve history, unanswered
  approvals and unknown delivery outcomes; never resend a notice or task.
- Allow normal closeout after a verified settled temporary reviewer pane closes.
- Recover proved pre-effect owner and writer starts without changing scope or
  key, including eligible owner retries after supervisor replacement.
- Keep a verified independent removed checkout from blocking a new launch.

Still for controlled trials. Reload or restart participating Pi sessions before
using the new recovery flow. Installation does not retire old work or resolve
any hold. Reauthorizing surviving assignment grants after supervisor restart
is not included.

## [0.7.0] - 2026-11-21

- Start a new assignment in the same worktree after explicitly closing the
  previous one. Recover interrupted closeout only before any pane request.
- Offer to abandon a verified inactive assignment that has an unanswered
  approval. Preserve the approval record and do not answer or replay it.
- Use `/continuation` for exact-session hold clearing and owner decision release.
  The standalone hold-clear command is removed; explicit owner resume and
  deliberate Pause and Stop remain available.

## [0.6.0] - 2026-11-20

- Start or reuse a dedicated supervisor during `/start-implementation`; resume
  an ordinary global pause without clearing independent pauses or holds.
- Choose worktree and Herdr space in one step, and retry a proved pre-effect
  refusal with the same command after correcting the prerequisite.
- Recover an unchanged managed worker report after a verified checkpoint rewrite.
- Configure delivery preferences in `/continuation`, including per-assignment
  overrides. Human finding selection and Git permissions still apply.
- Uncertain starts or deliveries are not retried; one-answer owner decision
  release and automatic writer-slot closeout are not implemented.

## [0.5.0] - 2026-11-20

- Select the assignment's named or absolute local checkout independently of the
  planning pane's cwd. Bare launch uses the agreed assignment for selection while
  retaining earlier constraints in the owner's task; ambiguous targets prompt
  once and unverifiable paths refuse before launch.
- Fence writers per canonical working tree, including alternate paths and Herdr
  spaces. When an exact live writer occupies a tree, an explicitly confirmed new
  linked worktree uses its own branch and path without retrying uncertain effects.
  Retained Git-common-directory claims remain checked against their original tree.
- Add disposable Linux Pi/Herdr nested-checkout launch verification and isolated
  linked-worktree/ownership tests. No live or native Windows/macOS runtime
  acceptance, automatic session reload, or migration is implied by installation.

## [0.4.6] - 2026-11-20

- Show readable role labels in newly delegated Herdr panes and the Agents
  sidebar, without renaming existing panes or changing supervision status.
- Let `/start-implementation` proceed past verified inactive historical
  registrations and safely archive provably undelivered orphaned blocker notices
  in the same invocation. Live writers, ambiguous state and unresolved effects
  still block. Legacy pending notices without no-send evidence still block, and
  existing held launch attempts are not retried.
- Older versions cannot read the new supervisor state schema. Update participating
  sessions together before using the new behavior; a package downgrade alone
  does not roll back persisted state.

## [0.4.5] - 2026-11-19

- Wait for the delegated pane's foreground shell on Linux and macOS before
  sending a single Pi start request. Recheck pane identity before starting Pi.
- Exercise a delayed Bash startup in the native Linux Herdr/Pi smoke test,
  both before pushing and in CI. Existing held attempts are unchanged.

## [0.4.4] - 2026-11-19

- Generate Herdr-compatible agent names and wait for interactive Pi readiness
  before enrollment without repeating a start request.
- Run a real Herdr/Pi startup smoke test on Linux pre-push and in Linux CI,
  with temporary state and a scripted loopback model.
- A very fast reply can still pause the new owner. The smoke test verifies
  startup and assignment delivery, not that race or the full live workflow.

## [0.4.3] - 2026-11-19

- Accept Herdr 0.9.5's `pane_info` response after splitting a pane so delegated
  startup can proceed to Pi instead of stopping at a newly opened shell.
- Existing held attempts and checkout fences are unchanged. The fix has isolated
  regression coverage; it has not been verified in a live owner launch.

## [0.4.2] - 2026-11-19

- Run bare `/start-implementation` to hand off the agreed plan from the current
  conversation without another command or confirmation. The handoff preserves
  the latest user agreement and cited earlier constraints. Explicit scope remains
  supported; unclear plans do not launch an owner.
- Verified closed, paused worker records no longer block fresh launches by
  themselves. History, retained writer claims, and unresolved deliveries still
  receive their existing protections.

This GitHub release is for controlled trials. Real-model plan selection and the
full live workflow have not yet been verified.

## [0.4.1] - 2026-11-19

- Start a fresh supervised coordinating owner with `/start-implementation <agreed
  assignment>` from an unsupervised Herdr Pi session. The command replaces the
  three manual owner setup steps, not approvals for later decisions.
- Retain uncertain owner launches and block another attempt for the same Git
  checkout, even if the wording or originating session changes.
- Await corrective-wake state writes so the restart check can verify lock
  release without polling the persisted state. Use the same checks locally
  through the opt-in pre-push hook and in CI.

This GitHub release is for controlled trials. The full live owner workflow
has not yet been verified.

## [0.4.0] - 2026-11-19

GitHub minor release for controlled trials; npm publication remains disabled.

- Add a supervised coordinating owner who receives material notices from its
  own delegated workers and reviewers. Routing follows the exact assignment
  owner, not the Herdr workspace. The brainstorming session can stay unsupervised.
- Distinguish waiting for named children from waiting for a user decision.
  Child notices defer during a user wait; release requires confirmation in the
  owner session and the user supplies their decision in an ordinary message.
- Keep one implementation writer per checkout and preserve independent review,
  scoped pauses, exact evidence checks, and delivery history. Installation alone
  does not enroll sessions, clear holds, or migrate existing supervision.
- Isolated tests cover the owner flow; live end-to-end operation is not yet verified.

## [0.3.3] - 2026-11-18

GitHub patch release for controlled trials; npm publication remains disabled.
Update the pinned Git tag and restart intended sessions to load the new behavior.
Installation does not clear existing holds or migrate supervision.

- Intermediate tool failures no longer latch permanent continuation holds during
  ordinary runs. Failed settled turns, observed approval/interruption guards,
  checkpoint failures, provisional-setup fencing and delivery safeguards remain.
- New run/checkpoint error holds have cause-specific labels and Details with the
  hold-recorded time and confirmed recovery path. Existing unclassified error
  holds stay held; no raw tool/provider payloads or automatic recovery are added.
- Validate with 306 isolated tests and the unchanged explicit 32-file payload.
  Independent source review and selected-fix re-review are complete; source CI
  passes Linux, Windows and macOS. Synthetic native Linux rendering/component
  checks are not real-worker, real-model or native cross-platform acceptance.

## [0.3.2] - 2026-11-18

GitHub patch release for controlled trials; npm publication remains disabled.
Update the pinned Git tag and reload intended sessions to use the corrected commands.
Installation does not repair existing invalid registrations or migrate supervision.

- Make bare `/continuation-worker` an alias for the existing human-confirmed `start` workflow; retain explicit checkpoint and `--start` advanced registration.
- Reject directory/non-file checkpoints before advanced registration can persist an invalid worker. Existing registrations and live supervision are not migrated or rewritten.
- Treat Herdr's explicit missing-pane/workspace response as benign only when clearing display tokens after a target disappears. Preserve structured Herdr error codes, keep publication and other cleanup failures visible, and leave supervision authority unchanged.
- Validate with 294 isolated tests and the unchanged explicit 32-file package payload. Independent source review found no material findings; source CI passes Linux, Windows and macOS. No new real-worker, real-model or native platform runtime acceptance is claimed.

## [0.3.1] - 2026-11-17

GitHub patch release for controlled trials; npm publication remains disabled.
Update the pinned Git tag and reload only intended Pi sessions to use it.
Installation does not enroll workers or migrate supervision.

- Prefer Herdr pane labels in `/continuation`. Show exact current worker bindings separately from retained previous/unavailable registrations, distinguish Pane closed from Session changed, and keep previous entries inspectable without control actions or history deletion. Unknown observations remain visible among current workers.
- Validate with 287 isolated tests and the unchanged explicit 32-file payload. Focused native Linux Pi 1.5.2 keyboard checks with isolated profiles and fake Herdr cover labels, history/Details and Pause → Stop → Return with pauses/history retained and zero model requests. This is not live Herdr, real-model or native Windows/macOS acceptance; existing limitations remain.

## [0.3.0] - 2026-11-17

GitHub feature release; npm publication remains disabled. Existing installations
must update their pinned Git tag and reload the intended Pi session. Installation
does not enroll workers or migrate supervision.

- Add `/continuation`: readable session status, worker selection, Details and exact-worker Pause/Stop controls. Retained Stop preserves history, budgets and receipts; Return requires fresh confirmation in the worker's own session and preserves independent pauses.
- Add display-only, expiring supervision badges and workspace counts in Herdr's existing Agents/Spaces views. Optional sidebar rows require the separate one-time setup in `docs/herdr-annotations.md`; installation never rewrites Herdr configuration. Missing native owner verification suppresses annotations, not continuation authority.
- Add explicitly scoped `/continuation-delegate` and `continuation_spawn` for new workers through ordinary Pi startup, with exact supervisor enrollment before task dispatch, role ceilings, checkout writer exclusion and retained duplicate/uncertainty guards.
- Validate the integrated source with 283 isolated tests and a 32-file explicit package payload. Linux/Windows/macOS source CI is not native runtime or real-model acceptance. Known model reassessment and platform limitations remain.

- Let worker `start` offer explicit retirement of an older session registered in the same pane. Preserve the old binding/history, recheck ownership and pending delivery, and join the new session as a fresh worker without lifting other scope pauses. Never silently follow replacements or retry ambiguous effects.
- Explain live-session, pending-delivery, retired-session and registration conflicts instead of hiding them behind `UNEXPECTED`.

- Fix fresh blank-worker start before Pi has created its session journal. Pin the future canonical path for enrollment only; delivery still requires persistence, and existing ownership witnesses remain enforced. No synthetic task or native journal write is used.
- Classify ownership refusals as `OWNERSHIP_FENCE` rather than hiding them behind `UNEXPECTED`.
- Correct the start fixture's premature journal creation and check the blank-to-first-task lifecycle and ownership refusals. Native Pi 1.5.0/1.5.2 temporary-session probes pass; no live installation or worker changes are implied.

## [0.2.1] - 2026-11-16

- Correct package and lockfile versions to match the immutable `v0.2.1` Git tag. That tag did not have a separate GitHub release entry.

## [0.2.0] - 2026-11-16

- Historical GitHub release of the start workflow with a blank-session correction. Its package metadata still reported `0.1.0-alpha.2`; the tag is retained unchanged. The matching-version correction followed in `v0.2.1`.

## [0.1.0-alpha.2] - 2026-11-16

GitHub prerelease packaging the merged start workflow for controlled trials;
npm publication remains disabled.

- Add human-confirmed `/continuation-supervisor start` and `/continuation-worker start`: automatic exact-session joining, routing, fresh-worker checkpoint bookkeeping and bounded activation, without copying IDs or sending a task.
- Keep ordinary submitted tasks supervised after opt-in, while preserving sticky interruptions/prompts/errors, pending decisions, independent scope pauses, budgets, receipts and same-stop no-replay history. Advanced explicit setup remains available.
- Validate with 204 isolated tests, native Pi 1.5.0/1.5.2 projection/loading probes and a 27-file explicit payload. No new release, live installation, worker migration or platform runtime acceptance is implied; the observed model reassessment limitation remains documented.

## [0.1.0-alpha.1] - 2026-11-13

First GitHub alpha prerelease of the ordinary Pi continuation extension.

### Included

- Explicit saved-session worker and coordinator registration in Herdr, with a dedicated continuation supervisor.
- Independent human-confirmed activation and pauses for global, route and worker scopes; installation alone activates nothing.
- Narrative interpretation of the whole assignment, including remaining work and genuine user decisions.
- Exact-stop native delivery, one-use receipts, duplicate suppression, bounded nudges and material coordinator notices.
- Sticky holds and bounded same-report reassessment after explicit human Clear, without granting approval or resetting pauses, budgets or delivery history.
- Herdr `idle` and `done` settled-state compatibility, specific refusal reasons and completion-notice guidance for bound coordinators.

### Validation and limits

- 188 isolated tests pass; the package has an explicit payload excluding private records, tests and experimental SDK launcher/resources.
- A focused Linux Pi 1.5.2/Herdr 0.9.5 real-model trial passed held-report reassessment, single completion delivery and an undelegated user-choice stop without mid-trial supervisor coaching.
- One controlled pass is not a general model-reliability guarantee, exhaustive native/third-party UI interception or acceptance for existing workers.
- Native Windows runtime is not verified. macOS validation is deferred. Linux/Windows source CI is not cross-platform runtime acceptance.
- No required SDK launcher, Pi fork or new upstream API. No automatic worker migration or supervision-service installation.
- GitHub distribution only; npm publication remains disabled. See the README for the pinned Git-tag installation path and the contract for recovery limitations.
