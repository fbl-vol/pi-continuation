import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Type } from 'typebox';
import { watch } from 'node:fs';
import { access, lstat, mkdir, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicJson, atomicText, claim, defaultRoot, ensureRoot, readJson } from './store.mjs';
import { checkoutRoot, delegatedStart, delegatedTicketAuthority, requireDelegationParent,
  resumedOwnerRegistration, spawnPath } from './delegation.mjs';
import { sameOccupant, isSettled, snapshot } from './herdr.mjs';
import { ownerAlive, sendAction } from './ipc.mjs';
import { managedCheckpointPath, managedCheckpointText } from './checkpoint.mjs';
import { checkpointHash } from './policy.mjs';
import { receive } from './receiver.mjs';
import { currentSession } from './session.mjs';
import { readyWorkerRegistration } from './bindings.mjs';
import { commitReady } from './registration.mjs';
import { SCHEMA_VERSION, MAX_FINAL_REPLY_BYTES, readObservation, readSupervisor, isId, validTaskQuestion } from './contracts.mjs';
import { diagnostics, workerStartRefusal } from './diagnostics.mjs';
import { guardPromptUI, hostPromptCause } from './prompt-guard.mjs';
import { prerequisitePath, readPrerequisite, validPrerequisiteFiles, inputFilePresent, namesPrerequisite } from './prerequisites.mjs';

const WORKER_JOIN_TIMEOUT_MS = 15_000;

function committedJoin(state, record, start) {
  const binding = state?.workers[record.workerId];
  if (state?.ownerToken !== start.ownerToken || binding?.lastStartNonce !== start.nonce ||
      binding.sessionId !== record.sessionId || binding.sessionFile !== record.sessionFile ||
      binding.paneId !== record.paneId) return;
  return { accepted: true, workerId: record.workerId, nonce: start.nonce, ownerToken: start.ownerToken,
    globalPaused: state.paused, routePaused: state.routes[binding.route]?.paused, workerPaused: binding.paused };
}

const replyText = entry => Array.isArray(entry?.message?.content) ? entry.message.content
  .filter(part => part?.type === 'text' && typeof part.text === 'string')
  .map(part => part.text).join('\n').trim() : '';

export function stopObservation(ctx, aborted, hold, version, previousAssistantId) {
  const session = currentSession(ctx);
  const last = [...ctx.sessionManager.getBranch()].reverse().find(e =>
    e.type === 'message' && e.message?.role === 'assistant');
  const fresh = last && last.id !== previousAssistantId;
  const reply = fresh ? replyText(last) : '';
  const replyAvailable = reply.length > 0 && Buffer.byteLength(reply, 'utf8') <= MAX_FINAL_REPLY_BYTES;
  const completed = fresh && last.message?.stopReason === 'stop';
  const outcome = aborted ? 'aborted' : fresh && last.message?.stopReason === 'error' ? 'error' :
    hold || (completed && !replyAvailable) ? 'approval' : completed ? 'completed' : 'unknown';
  return { session, outcome, stop: randomUUID(), version, at: new Date().toISOString(),
    ...(replyAvailable ? { finalReply: reply } : {}) };
}

const latestConversation = ctx => [...ctx.sessionManager.getBranch()].reverse().find(entry =>
  (entry.type === 'message' && entry.message?.role !== 'system') ||
  ['custom_message', 'compaction', 'branch_summary', 'context_edit'].includes(entry.type));

// Recover only a fresh, unchanged successful reply. Managed input fences can
// park the same native stop for explicit start; never mint a replacement nonce.
// Delivered/handled effects remain guarded by the supervisor's retained history.
function currentHeldReport(prior, ctx, version, session) {
  if (prior.schemaVersion !== SCHEMA_VERSION || prior.outcome !== 'approval' || !prior.hold ||
      !isId(prior.stop) || prior.version !== version || !prior.finalReply?.trim() ||
      !session.id || !session.file || !session.leaf ||
      prior.session.id !== session.id || prior.session.file !== session.file ||
      prior.session.leaf !== session.leaf) return null;
  const tail = latestConversation(ctx);
  if (tail?.type !== 'message' || tail.message?.role !== 'assistant' ||
      tail.message.stopReason !== 'stop' || replyText(tail) !== prior.finalReply) return null;
  return { ...prior, outcome: 'completed' };
}

export function bindObservation(pi, { root = defaultRoot(), socketPath = process.env.HERDR_SOCKET_PATH,
  paneId = process.env.HERDR_PANE_ID, launchGuard = () => false, promptScope,
  reviewCurrentReports = false, legacyWorkerCommand = false, isInterrupt = data => data === '\u001b',
  isQuestionShortcut = () => false } = {}) {
  let worker;
  let preparing;
  let starting = false;
  let pendingStart;
  let startEpoch = 0;
  let initialPending;
  const report = diagnostics('worker');
  let hold = false;
  let holdReason;
  let holdError;
  let holdPrompt;
  let parkedReport;
  let lastObserved;
  let stopVersion = 0;
  let commandReport;
  let menuSubmitVersion;
  let typingNotSubmitted = false;
  let commandLeaf;
  let shutdownVersion;
  let previousAssistantId;
  const lastAssistantId = ctx => [...ctx.sessionManager.getBranch()].reverse().find(e =>
    e.type === 'message' && e.message?.role === 'assistant')?.id;
  let closeReceiver;
  let stopTerminalInput;
  let prompts;
  let promptUI;
  let pendingWrite = Promise.resolve();
  let joinPending;
  let joinWatch;
  const closeJoinWatch = () => { joinWatch?.close(); joinWatch = undefined; };
  const notifyJoined = (ctx, result) => ctx.ui.notify(result.globalPaused || result.routePaused || result.workerPaused ?
    'Worker joined; an independent supervision scope remains paused' :
    'Worker supervision started; ordinary task messages remain supervised', 'info');
  async function watchLateJoin(ctx, record, pending, session) {
    closeJoinWatch();
    const { start } = pending;
    const current = () => worker === record && record.start === start && joinPending === pending &&
      pending.version === stopVersion && hold && holdReason === 'restored' && prompts?.intact && !prompts.blocked &&
      ctx.isIdle() && isDeepStrictEqual(currentSession(ctx), session);
    const check = async () => {
      if (!current()) { if (joinPending === pending) closeJoinWatch(); return; }
      const saved = await readSupervisor(root).catch(() => undefined);
      const receipt = committedJoin(saved, record, start);
      if (!receipt || !current()) return;
      closeJoinWatch();
      joinPending = undefined;
      hold = false; holdReason = undefined;
      stopVersion++;
      if (await observe({ session, outcome: 'unknown', stop: null }, ctx)) notifyJoined(ctx, receipt);
    };
    try {
      // Atomic replacement changes the file's inode; watch the parent directory.
      const watcher = watch(root, { persistent: false }, (_event, file) => {
        if (!file || String(file) === 'supervisor.json') void check();
      });
      joinWatch = watcher;
      watcher.on('error', error => {
        if (joinWatch !== watcher) return;
        closeJoinWatch();
        report('watch worker join receipt', error, ctx);
      });
    } catch (error) { report('watch worker join receipt', error, ctx); }
    await check(); // Cover a commit between the first receipt read and subscription.
  }
  const connectReceiver = (ctx, record) => receive(root, record, pi, ctx,
    () => stopVersion, () => hold || worker !== record || !prompts || prompts.blocked,
    (action, context, prior) => retainedAssignment?.(action, context, prior));
  let retainedAssignment;
  const startReceiver = async ctx => {
    if (worker) closeReceiver = await connectReceiver(ctx, worker);
  };
  let inputForPrerequisites, prerequisiteTurn, stagedPrerequisites;
  pi.on('input', (event, ctx) => {
    inputForPrerequisites = event.source === 'interactive' ? { text: event.text, binding: worker } : undefined;
    if (event.source !== 'interactive' && event.source !== 'rpc') return;
    invalidatePendingStart('a new user turn was submitted');
    stopVersion++;
    if (preparing) preparing.interrupted = true;
    if (!worker) return;
    // Submitted task text relinquishes only a provisional typing fence. Native
    // prompts, Escape, aborts and errors remain sticky until explicit start.
    if (worker.managedInput && holdReason === 'typing') {
      hold = false;
      holdReason = undefined;
      holdError = undefined;
    }
    parkedReport = undefined;
    commandReport = undefined;
    commandLeaf = undefined;
    return observe({ session: currentSession(ctx), outcome: 'unknown', stop: null }, ctx);
  });
  const observe = (value, ctx) => {
    const owner = worker;
    // Hold is independent of activity: a new turn must not erase an unresolved stop.
    const pendingJoin = hold && holdReason === 'restored' && joinPending?.version === stopVersion ?
      joinPending.start.nonce : undefined;
    if (!pendingJoin) { closeJoinWatch(); joinPending = undefined; }
    const saved = { ...value, schemaVersion: SCHEMA_VERSION, hold, version: stopVersion, pendingJoin,
      holdReason: owner.managedInput && hold ? holdReason ?? 'restored' : undefined,
      holdError: hold ? holdError : undefined,
      holdPrompt: hold && holdReason === 'prompt' ? holdPrompt : undefined,
      parkedReport: owner.managedInput && ['typing', 'interruption'].includes(holdReason) &&
        parkedReport?.version === stopVersion ? parkedReport : undefined,
      commandReport: owner.managedInput && holdReason === 'typing' ? commandReport : undefined,
      ...(promptScope ? { promptScope: promptScope.snapshot() } : {}) };
    let checkpoint;
    let checkpointError;
    try { if (owner.managedCheckpoint) checkpoint = managedCheckpointText(ctx, owner.assignmentBoundary); }
    catch (error) { checkpointError = error; }
    lastObserved = saved;
    pendingWrite = pendingWrite.then(async () => {
      try {
        if (checkpointError) throw checkpointError;
        if (checkpoint !== undefined) await atomicText(owner.checkpoint, checkpoint);
      } catch (error) {
        hold = true;
        holdReason = 'error';
        holdError = { kind: 'checkpoint', at: new Date().toISOString() };
        await atomicJson(`${root}/observation-${owner.workerId}.json`, {
          ...saved, outcome: 'error', stop: null, hold: true, holdReason: 'error', holdError,
          holdPrompt: undefined, pendingJoin: undefined, parkedReport: undefined, commandReport: undefined,
          ...(checkpoint !== undefined && saved.outcome === 'completed' && !saved.hold &&
            saved.stop && saved.finalReply ?
            { checkpointRecovery: { report: saved, hash: checkpointHash(checkpoint) } } : {}),
        });
        throw error;
      }
      await atomicJson(`${root}/observation-${owner.workerId}.json`, saved);
    })
      .then(() => true)
      .catch(error => {
        if (worker === owner) worker = undefined;
        report('persist observation', error, ctx);
        return false;
      });
    return pendingWrite;
  };
  const recoverCheckpoint = async (prior, ctx, restoringFromShutdown) => {
    const recovery = prior?.checkpointRecovery;
    if (!recovery || prior.holdError?.kind !== 'checkpoint' || !ctx.isIdle() || prompts.blocked ||
        !(prior.version === stopVersion || (restoringFromShutdown && prior.version === stopVersion - 1))) return;
    const session = currentSession(ctx);
    const report = currentHeldReport({ ...recovery.report, hold: true, outcome: 'approval' },
      ctx, prior.version, session);
    if (!report) return;
    const checkpoint = managedCheckpointText(ctx, worker.assignmentBoundary);
    if (checkpointHash(checkpoint) !== recovery.hash) return;
    // This is fresh durable evidence for the unchanged native report, not a
    // replay of its turn or permission to clear an independent supervisor pause.
    const record = worker;
    const version = stopVersion;
    const recovered = { ...recovery.report, version: version + 1, hold: false };
    const writing = pendingWrite.then(async () => {
      await atomicText(record.checkpoint, checkpoint);
      if (worker !== record || stopVersion !== version || prompts.blocked || !ctx.isIdle() ||
          !currentHeldReport({ ...recovery.report, hold: true, outcome: 'approval' },
            ctx, prior.version, currentSession(ctx))) return false;
      await atomicJson(`${root}/observation-${record.workerId}.json`, recovered);
      return true;
    });
    // An input arriving while the file is being replaced must persist *after*
    // this candidate; it cannot be overwritten by the old stop.
    pendingWrite = writing.then(() => true, () => false);
    if (!await writing || worker !== record || stopVersion !== version) return;
    stopVersion++;
    hold = false; holdReason = undefined; holdError = undefined;
    lastObserved = recovered;
    return { stop: recovered.stop, reportHash: recovery.hash };
  };
  const captureExisting = async ctx => {
    if (!ctx.isIdle()) {
      previousAssistantId = lastAssistantId(ctx);
      return true;
    }
    // Ignore metadata, not later conversation/context boundaries. An older
    // successful assistant must not substitute for an unfinished/aborted turn.
    const tail = latestConversation(ctx);
    if (!tail) return true;
    // Capture after append/ready so its leaf is current. No scope is activated.
    const existing = tail.type === 'message' && tail.message.role === 'assistant' ?
      stopObservation(ctx, false, hold, stopVersion) : null;
    if (!existing || existing.outcome === 'unknown') {
      hold = true;
      return observe({ session: currentSession(ctx), outcome: 'unknown', stop: null }, ctx);
    }
    hold ||= existing.outcome !== 'completed';
    if (existing.outcome === 'error') {
      holdReason = 'error';
      holdError = { kind: 'run', at: new Date().toISOString() };
    }
    return observe(existing, ctx);
  };
  const watchTerminalInput = ctx => {
    // Fence immediately, even before Pi knows whether typing will submit a task
    // or open a native menu. A positively observed read-only menu submission
    // can restore its exact parked report; other actions keep their own guards.
    stopTerminalInput = ctx.ui.onTerminalInput(data => {
      if (preparing) { preparing.interrupted = true; stopVersion++; return; }
      // Native dialog keys reach this hook too. Our own confirmation must not
      // fence itself; Escape and concurrent external UI still interrupt it.
      if (prompts?.confirming && (!isInterrupt(data) || (taskPicker && isInterrupt(data)))) return;
      if (isInterrupt(data)) invalidatePendingStart('Pi was interrupted');
      if (!worker || (worker.role === 'owner' && questionShortcut && !prompts?.blocked && isQuestionShortcut(data))) return;
      const submittingMenu = data === '\r' && ctx.ui.getEditorText?.().trim() === '/continuation';
      if (hold && (!worker.managedInput || !isInterrupt(data))) {
        if (data === '\r') {
          menuSubmitVersion = submittingMenu && typingNotSubmitted && holdReason === 'typing' ? stopVersion : undefined;
          typingNotSubmitted = false;
        }
        return;
      }
      menuSubmitVersion = undefined;
      typingNotSubmitted = worker.managedInput && !hold && !isInterrupt(data) && data !== '\r';
      if (worker.managedInput && !hold) {
        parkedReport = lastObserved?.stop ? lastObserved : undefined;
        commandReport = lastObserved?.outcome === 'completed' && !lastObserved.hold ? lastObserved : undefined;
        commandLeaf = currentSession(ctx).leaf;
      }
      if (isInterrupt(data)) { commandReport = undefined; commandLeaf = undefined; }
      hold = true;
      holdReason = isInterrupt(data) ? 'interruption' : 'typing';
      holdError = undefined;
      stopVersion++;
      if (parkedReport) parkedReport = { ...parkedReport, outcome: 'approval', hold: true,
        parkedReport: undefined, version: stopVersion };
      void observe({ session: currentSession(ctx), outcome: 'unknown', stop: null }, ctx);
    });
  };
  const externalPrompt = (ctx, cause) => {
    invalidatePendingStart('a separate Pi prompt opened');
    if (preparing) { preparing.interrupted = true; stopVersion++; return; }
    if (!worker) return;
    // A native lifecycle event may mirror an earlier synchronous UI call.
    if (holdReason !== 'prompt' || cause?.source !== 'host-lifecycle' || !holdPrompt) holdPrompt = cause;
    hold = true;
    holdReason = 'prompt';
    holdError = undefined;
    parkedReport = undefined;
    commandReport = undefined; commandLeaf = undefined;
    stopVersion++;
    void observe({ session: currentSession(ctx), outcome: 'approval', stop: null }, ctx);
  };
  let taskPicker = false;
  let questionShortcut = false;
  const promptsFor = ctx => {
    if (!prompts) {
      promptUI = ctx.ui;
      prompts = guardPromptUI(promptUI, cause => externalPrompt(ctx, cause), promptScope);
    }
    if (ctx.ui !== promptUI || !prompts.intact) throw new Error('Worker prompt guard unavailable');
    return prompts;
  };
  pi.on('ui_prompt_start', (event, ctx) => {
    if (prompts) prompts.start(event.kind);
    else externalPrompt(ctx, hostPromptCause(event.kind));
  });
  pi.on('ui_prompt_end', () => {
    prompts?.end();
    wakePendingStart();
  });
  pi.on('tool_execution_end', event => {
    // Setup remains provisional. During a normal run, Pi may recover a failed
    // tool; only the settled outcome and existing prompt/input guards latch holds.
    if (event.isError && preparing) { preparing.interrupted = true; stopVersion++; }
  });

  const restoreRegistration = async ctx => {
    closeJoinWatch();
    joinPending = undefined;
    startEpoch++;
    clearPendingStart();
    const restoringFromShutdown = shutdownVersion === stopVersion;
    shutdownVersion = undefined;
    if (preparing) preparing.interrupted = true;
    if (initialPending) { clearTimeout(initialPending.timer); initialPending = undefined; }
    stopTerminalInput?.();
    stopTerminalInput = undefined;
    worker = undefined;
    holdReason = undefined; holdError = undefined; holdPrompt = undefined; lastObserved = undefined;
    parkedReport = commandReport = commandLeaf = undefined;
    prompts?.dispose(); prompts = undefined; promptUI = undefined;
    if (ctx.mode !== 'tui' || !socketPath || !paneId || process.env.HERDR_ENV !== '1') return;
    try { promptsFor(ctx); }
    catch (error) { report('guard prompts', error, ctx); return; }
    const restoreRevision = prompts.revision;
    // A fork/new session has a different ID. A copied session entry never binds it.
    const session = currentSession(ctx);
    const entries = ctx.sessionManager.getBranch().filter(e => e.type === 'custom' &&
      e.customType === 'pi-continuation-worker');
    const binding = entries.at(-1)?.data;
    if (!binding || !isId(binding.workerId) || (binding.stateRoot !== undefined && binding.stateRoot !== root) ||
        binding.sessionId !== session.id || (binding.paneId !== paneId &&
        !await resumedOwnerRegistration(root, socketPath, paneId, session, binding).catch(() => false))) return;
    if (!await launchGuard()) {
      ctx.ui.notify('Continuation worker disabled: start Pi with -e <extension file> as its first option', 'error');
      return;
    }
    try {
      await ensureRoot(root);
      const record = await readJson(`${root}/worker-${binding.workerId}.json`);
      await readyWorkerRegistration(root, record);
      if (record.sessionId === session.id && record.paneId === paneId && record.sessionFile === session.file) {
        worker = record;
        let promptInterrupted = false;
        try {
          const prior = await readObservation(root, worker.workerId);
          const scope = promptScope?.snapshot();
          const scopeChanged = prior.promptScope?.id !== scope?.id ||
            prior.promptScope?.revision !== scope?.revision;
          promptInterrupted = prompts.blocked || prompts.revision !== restoreRevision || !!scopeChanged;
          hold = prior.hold || prior.bootstrapPending === true || promptInterrupted;
          holdReason = hold ? promptInterrupted ? 'prompt' : prior.holdReason ?? 'restored' : undefined;
          holdError = hold && !promptInterrupted ? prior.holdError : undefined;
          holdPrompt = promptInterrupted ? holdPrompt : hold ? prior.holdPrompt : undefined;
          parkedReport = promptInterrupted ? undefined : prior.parkedReport;
          lastObserved = prior;
          if (Number.isSafeInteger(prior.version) && prior.version >= 0)
            stopVersion = Math.max(stopVersion, prior.version);
        } catch (error) {
          hold = true; holdReason = 'restored';
          report('restore observation', error, ctx);
        }
        const recovered = !promptInterrupted && await recoverCheckpoint(lastObserved, ctx, restoringFromShutdown);
        if (promptInterrupted) {
          // Before worker assignment the guard has no observation to update.
          // Invalidate the old eligible stop durably before exposing a receiver.
          stopVersion++;
          await observe({ session: currentSession(ctx), outcome: 'unknown', stop: null }, ctx);
          if (!worker) return;
        }
        if (!ctx.isIdle()) previousAssistantId = lastAssistantId(ctx);
        watchTerminalInput(ctx);
        await startReceiver(ctx);
        if (!promptInterrupted && lastObserved?.pendingJoin && lastObserved.pendingJoin === record.start?.nonce &&
            isDeepStrictEqual(lastObserved.session, session)) {
          joinPending = { start: record.start, version: stopVersion };
          await watchLateJoin(ctx, record, joinPending, session);
        }
        if (recovered) {
          try {
            await sendAction(root, { type: 'checkpoint-recovered', workerId: worker.workerId,
              sessionId: session.id, sessionFile: session.file, stop: recovered.stop,
              reportHash: recovered.reportHash }, 'supervisor');
          } catch (error) { report('request checkpoint reassessment', error, ctx); }
        }
        return !hold && !promptsFor(ctx).blocked;
      }
    } catch (error) {
      worker = undefined;
      stopTerminalInput?.();
      stopTerminalInput = undefined;
      report('restore registration', error, ctx);
    }
    return false;
  };
  pi.on('session_start', (_event, ctx) => restoreRegistration(ctx));

  const clearPendingStart = () => {
    if (!pendingStart) return;
    const { ctx } = pendingStart;
    pendingStart = undefined;
    ctx.ui.setStatus?.('continuation-start', undefined);
  };
  const invalidatePendingStart = reason => {
    startEpoch++;
    if (!pendingStart) return;
    const { ctx } = pendingStart;
    clearPendingStart();
    ctx.ui.notify(`Pending Start/Return cancelled: ${reason}`, 'warning');
  };
  const wakePendingStart = () => {
    const request = pendingStart;
    if (!request) return;
    // Native prompt-end can fire before the UI promise's finalizers release
    // the guard. Recheck on the next event-loop turn, not on a timer loop.
    setImmediate(() => {
      if (pendingStart !== request || starting) return;
      void requestStart(request.ctx, request).catch(error => report('continue worker start', error, request.ctx));
    });
  };
  const requestStart = async (ctx, request) => {
    if (joinPending) {
      ctx.ui.notify('Worker join is already awaiting supervisor confirmation.', 'info'); return;
    }
    if (starting || (pendingStart && !request)) {
      ctx.ui.notify('Worker start is already in progress', 'info'); return;
    }
    if (request) {
      try {
        if (!ctx.isIdle() || promptsFor(ctx).blocked) return;
      } catch (error) { clearPendingStart(); throw error; }
    }
    starting = true;
    try { return await startWorker(ctx, { request }); }
    catch (error) {
      if (request && pendingStart === request) clearPendingStart();
      throw error;
    } finally {
      starting = false;
      if (!request) wakePendingStart();
    }
  };
  if (legacyWorkerCommand) pi.registerCommand('continuation-worker', {
    description: 'Start or return to supervision (default): [start] | advanced registration: <checkpoint> or --start {"checkpoint":"/path","message":"task"}',
    handler: (argument, ctx) => {
      const input = argument.trim();
      return !input || input === 'start' ? requestStart(ctx) : registerWorker(argument, ctx);
    },
  });

  const confirmWorkerStart = (guard, existing, stopped, wait = false) => {
    const title = existing ? (stopped ? 'Return stopped worker to supervision?' : 'Return worker to supervision?') :
      'Start worker supervision?';
    const detail = !existing ? 'Join the running supervisor and enable this exact session. Ordinary task messages remain supervised; Escape, prompts and errors stop it. Confirm no other continuation owner supervises this worker.' :
      stopped ? 'Rejoin this exact worker after resolving its hold. Pre-existing worker, global and workspace pauses, budgets and delivery history remain unchanged. No unanswered decision is approved.' :
        'Clear the resolved hold and enable this exact worker. Unanswered decisions are not approved; other scope pauses and delivery history remain unchanged.';
    return guard.confirm(title, detail + (wait ? '\nAfter confirmation, this request waits for Pi to settle.' : ''));
  };

  const registerWorker = async (argument, ctx, managed = false, delegated, stillEligible = () => true,
    { ownerEntry, confirmed = false } = {}) => {
      if (ctx.mode !== 'tui' || !socketPath || !paneId || process.env.HERDR_ENV !== '1') {
        ctx.ui.notify('Requires a Herdr-managed Pi TUI with its integration', 'error'); return;
      }
      let guard;
      try { guard = promptsFor(ctx); }
      catch (error) { report('guard prompts', error, ctx); return; }
      const registrationRevision = guard.revision;
      const registrationVersion = stopVersion;
      if (!await launchGuard()) {
        ctx.ui.notify('Start Pi with -e <extension file> as its first option before registering', 'error');
        return;
      }
      if (worker || preparing) { ctx.ui.notify('Registration already active in this session', 'info'); return; }
      const input = typeof argument === 'string' ? argument.trim() : '';
      let { checkpoint: checkpointPath, message: initialMessage = '' } = typeof argument === 'string'
        ? { checkpoint: input } : argument;
      if (input.startsWith('--start ')) {
        let ambiguousPath = false;
        try { await access(resolve(ctx.cwd, input)); ambiguousPath = true; } catch { /* Not a pathname. */ }
        if (ambiguousPath) {
          ctx.ui.notify('Ambiguous checkpoint path; use an absolute path for registration', 'warning'); return;
        }
        let request;
        try { request = JSON.parse(input.slice('--start '.length)); } catch { /* Invalid request below. */ }
        if (!request || typeof request.checkpoint !== 'string' ||
            typeof request.message !== 'string' || !request.checkpoint.trim() || !request.message.trim() ||
            !ctx.isIdle()) {
          ctx.ui.notify('Usage: /continuation-worker --start {"checkpoint":"/path","message":"task"} (idle only)', 'warning');
          return;
        }
        checkpointPath = request.checkpoint;
        initialMessage = request.message;
      }
      if (initialMessage && !ctx.isIdle()) {
        ctx.ui.notify('Wait until idle before supplying an initial task', 'warning'); return;
      }
      const workerId = randomUUID();
      const checkpoint = managed ? managedCheckpointPath(root, workerId) : resolve(ctx.cwd, checkpointPath);
      if (!managed) {
        try {
          if (!(await stat(checkpoint)).isFile()) {
            ctx.ui.notify('Checkpoint must be an existing file, not a directory or other resource', 'error'); return;
          }
        } catch {
          ctx.ui.notify('Existing checkpoint file required', 'error'); return;
        }
      }
      const session = currentSession(ctx);
      if (!stillEligible() || guard.blocked || guard.revision !== registrationRevision || stopVersion !== registrationVersion) {
        ctx.ui.notify('Registration interrupted by another interaction; inspect before retrying.', 'warning'); return;
      }
      if (!delegated && !confirmed && !await (managed ? confirmWorkerStart(guard, false) :
        guard.confirm('Register continuation worker?', `Bind this session and checkpoint for observation?\n${checkpoint}${initialMessage ?
          '\nStart the explicitly supplied initial user message after registration?' : ''}`))) return;
      if (stopVersion !== registrationVersion || guard.revision !== registrationRevision) {
        ctx.ui.notify('Registration interrupted during confirmation; no message sent.', 'warning'); return;
      }
      const record = { workerId, sessionId: session.id, sessionFile: session.file,
        paneId, checkpoint, cwd: ctx.cwd, socketPath, stateRoot: root, paused: true, requiresReady: true,
        ...(managed ? { managedInput: true, managedCheckpoint: true } : {}),
        ...(delegated ? { delegationId: delegated.id } : {}),
        ...(ownerEntry ? { role: 'owner', coordinatorId: ownerEntry.id } : {}) };
      const candidate = { interrupted: false, version: stopVersion };
      preparing = candidate;
      let receiver;
      let workerSaved = false;
      let observationSaved = false;
      let published = false;
      try {
        watchTerminalInput(ctx);
        await ensureRoot(root);
        // Pi allocates a journal path before its first conversation is persisted.
        // Pin that future path only for a confirmed, truly blank managed session;
        // never create the journal or a synthetic task to force native persistence.
        if (managed && !ctx.sessionManager.getEntries().some(entry =>
          entry.type === 'message' && ['user', 'assistant'].includes(entry.message?.role))) {
          try { await lstat(session.file); }
          catch (error) {
            if (error.code !== 'ENOENT') throw error;
            const directory = dirname(session.file);
            // Pi may defer creating this directory until the first turn. Make
            // the directory available to pin identity, but leave the journal to Pi.
            await mkdir(directory, { recursive: true });
            record.pendingSession = join(await realpath(directory), basename(session.file));
          }
        }
        if (managed) await atomicText(checkpoint, managedCheckpointText(ctx));
        await atomicJson(`${root}/worker-${record.workerId}.json`, record);
        workerSaved = true;
        await atomicJson(`${root}/observation-${record.workerId}.json`, {
          session, outcome: 'unknown', stop: null, schemaVersion: SCHEMA_VERSION,
          // The first turn remains held until Pi confirms it started. A plain
          // registration has no resumable stop, and its marker gates restore.
          hold: !!initialMessage, version: stopVersion,
          ...(promptScope ? { promptScope: promptScope.snapshot() } : {}),
          ...(initialMessage ? { bootstrapPending: true } : {}),
        });
        observationSaved = true;
        // The provisional receiver rejects requests until this exact worker is published.
        receiver = await connectReceiver(ctx, record);
        const ready = (checkLeaf = true) => {
          const now = currentSession(ctx);
          return stillEligible() && !candidate.interrupted && candidate.version === stopVersion && !hold && !guard.blocked &&
            guard.revision === registrationRevision &&
            now.id === session.id && now.file === session.file && (!checkLeaf || now.leaf === session.leaf) &&
            (!initialMessage || ctx.isIdle());
        };
        if (!ready()) {
          ctx.ui.notify('Registration interrupted before its first turn; no message sent. Inspect and retry once idle.', 'warning');
          return;
        }
        pi.appendEntry('pi-continuation-worker', { workerId: record.workerId,
          sessionId: record.sessionId, paneId, stateRoot: root });
        // appendEntry is synchronous but may invoke other extensions. Its effects
        // cannot confer permission if an approval hold started in the meantime.
        if (!ready(false)) {
          ctx.ui.notify('Registration interrupted before its first turn; no message sent. Inspect and retry once idle.', 'warning');
          return;
        }
        // A cancelled provisional registration may leave a session entry if
        // cleanup fails. Only this synchronous commit makes it restorable.
        commitReady(`${root}/ready-${record.workerId}.json`, record);
        worker = record;
        closeReceiver = receiver;
        receiver = undefined;
        preparing = undefined;
        published = true;
        // No await between the final live check and native user-message dispatch.
        // Pi's sendUserMessage is void: only an observed matching run establishes
        // that the first turn actually started. Never resend an uncertain message.
        if (initialMessage) {
          const pending = { worker: record, message: initialMessage, version: stopVersion, matched: false };
          initialPending = pending;
          pending.timer = setTimeout(() => {
            if (initialPending !== pending || worker !== record) return;
            initialPending = undefined;
            hold = true;
            stopVersion++;
            void observe({ session: currentSession(ctx), outcome: 'unknown', stop: null }, ctx);
            ctx.ui.notify('Initial user turn was not observed; worker held. Inspect before retrying.', 'warning');
          }, 30000);
          pending.timer.unref?.();
          pi.sendUserMessage(initialMessage);
          ctx.ui.notify(`Worker ${record.workerId} registered paused; awaiting initial user turn`, 'info');
        } else {
          if (reviewCurrentReports && !await captureExisting(ctx)) return;
          ctx.ui.notify(managed ? 'Worker registered; joining the supervisor' :
            `Worker ${record.workerId} registered paused; no continuation is active`, 'info');
        }
      } catch (error) {
        if (published) {
          if (initialPending) { clearTimeout(initialPending.timer); initialPending = undefined; }
          hold = true;
          stopVersion++;
          await observe({ session: currentSession(ctx), outcome: 'unknown', stop: null }, ctx);
        }
        report('register worker', error, ctx);
      } finally {
        if (!published) {
          if (preparing === candidate) preparing = undefined;
          stopTerminalInput?.();
          stopTerminalInput = undefined;
          const discard = [receiver && (async () => {
            try { await receiver(); } catch (error) { closeReceiver = receiver; throw error; }
          }),
            observationSaved && (() => rm(`${root}/observation-${record.workerId}.json`)),
            workerSaved && (() => rm(`${root}/worker-${record.workerId}.json`)),
            managed && (() => rm(checkpoint, { force: true }))];
          for (const effect of discard) {
            if (!effect) continue;
            try { await effect(); } catch (error) { report('discard provisional registration', error, ctx); }
          }
        }
      }
  };

  const startWorker = async (ctx, { delegated, stillEligible, request }) => {
    if (ctx.mode !== 'tui' || !socketPath || !paneId || process.env.HERDR_ENV !== '1') {
      ctx.ui.notify('Requires a Herdr-managed Pi TUI with its integration', 'error'); return;
    }
    if (preparing) {
      if (request && pendingStart === request) clearPendingStart();
      ctx.ui.notify('Worker registration is still in progress', 'warning'); return;
    }
    const initialSession = currentSession(ctx);
    const recordAtStart = worker;
    const epoch = startEpoch;
    let supervisor;
    try {
      supervisor = await readSupervisor(root);
      if (!supervisor.acceptStarts || !await ownerAlive(root, supervisor.ownerToken)) {
        if (request && pendingStart === request) clearPendingStart();
        ctx.ui.notify('Start supervision from /continuation in the intended supervisor first', 'warning'); return;
      }
    } catch (error) {
      if (request && pendingStart === request) clearPendingStart();
      if (error.code === 'ENOENT') ctx.ui.notify('Start supervision from /continuation in the intended supervisor first', 'warning');
      else report('find supervisor', error, ctx);
      return;
    }
    if (epoch !== startEpoch || (request && pendingStart !== request)) return;
    const session = currentSession(ctx);
    const guard = promptsFor(ctx);
    if (!delegated) {
      const binding = recordAtStart && supervisor.workers[recordAtStart.workerId];
      if (session.id !== initialSession.id || session.file !== initialSession.file || worker !== recordAtStart ||
          (request && (request.session.id !== session.id || request.session.file !== session.file ||
            recordAtStart !== request.worker || supervisor.ownerToken !== request.ownerToken ||
            !isDeepStrictEqual(binding, request.binding)))) {
        if (request) clearPendingStart();
        ctx.ui.notify('Worker or supervisor changed; Start/Return cancelled', 'warning'); return;
      }
      if (request && (guard.blocked || !ctx.isIdle())) return;
      if (!request && guard.blocked) {
        ctx.ui.notify('Resolve the open Pi prompt before confirming Start/Return', 'warning'); return;
      }
      if (request) clearPendingStart();
    }
    const entries = ctx.sessionManager.getBranch();
    if (Object.values(supervisor.retiredWorkers).some(old => old.sessionId === session.id || old.sessionFile === session.file)) {
      ctx.ui.notify(workerStartRefusal('WORKER_RETIRED'), 'warning'); return;
    }
    const coordinatorEntry = entries.filter(entry => entry.type === 'custom' &&
      entry.customType === 'pi-continuation-coordinator' && entry.data?.sessionId === session.id).at(-1)?.data;
    const returningInboxWorker = coordinatorEntry?.role === 'reader-inbox' && recordAtStart &&
      supervisor.workers[recordAtStart.workerId]?.sessionFile === session.file;
    if (session.id === supervisor.supervisorSession ||
        (coordinatorEntry && coordinatorEntry.role !== 'owner' && !returningInboxWorker)) {
      ctx.ui.notify('A supervisor or ordinary coordinator cannot become a worker', 'error'); return;
    }
    if (!delegated && !request && !ctx.isIdle()) {
      const intent = { ctx, session, worker, binding: worker && supervisor.workers[worker.workerId],
        ownerToken: supervisor.ownerToken };
      if (!await confirmWorkerStart(guard, !!worker, intent.binding?.stopped, true)) return;
      const now = currentSession(ctx);
      if (epoch !== startEpoch || worker !== intent.worker || now.id !== session.id || now.file !== session.file) {
        ctx.ui.notify('Worker or its hold changed during confirmation; Start/Return cancelled', 'warning'); return;
      }
      pendingStart = intent;
      ctx.ui.setStatus?.('continuation-start', 'Start/Return waiting · /continuation to cancel');
      ctx.ui.notify('Start/Return confirmed; waiting for Pi to settle', 'info');
      return;
    }
    if (!worker) {
      // Do not create a new registration to escape a disabled committed binding.
      for (const entry of entries.filter(entry => entry.type === 'custom' &&
        entry.customType === 'pi-continuation-worker' && entry.data?.sessionId === session.id)) {
        const { stateRoot, workerId } = entry.data;
        if ((stateRoot !== undefined && stateRoot !== root) || !isId(workerId)) {
          ctx.ui.notify('This session has another or unknown registration owner; inspect before start', 'warning'); return;
        }
        try {
          await access(`${root}/ready-${workerId}.json`);
          ctx.ui.notify('This session has an inactive registration; inspect and reload before start', 'warning'); return;
        } catch (error) { if (error.code !== 'ENOENT') { report('inspect registration', error, ctx); return; } }
        if (stateRoot === undefined) {
          ctx.ui.notify('This session has another or unknown registration owner; inspect before start', 'warning'); return;
        }
      }
      await registerWorker('', ctx, true, delegated, request ?
        () => epoch === startEpoch && ctx.isIdle() : stillEligible, { ownerEntry: coordinatorEntry, confirmed: !!request });
      if (!worker) return;
    } else {
      const version = stopVersion;
      const stopped = supervisor.workers[worker.workerId]?.stopped;
      if (!request && !await confirmWorkerStart(guard, true, stopped)) return;
      const now = currentSession(ctx);
      if (version !== stopVersion || now.id !== session.id || now.file !== session.file ||
          now.leaf !== session.leaf || guard.blocked) {
        ctx.ui.notify('Worker changed during confirmation; start not accepted', 'warning'); return;
      }
      await pendingWrite;
      const prior = await readObservation(root, worker.workerId);
      const fresh = currentSession(ctx);
      if (worker?.sessionId !== session.id || version !== stopVersion ||
          fresh.id !== now.id || fresh.file !== now.file || fresh.leaf !== now.leaf || guard.blocked ||
          (request && (!ctx.isIdle() || epoch !== startEpoch))) {
        ctx.ui.notify('Worker changed while inspecting the held report; start not accepted', 'warning'); return;
      }
      const currentReport = ctx.isIdle() ? currentHeldReport(prior, ctx, version, now) ??
        (worker.managedInput && prior.parkedReport ? currentHeldReport(prior.parkedReport, ctx, version, now) : null) : null;
      const unchanged = !prior.hold && prior.version === version &&
        prior.session.id === now.id && prior.session.file === now.file && prior.session.leaf === now.leaf;
      worker.managedInput = true;
      hold = false; holdReason = undefined; holdError = undefined; parkedReport = undefined;
      stopVersion++;
      if (!await observe(currentReport ?? (unchanged ? prior :
        { session: now, outcome: ctx.isIdle() ? 'unknown' : 'working', stop: null }), ctx)) return;
    }
    const record = worker;
    if (!record) return;
    record.stateRoot = root;
    record.start = { nonce: delegated?.id ?? randomUUID(), ownerToken: supervisor.ownerToken,
      ...(supervisor.workers[record.workerId]?.stopped ?
        { returnToken: supervisor.workers[record.workerId].stopToken } : {}) };
    const version = stopVersion;
    const pinned = currentSession(ctx);
    const unchanged = () => worker === record && version === stopVersion && !guard.blocked &&
      isDeepStrictEqual(currentSession(ctx), pinned);
    try {
      await atomicJson(`${root}/worker-${record.workerId}.json`, record);
      const sendJoin = async () => {
        const { workerId } = record;
        const start = record.start;
        let reply, failure;
        try {
          reply = await sendAction(root, { type: 'worker-start', workerId, ...start }, 'supervisor',
            delegated ? undefined : { timeoutMs: WORKER_JOIN_TIMEOUT_MS });
        }
        catch (error) { failure = error; }
        if (!reply?.accepted && !reply?.replacementRequired) {
          // A reply can be lost after the supervisor committed the join. Read
          // the exact receipt instead of resending or inventing a new hold.
          const saved = await readSupervisor(root).catch(() => undefined);
          const receipt = committedJoin(saved, record, start);
          if (receipt) return receipt;
        }
        if (failure) throw failure;
        return reply;
      };
      let result = await sendJoin();
      if (result.replacementRequired && result.workerId === record.workerId &&
          result.nonce === record.start.nonce && result.ownerToken === supervisor.ownerToken &&
          isId(result.replaceWorkerId) && unchanged()) {
        const replaceWorkerId = result.replaceWorkerId;
        if (await guard.confirm('Retire old worker registration and start this session?',
          `This pane has an older registration (${replaceWorkerId}). Retire it and register this session as a fresh worker? ` +
          'Old history is retained; no approvals, continuation budget or task authority are inherited. Other scope pauses remain unchanged.')) {
          if (unchanged()) {
            record.start = { nonce: randomUUID(), ownerToken: supervisor.ownerToken, replaceWorkerId };
            await atomicJson(`${root}/worker-${record.workerId}.json`, record);
            if (unchanged()) result = await sendJoin();
          }
        }
      }
      if (!result.accepted || result.workerId !== record.workerId || result.nonce !== record.start.nonce ||
          result.ownerToken !== supervisor.ownerToken) {
        hold = true; holdReason = 'restored'; stopVersion++;
        await observe({ session: currentSession(ctx), outcome: 'unknown', stop: null }, ctx);
        ctx.ui.notify(result.replacementRequired ?
          'Replacement not confirmed or worker changed; old registration retained, new worker held' :
          workerStartRefusal(result.code), 'warning'); return;
      }
      notifyJoined(ctx, result);
    } catch (error) {
      if (worker !== record) return;
      // Preserve intervening input, prompt and run holds; only a fence created
      // by this timeout can be released by a matching receipt.
      if (!hold) {
        const awaitReceipt = !delegated && error.code === 'IPC_TIMEOUT' && unchanged() && ctx.isIdle();
        hold = true; holdReason = 'restored'; stopVersion++;
        joinPending = awaitReceipt ? { start: record.start, version: stopVersion } : undefined;
        if (!await observe({ session: currentSession(ctx), outcome: 'unknown', stop: null }, ctx)) return;
        if (awaitReceipt) {
          ctx.ui.notify('Worker join is awaiting supervisor confirmation; work remains held until confirmed.', 'warning');
          if (joinPending?.start === record.start) await watchLateJoin(ctx, record, joinPending, pinned);
          return;
        }
      }
      report('start worker', error, ctx);
    }
  };

  let taskQuestion;
  pi.registerTool({
    name: 'continuation_wait_for_files', label: 'Wait for missing task files',
    description: 'Record exact missing checkout-relative files needed by already-approved work in a manual supervised worker. ' +
      'Do any independent approved work first. Use only when no remaining approved step is actionable. ' +
      'Finish the turn and tell the user which paths to supply in this pane. Never use for permission, a native approval, or review.',
    parameters: Type.Object({ files: Type.Array(Type.String({ maxLength: 240 }), { minItems: 1, maxItems: 6 }) }),
    async execute(_id, { files }, _signal, _update, ctx) {
      const binding = worker;
      const session = currentSession(ctx);
      const version = stopVersion;
      if (!binding || binding.role || binding.delegationId || hold || promptsFor(ctx).blocked ||
          binding.sessionId !== session.id || binding.sessionFile !== session.file || !validPrerequisiteFiles(files))
        throw new Error('Requires an exact unheld manual worker and distinct checkout-relative file paths');
      const previous = await readPrerequisite(root, binding);
      const checkout = await checkoutRoot(binding.cwd);
      const present = await Promise.all(files.map(file => inputFilePresent(checkout, file)));
      if (previous?.status === 'waiting' || stagedPrerequisites || present.some(Boolean) || worker !== binding ||
          stopVersion !== version || hold || promptsFor(ctx).blocked || !isDeepStrictEqual(currentSession(ctx), session))
        throw new Error('A wait is already pending or the paths are not all missing; inspect before waiting');
      stagedPrerequisites = { binding, files: [...files] };
      return { content: [{ type: 'text', text: 'File wait staged. Finish the turn and ask for the named paths. Do not ask the user to clear or return supervision.' }] };
    },
  });
  pi.registerTool({
    name: 'continuation_writer_question', label: 'Ask the assignment owner a task question',
    description: 'Ask one necessary multiple-choice question about how to perform the already-approved assignment. ' +
      'Only the delegated writer can use this. Do not use it to seek permission, expand scope, approve review findings, ' +
      'or bypass a native prompt. After requesting it, finish the turn without doing the work that depends on the answer.',
    parameters: Type.Object({ prompt: Type.String({ maxLength: 300 }),
      options: Type.Array(Type.String({ maxLength: 100 }), { minItems: 2, maxItems: 6 }) }),
    async execute(_id, args, _signal, _update, ctx) {
      const session = currentSession(ctx);
      const binding = worker;
      if (!binding?.delegationId || binding.role || binding.sessionId !== session.id || binding.sessionFile !== session.file)
        throw new Error('Requires the exact delegated writer');
      const spawn = await readJson(spawnPath(root, binding.delegationId));
      if (spawn.role !== 'writer' || spawn.status !== 'dispatched' || spawn.workerId !== binding.workerId ||
          worker !== binding || !isDeepStrictEqual(currentSession(ctx), session) || taskQuestion || hold || promptsFor(ctx).blocked)
        throw new Error('Requires the exact unheld delegated writer and one question');
      const question = { id: randomUUID(), prompt: args.prompt, options: args.options };
      if (!validTaskQuestion(question)) throw new Error('Give one short question and two to six distinct choices');
      taskQuestion = { binding, question };
      return { content: [{ type: 'text', text: 'Question staged. Finish your turn; await the exact owner’s answer.' }] };
    },
  });
  pi.on('before_agent_start', (event) => {
    // New prompts replace staged waits; low-level retries of this prompt do not.
    stagedPrerequisites = undefined;
    prerequisiteTurn = event.messageType === 'user' && event.prompt === inputForPrerequisites?.text ? inputForPrerequisites : undefined;
    inputForPrerequisites = undefined;
    if (initialPending && worker === initialPending.worker && !hold &&
        stopVersion === initialPending.version && event.messageType === 'user' &&
        event.prompt === initialPending.message) initialPending.matched = true;
  });
  pi.on('agent_start', async (_event, ctx) => {
    taskQuestion = undefined;
    let delegatedReceipt;
    if (initialPending && worker === initialPending.worker && initialPending.matched &&
        stopVersion === initialPending.version && !hold) {
      clearTimeout(initialPending.timer);
      delegatedReceipt = initialPending.delegatedReceipt;
      initialPending = undefined;
      ctx.ui.notify('Initial user turn started', 'info');
    }
    stopVersion++;
    if (!worker) return;
    previousAssistantId = lastAssistantId(ctx);
    // Every new turn invalidates the previous stop, including a human prompt.
    parkedReport = undefined;
    commandReport = undefined; commandLeaf = undefined;
    const observed = await observe({ session: currentSession(ctx), outcome: 'working', stop: null }, ctx);
    if (observed && delegatedReceipt) await atomicJson(delegatedReceipt.path,
      { id: delegatedReceipt.id, status: 'sent' });
  });
  pi.on('agent_settled', async (event, ctx) => {
    const question = taskQuestion;
    const staged = stagedPrerequisites;
    const userInput = prerequisiteTurn;
    taskQuestion = stagedPrerequisites = prerequisiteTurn = inputForPrerequisites = undefined;
    if (ctx.mode !== 'tui' || (!worker && !starting && !pendingStart)) return;
    const failed = event.aborted || [...ctx.sessionManager.getBranch()].reverse().find(e =>
      e.type === 'message' && e.message?.role === 'assistant')?.message?.stopReason === 'error';
    if (failed) invalidatePendingStart(event.aborted ? 'the turn was interrupted' : 'the turn ended in error');
    if (!worker) return;
    if (initialPending) {
      clearTimeout(initialPending.timer);
      initialPending = undefined;
      hold = true; // A different turn must not substitute for the requested first turn.
    }
    stopVersion++;
    if (failed) {
      // The latest failed outcome is separate from the origin of an unresolved
      // hold. Do not relabel an approval or replace its recorded failure time.
      if (!hold) {
        hold = true;
        holdReason = event.aborted ? 'interruption' : 'error';
        holdError = event.aborted ? undefined : { kind: 'run', at: new Date().toISOString() };
      }
      parkedReport = undefined;
    }
    try {
      const stopped = stopObservation(ctx, event.aborted, hold, stopVersion, previousAssistantId);
      if (stopped.outcome === 'approval') hold = true;
      if (question?.binding === worker && stopped.outcome === 'completed' && !hold)
        stopped.taskQuestion = question.question;
      if (stopped.outcome === 'completed' && !hold && (staged?.binding === worker || userInput?.binding === worker)) {
        const binding = worker;
        const prior = await readPrerequisite(root, binding);
        const files = prior?.status === 'waiting' ? prior.files : staged?.files;
        const checkout = prior?.status === 'waiting' && namesPrerequisite(userInput?.text, files) &&
          await checkoutRoot(binding.cwd).catch(() => undefined);
        const supplied = checkout && (await Promise.all(files.map(file => inputFilePresent(checkout, file)))).every(Boolean);
        if (worker !== binding || stopVersion !== stopped.version || hold || promptsFor(ctx).blocked ||
            !isDeepStrictEqual(currentSession(ctx), stopped.session)) return;
        if (supplied) {
          await atomicJson(prerequisitePath(root, binding.workerId), { ...prior, status: 'supplied', suppliedStop: stopped.stop });
        } else if (staged?.binding === binding && prior?.status !== 'waiting') {
          const { workerId, sessionId, sessionFile, cwd } = binding;
          await atomicJson(prerequisitePath(root, workerId), { workerId, sessionId, sessionFile, cwd,
            files: staged.files, status: 'waiting', stop: stopped.stop });
        }
      }
      if (stopped.version === stopVersion) await observe(stopped, ctx);
    } catch (error) { worker = undefined; report('observe settled turn', error, ctx); }
  });
  pi.on('agent_settled', wakePendingStart);
  const clearHold = async ctx => {
    if (!worker || !hold || ctx.mode !== 'tui') return;
    const guard = promptsFor(ctx);
    const record = worker;
    const version = stopVersion;
    const session = currentSession(ctx);
    let prior;
    if (reviewCurrentReports) {
      await pendingWrite;
      try { prior = await readObservation(root, record.workerId); }
      catch (error) { report('read held report', error, ctx); return; }
    }
    if (!await guard.confirm('Clear worker hold?',
      'Only clear after resolving the hold reason. The current unchanged report may be reassessed. ' +
      'This is not action approval or scope activation; other pauses, budgets and no-replay guards remain.')) {
      await pendingWrite;
      return;
    }
    const now = currentSession(ctx);
    if (worker !== record || stopVersion !== version || now.id !== session.id ||
        now.file !== session.file || now.leaf !== session.leaf || !ctx.isIdle()) {
      ctx.ui.notify('Worker changed during confirmation; hold retained.', 'warning'); return;
    }
    const currentReport = prior ? currentHeldReport(prior, ctx, version, now) ??
      (worker.managedInput && prior.parkedReport ? currentHeldReport(prior.parkedReport, ctx, version, now) : null) : null;
    hold = false;
    holdReason = undefined;
    holdError = undefined;
    parkedReport = undefined;
    stopVersion++;
    await observe(currentReport ?? { session: now, outcome: 'unknown', stop: null }, ctx);
  };
  pi.on('session_shutdown', async () => {
    closeJoinWatch();
    joinPending = undefined;
    startEpoch++;
    clearPendingStart();
    if (preparing) preparing.interrupted = true;
    if (initialPending) { clearTimeout(initialPending.timer); initialPending = undefined; }
    stopVersion++;
    shutdownVersion = stopVersion;
    worker = undefined;
    stopTerminalInput?.();
    stopTerminalInput = undefined;
    await pendingWrite;
    await closeReceiver?.();
    closeReceiver = undefined;
    prompts?.dispose(); prompts = undefined; promptUI = undefined;
  });
  // UI prompts, failed runs and interruptions hold until explicitly inspected.
  // Prose-only approval requests have no host signal; the pinned reply is
  // supervisor review evidence, never permission by itself.
  return {
    restoreRegistration,
    get registered() { return !!worker; }, get workerId() { return worker?.workerId; }, get hold() { return hold; },
    get interactionVersion() { return stopVersion; },
    flushObservations() { return pendingWrite; },
    launchEvidence(ctx) {
      if (!worker || worker.role !== 'owner' || !hold || holdReason !== 'typing' ||
          !commandReport || commandLeaf !== currentSession(ctx).leaf ||
          commandReport.session?.id !== worker.sessionId || commandReport.session?.file !== worker.sessionFile ||
          !ctx.isIdle() || promptsFor(ctx).blocked ||
          lastObserved?.version !== stopVersion) return;
      return { workerId: worker.workerId, stop: commandReport.stop, version: stopVersion };
    },
    takeReadOnlyMenuEvidence(ctx) {
      const submitted = menuSubmitVersion === stopVersion;
      menuSubmitVersion = undefined;
      if (submitted && worker?.managedInput && holdReason === 'typing' && commandReport &&
          commandLeaf === currentSession(ctx).leaf) return { worker, report: commandReport, version: stopVersion };
    },
    async finishReadOnlyMenu(ctx, evidence) {
      if (!evidence) return;
      await pendingWrite;
      const session = currentSession(ctx);
      if (worker !== evidence.worker || !hold || holdReason !== 'typing' || stopVersion !== evidence.version ||
          commandReport !== evidence.report || commandLeaf !== session.leaf ||
          commandReport.session?.id !== session.id || commandReport.session?.file !== session.file ||
          !ctx.isIdle() || promptsFor(ctx).blocked) return;
      hold = false; holdReason = undefined; parkedReport = undefined;
      commandReport = undefined; commandLeaf = undefined;
      stopVersion++;
      await observe(evidence.report, ctx);
    },
    selectManagement(ctx, title, choices) { return promptsFor(ctx).select(title, choices); },
    inputDecision(ctx, title) { return promptsFor(ctx).input(title); },
    setTaskQuestionShortcut(enabled) { questionShortcut = enabled; },
    async restoreTaskQuestionDraft(ctx) {
      const report = commandReport;
      if (!typingNotSubmitted || !report || ctx.ui.getEditorText?.() !== '') return;
      const evidence = this.launchEvidence(ctx);
      if (evidence) await this.finishDecisionCommand(ctx, evidence);
    },
    async selectTaskQuestion(ctx, title, choices) {
      taskPicker = true;
      try { return await promptsFor(ctx).select(title, choices); }
      finally { taskPicker = false; }
    },
    async finishDecisionCommand(ctx, evidence) {
      // Do not clear a real hold, only the exact provisional typing fence for this command.
      const typing = this.launchEvidence(ctx);
      if (!typing || typing.stop !== evidence.stop || typing.version !== evidence.version) return;
      const report = commandReport;
      hold = false; holdReason = undefined; parkedReport = undefined;
      commandReport = undefined; commandLeaf = undefined;
      stopVersion++;
      await observe(report, ctx);
    },
    start: requestStart, clearHold,
    captureStartCancellation(ctx) {
      const request = pendingStart;
      if (!request) return;
      return () => {
        if (pendingStart !== request) return;
        clearPendingStart();
        ctx.ui.notify('Pending Start/Return cancelled', 'info');
      };
    },
    registerPinned: (ctx, checkpoint, message) => registerWorker({ checkpoint, message }, ctx),
    onRetainedAssignment(handler) { retainedAssignment = handler; },
    async adoptRetained(ctx, prior, next, stillCurrent) {
      const session = currentSession(ctx);
      const version = stopVersion;
      const eligible = () => worker === prior && !hold && !promptsFor(ctx).blocked && ctx.isIdle() &&
        !initialPending && stopVersion === version && currentSession(ctx).leaf === session.leaf && stillCurrent();
      if (!eligible() || next.sessionId !== session.id || next.sessionFile !== session.file || next.paneId !== paneId)
        throw new Error('Exact retained session changed');
      const record = { ...prior, workerId: next.workerId, delegationId: next.delegationId,
        coordinatorId: next.coordinatorId, checkpoint: next.checkpoint, assignmentBoundary: session.leaf,
        start: undefined, pendingSession: undefined, requiresReady: true };
      const receiver = await connectReceiver(ctx, record);
      let published = false;
      try {
        await atomicText(record.checkpoint, managedCheckpointText(ctx, session.leaf));
        await atomicJson(join(root, `worker-${record.workerId}.json`), record);
        await atomicJson(join(root, `observation-${record.workerId}.json`), {
          session, schemaVersion: SCHEMA_VERSION, outcome: 'unknown', stop: null, hold: false, version,
        });
        if (!eligible()) throw new Error('Retained assignment interrupted before adoption');
        commitReady(join(root, `ready-${record.workerId}.json`), record);
        pi.appendEntry('pi-continuation-worker', { workerId: record.workerId,
          sessionId: session.id, paneId, stateRoot: root });
        const previousReceiver = closeReceiver;
        closeReceiver = receiver;
        worker = record;
        lastObserved = undefined;
        parkedReport = commandReport = commandLeaf = undefined;
        published = true;
        // The old listener is handling this request. Drain asynchronously.
        void previousReceiver?.().catch(error => report('retire receiver', error, ctx));
      } finally {
        if (!published) await receiver();
      }
    },
    get confirming() { return prompts?.confirming === true; },
    get promptBlocked() { return !prompts?.intact || prompts.blocked; },
    confirmDelegation(ctx, title, message) { return promptsFor(ctx).confirm(title, message); },
    async enrollDelegated(ctx, ticket, stillEligible) {
      if (worker || preparing || starting || !ctx.isIdle() || promptsFor(ctx).blocked || hold)
        throw new Error('Delegated enrollment requires a new idle unheld worker');
      const saved = await readJson(spawnPath(root, ticket.id));
      const session = currentSession(ctx);
      const owner = ctx.sessionManager.getBranch().find(e => e.type === 'custom' &&
        e.customType === 'pi-continuation-coordinator' && e.data?.role === 'owner' && e.data.sessionId === session.id);
      const record = { sessionId: session.id, sessionFile: session.file, paneId, cwd: ctx.cwd,
        start: { nonce: saved.id }, delegationId: saved.id,
        ...(owner ? { role: 'owner', coordinatorId: owner.data.id } : {}) };
      await delegatedStart(root, saved.id, record, await readSupervisor(root), await snapshot(socketPath));
      starting = true;
      try { await startWorker(ctx, { delegated: saved, stillEligible }); }
      finally { starting = false; }
    },
    async dispatchDelegated(ctx, ticket, message) {
      const record = worker;
      const session = currentSession(ctx);
      if (!record || record.delegationId !== ticket.id || record.workerId !== ticket.workerId ||
          record.sessionId !== ticket.child.sessionId || record.sessionFile !== ticket.child.sessionFile ||
          session.id !== record.sessionId || session.file !== record.sessionFile || hold ||
          promptsFor(ctx).blocked || !ctx.isIdle() || initialPending)
        throw new Error('Delegated assignment is not eligible');
      const version = stopVersion;
      const path = join(root, `spawn-receipt-${ticket.id}.json`);
      await claim(path, { id: ticket.id, status: 'accepted' });
      if (worker !== record || stopVersion !== version || hold || promptsFor(ctx).blocked ||
          !ctx.isIdle() || currentSession(ctx).leaf !== session.leaf)
        throw new Error('Delegated assignment changed before dispatch; inspect accepted receipt');
      const pending = { worker: record, message, version, matched: false,
        delegatedReceipt: { path, id: ticket.id } };
      initialPending = pending;
      // Retain bootstrap uncertainty across a crash/reload, before native dispatch.
      if (!await observe({ session, outcome: 'unknown', stop: null, bootstrapPending: true }, ctx))
        throw new Error('Could not persist delegated dispatch fence');
      const live = await snapshot(socketPath);
      if (!(ticket.automatic && ticket.role === 'owner')) requireDelegationParent(live, ticket.parent);
      const savedTicket = await readJson(spawnPath(root, ticket.id));
      if (ticket.replacementWaitId && !isDeepStrictEqual(ticket, savedTicket))
        throw new Error('Replacement ticket changed before dispatch');
      const state = ticket.replacesWorker ? await readSupervisor(root) :
        (await delegatedTicketAuthority(root, ticket, ticket.replacementWaitId ? await readSupervisor(root) : undefined, live)).state;
      const binding = state.workers[record.workerId];
      const agent = live.agents.find(a => a.pane_id === paneId);
      if (savedTicket.status !== 'dispatching' || state.ownerToken !== ticket.ownerToken ||
          !await ownerAlive(root, ticket.ownerToken) || state.paused || !binding || binding.paused ||
          binding.delegationId !== ticket.id ||
          (ticket.replacesWorker && state.retiredWorkers[ticket.replacesWorker]?.retiredBy !==
            state.closedAssignments[ticket.replacesGrant]?.launchId) ||
          state.routes[binding.route]?.paused || !sameOccupant(agent, binding) || !isSettled(agent) ||
          worker !== record || stopVersion !== version || hold || promptsFor(ctx).blocked || !ctx.isIdle() ||
          currentSession(ctx).id !== session.id || currentSession(ctx).file !== session.file)
        throw new Error('Delegated assignment interrupted before dispatch');
      pending.timer = setTimeout(() => {
        if (initialPending !== pending || worker !== record) return;
        initialPending = undefined; hold = true; holdReason = 'restored'; stopVersion++;
        void observe({ session: currentSession(ctx), outcome: 'unknown', stop: null }, ctx);
      }, 10000);
      pending.timer.unref?.();
      try { pi.sendUserMessage(message); }
      catch (error) {
        clearTimeout(pending.timer); initialPending = undefined;
        hold = true; holdReason = 'restored'; stopVersion++;
        await observe({ session: currentSession(ctx), outcome: 'unknown', stop: null }, ctx);
        throw error;
      }
    },
  };
}
