import { watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { Type } from 'typebox';
import { ensureRoot, defaultRoot, readJson, atomicJson, claim, release } from './store.mjs';
import { claimSupervisor, supervisorLockPath } from './supervisor-lock.mjs';
import { busyReader, readerUpdates, sameOccupant, snapshot, isSettled, request as herdrRequest } from './herdr.mjs';
import { observe } from './subscription.mjs';
import { sendAction, ownerAlive, ownerServer } from './ipc.mjs';
import { readSupervisor, readObservation, ownerDecisionEvidence, newSupervisor, isId as uuid,
  ownerRolloverBlocker, selectedReviewFinding, validReviewFindings, validTaskQuestion, matchesTaskQuestion } from './contracts.mjs';
import { diagnostics, observationOperations, workerStartRefusal } from './diagnostics.mjs';
import { abandonLaunchApproval, abandonLaunchAssignment, activateReplacementEnrollment, activateRetainedOwnerResume, archiveLaunchNotices,
  bindRetainedOwnerResume, closeLaunchAssignment,
  endedSupervisorPath, enqueueAssignment, finishRetainedAssignment, finishRetainedWriterReplacement, prepareRetainedOwnerResume,
  prepareRetainedWriterTicket, recordAssignmentOutcome, retainedAbsentOwnerCandidate, retainedWriterCandidate, spawnPath, startRetainedAssignment, supervisorPendingPath,
  supervisorStartPath, transferRetainedWriterClaim, withSupervisorStartupFence } from './delegation.mjs';
import { attentionContent } from './attention.mjs';
import { readPrerequisite } from './prerequisites.mjs';
import { refillReader, findReusableReader, readerAvailableAfterDeparture, readerRequesterEligible,
  rememberReaderQueueCompletion } from './reader-queue.mjs';
import { applyManagementControl, managementMessage } from './management.mjs';
import { createAnnotations } from './annotations.mjs';
import { displayName } from './status.mjs';
import { checkWorkerHandoff, withWorkerHandoff } from './ownership.mjs';
import { readWorkerRegistration, pinnedCheckpoint, workerCandidate, workerStartCandidate,
  coordinatorCandidate, requireReplaceableWorker } from './bindings.mjs';
import { checkpointHash, isReportNotice, planDisposition, recordDisposition, addNotice, prepareResume, confirmResume,
  resolveResume, setScopePaused, returnStoppedWorker, recoverUncertain, recordUnresolvedAttention, unresolvedDecisionAtStop,
  recipientFor, pauseWorker, pauseUncertainResume } from './policy.mjs';

const stateFile = root => join(root, 'supervisor.json');
const heldReport = 'Report held; requested action was not accepted. Do not retry while held or clear it yourself. ' +
  'After explicit human Clear, fresh attention may allow reassessment of the same current report and stop ID. ' +
  'Clear is not action approval, scope activation or permission to replay a delivered action.';
const observationPause = 'Herdr observation lost';
const observationCauses = {
  connection: 'Herdr connection lost', handshake: 'Herdr subscription handshake failed',
  snapshot: 'Herdr snapshot unavailable',
};

export function bindSupervisor(pi, { root = defaultRoot(), socketPath = process.env.HERDR_SOCKET_PATH,
  paneId = process.env.HERDR_PANE_ID, allowExperimentalActivation = process.env.PI_CONTINUATION_EXPERIMENTAL_ACTIVATION === '1',
  startOwnerServer = ownerServer, retainedSend = sendAction, sendWorkerAction = sendAction,
  legacySupervisorCommand = false } = {}) {
  const bootstrapId = process.env.PI_CONTINUATION_SUPERVISOR_START;
  let state, displayState, annotations;
  const annotationReport = diagnostics('annotations');
  const report = diagnostics('supervisor');
  let diagnosticContext;
  let closeOwner;
  let drainingOwner;
  let closeEvents;
  let watcher;
  let lastSnapshot;
  let wakePending = false;
  let queuedAttention = [];
  let attentionTurn = [];
  let subscriptionLive = false;
  let observationIssue, observationFailure;
  let recoveringObservation = false;
  let observationEpoch = 0;
  let promptActive = false;
  let inputVersion = 0;
  let serial = Promise.resolve();
  // Serialize snapshots too: a slower old rename must not overwrite a human pause.
  let writes = Promise.resolve();
  let persistenceFailed = false;
  const commit = () => {
    const saved = structuredClone(state);
    const writing = writes.then(async () => {
      if (persistenceFailed) saved.paused = true;
      try {
        await atomicJson(stateFile(root), saved);
        displayState = saved;
        void annotations?.refresh();
      }
      catch (error) {
        // Fence every entry point, including human commands outside the model queue.
        // A failed pause must not leave receivers trusting the old active snapshot.
        persistenceFailed = true;
        state.paused = true;
        subscriptionLive = false;
        closeEvents?.();
        void annotations?.refresh();
        const closing = closeOwner;
        closeOwner = undefined;
        // Withdraw the listener now, but do not await its drain from the IPC
        // handler whose save failed. The handler must return before drain ends.
        if (closing) drainingOwner = closing().catch(failure => {
          report('drain owner endpoint', failure, diagnosticContext);
        });
        throw report('persist state', error, diagnosticContext);
      }
    });
    // Keep the error visible to this caller, but allow the fail-closed pause write.
    writes = writing.catch(() => {});
    return writing;
  };
  const notify = (ctx, message, level = 'info') => ctx.ui.notify(message, level);
  const active = () => !!state && !!closeOwner;
  const queue = work => {
    serial = serial.then(work).catch(async error => {
      state.paused = true;
      if (error !== report.lastError) report('supervise', error, diagnosticContext);
      state.reason = 'Internal error: global continuation paused for inspection';
      state.failure = report.last;
      try { await commit(); }
      catch { /* commit already withdrew the owner; lock/intents remain for inspection. */ }
      return state.reason;
    });
    return serial;
  };
  const current = async (workerId, stop) => {
    const binding = state.workers[workerId];
    const agent = lastSnapshot?.agents.find(a => a.pane_id === binding?.paneId);
    if (!binding || !sameOccupant(agent, binding))
      return { refusal: 'Worker identity unavailable; inspect the exact binding. No action accepted.' };
    if (!isSettled(agent) || agent.completion_seq == null)
      return { refusal: 'Worker has no eligible settled Herdr turn. No action accepted; await fresh attention.' };
    const observation = await readObservation(root, workerId);
    if (observation.session.id !== binding.sessionId || observation.session.file !== binding.sessionFile ||
        !observation.stop || observation.stop !== stop)
      return { refusal: 'Stale report or stop ID; use current attention, not this old request. No action accepted.' };
    if (observation.hold || observation.outcome === 'approval') return { refusal: heldReport };
    if (observation.taskQuestion) return { refusal: 'This exact report is waiting for an owner task-question answer.' };
    if ((await readPrerequisite(root, binding))?.status === 'waiting')
      return { refusal: 'This worker is waiting for named task files, not a Return to supervision action.' };
    if (observation.outcome !== 'completed')
      return { refusal: 'Report is not a successfully completed eligible turn. No action accepted; inspect the worker.' };
    return { observation };
  };
  // Herdr can block mid-turn, before any native assistant stop exists. This is
  // supervisor-owned attention only: never write it into worker observations.
  const blockedStop = (workerId, agent) => {
    if (agent.agent_status !== 'blocked') { delete state.blocked[workerId]; return null; }
    const sequence = agent.state_change_seq;
    if (!Number.isSafeInteger(sequence) || sequence < 0) return null;
    if (state.blocked[workerId]?.sequence !== sequence)
      state.blocked[workerId] = { sequence, stop: randomUUID() };
    return { stop: state.blocked[workerId].stop, outcome: 'blocked',
      statusEvidence: `Herdr reports blocked at state sequence ${sequence}; inspect the worker's current prompt. This status does not grant approval.` };
  };
  const checkpointPath = workerId => pinnedCheckpoint(root, workerId, state.workers[workerId]);
  const acknowledgeWaitingOwner = async id => {
    const binding = state.workers[id];
    const observed = await readObservation(root, id);
    if (observed.outcome === 'completed' && !observed.hold && observed.stop &&
        observed.session.id === binding.sessionId && observed.session.file === binding.sessionFile &&
        state.handled[id] !== observed.stop) {
      recordDisposition(state, id, observed.stop, 'acknowledge');
      return true;
    }
    return false;
  };
  const retainedStarting = id => Object.values(state.retainedAssignments ?? {}).some(transition =>
    !transition.completed && [transition.ownerTicket.workerId, transition.writerTicket.workerId].includes(id));
  const isolateUnavailable = async () => {
    if (!active() || !lastSnapshot) return;
    let changed = false;
    for (const route of Object.values(state.routes)) {
      if (route.paused || !route.coordinator) continue;
      const agent = lastSnapshot.agents.find(a => a.pane_id === route.coordinator.paneId);
      if (!sameOccupant(agent, route.coordinator)) {
        route.paused = true;
        route.reason = 'Coordinator identity unavailable; inspect before activation';
        changed = true;
      }
    }
    for (const [id, binding] of Object.entries(state.workers)) {
      if (binding.paused || retainedStarting(id)) continue;
      const agent = lastSnapshot.agents.find(a => a.pane_id === binding.paneId);
      let reason;
      if (!sameOccupant(agent, binding)) reason = 'Worker identity unavailable';
      else if (binding.recipient && !sameOccupant(lastSnapshot.agents.find(a =>
        a.pane_id === binding.recipient.paneId), binding.recipient)) {
        if (binding.readerAvailable && (state.paused || state.routes[binding.route]?.paused)) continue;
        let available;
        try {
          available = await readerAvailableAfterDeparture(root, state, binding, lastSnapshot);
          if (available && binding.readerAvailable?.ownerToken !== state.ownerToken) {
            available = await rememberReaderQueueCompletion(root, state, binding, lastSnapshot);
            if (available) {
              binding.readerAvailable = { ownerToken: state.ownerToken };
              changed = true;
            }
          }
        } catch (error) {
          available = false;
          report('verify released reader', error, diagnosticContext);
        }
        if (available) continue;
        reason = 'Assignment owner unavailable';
      } else {
        try {
          await checkpointPath(id);
          if (binding.delegationId) {
            const spawn = await readJson(spawnPath(root, binding.delegationId));
            if (spawn.status !== 'dispatched') {
              const observed = await readObservation(root, id);
              // A pre-dispatch enrollment hold is not a worker pause: there
              // is no assigned stop to continue. Keep all existing pauses
              // and let the original requester reconcile the exact attempt.
              const enrollmentOnly = spawn.status === 'held' && spawn.heldBeforeDispatch === true && !spawn.workerId &&
                binding.lastStartNonce === spawn.id && spawn.child?.sessionId === binding.sessionId &&
                spawn.child?.sessionFile === binding.sessionFile && spawn.child?.paneId === binding.paneId &&
                !observed.stop && !observed.hold && !observed.bootstrapPending;
              if ((spawn.status === 'held' && !enrollmentOnly) || observed.stop)
                reason = 'Delegated startup/task delivery requires inspection';
            }
          }
          if (!reason) {
            const persisted = await checkWorkerHandoff(root, id, binding);
            if (persisted && binding.pendingSession) {
              delete binding.pendingSession;
              changed = true;
            }
          }
        } catch (error) {
          reason = error.code === 'OWNERSHIP_FENCE' ? 'Worker ownership unavailable' : 'Worker checkpoint unavailable';
          report('read checkpoint', error, diagnosticContext);
          binding.failure = report.last;
        }
      }
      if (!reason || binding.paused) continue;
      delete binding.readerAvailable;
      pauseWorker(state, id);
      binding.reason = reason;
      changed = true;
      if (recipientFor(state, id)) {
        const noticeId = randomUUID();
        addNotice(state, { id: noticeId, workerId: id, kind: 'blocker',
          text: reason + '; inspect exact binding before activation', route: binding.route });
      }
    }
    if (changed) await commit();
  };
  const pendingReaderUpdates = (workerId, stop) => {
    const repair = state.repair[workerId];
    if (repair?.stop === stop && repair.readers) return readerUpdates(repair.readers, lastSnapshot.agents);
  };
  const attention = async () => {
    if (!active() || !allowExperimentalActivation || !subscriptionLive || state.paused) return [];
    const result = [];
    for (const [id, binding] of Object.entries(state.workers)) {
      if (binding.paused || retainedStarting(id) || state.routes[binding.route]?.paused) continue;
      if (state.ownerWaits?.[id]) {
        try {
          if (await acknowledgeWaitingOwner(id)) await commit();
        } catch (error) { if (error.code !== 'ENOENT') report('read waiting owner', error, diagnosticContext); }
        continue;
      }
      try {
        const agent = lastSnapshot?.agents.find(a => a.pane_id === binding.paneId);
        if (!sameOccupant(agent, binding)) continue;
        let stop = blockedStop(id, agent);
        if (!stop) {
          stop = await readObservation(root, id);
          if (stop.session?.id !== binding.sessionId || !stop.stop ||
              !['completed', 'approval', 'aborted', 'error'].includes(stop.outcome)) continue;
          if (stop.outcome === 'completed' && (stop.taskQuestion || !isSettled(agent) || agent.completion_seq == null ||
              (!stop.hold && (await readPrerequisite(root, binding))?.status === 'waiting'))) continue;
        }
        const updates = stop.outcome === 'completed' && !stop.hold ? pendingReaderUpdates(id, stop.stop) : undefined;
        if (updates?.length === 0) continue;
        if (stop.outcome === 'blocked' ? !state.blocked[id].handled : state.handled[id] !== stop.stop)
          result.push({ id, stop, readerUpdates: updates });
      } catch (error) {
        // No observation yet is normal; a malformed/unreadable record is not.
        if (error.code !== 'ENOENT') report('read observation', error, diagnosticContext);
      }
    }
    return result;
  };
  const staleReportNotice = async notice => {
    notice.status = 'stale';
    const disposition = state.dispositions[notice.workerId];
    if (disposition?.stop === notice.stop && disposition.action === notice.kind &&
        state.handled[notice.workerId] === notice.stop && state.resumed[notice.workerId] !== notice.stop)
      delete state.handled[notice.workerId];
    await commit();
  };
  const noticeOwner = notice => notice.recipient && Object.entries(state.workers).find(([, worker]) =>
    worker.role === 'owner' && worker.coordinatorId === notice.recipient.id &&
    worker.sessionId === notice.recipient.sessionId);
  const markNoticeSent = async (notice, owner, inOwnerContext) => {
    notice.status = 'sent';
    if (inOwnerContext && owner && state.ownerWaits[owner[0]]?.kind === 'child' &&
        state.ownerWaits[owner[0]].children.includes(notice.workerId)) {
      await acknowledgeWaitingOwner(owner[0]);
      delete state.ownerWaits[owner[0]];
    }
  };
  const settleReportMail = async () => {
    let changed = false;
    for (const notice of Object.values(state.notices)) {
      if (notice.status !== 'sending' || !isReportNotice(notice.kind) || !notice.recipient) continue;
      let receipt;
      try { receipt = await readJson(join(root, `receipt-${notice.id}.json`)); }
      catch (error) {
        if (error.code !== 'ENOENT') report('read report mail receipt', error, diagnosticContext);
        continue;
      }
      if (!reportMailReceipt(notice, receipt)) continue;
      if (receipt.status === 'sent') {
        await markNoticeSent(notice, noticeOwner(notice), receipt.presentation === 'journal');
      } else if (receipt.status === 'uncertain' || (lastSnapshot &&
          !sameOccupant(lastSnapshot.agents.find(a => a.pane_id === notice.recipient.paneId), notice.recipient))) {
        if (state.workers[notice.workerId]) pauseWorker(state, notice.workerId);
        notice.status = 'uncertain';
      } else continue;
      changed = true;
    }
    return changed;
  };
  const reportMailReceipt = (notice, receipt) => receipt.mode === 'report-mail' && receipt.id === notice.id &&
    receipt.recipientId === notice.recipient?.id && receipt.sessionId === notice.recipient.sessionId &&
    receipt.sessionFile === notice.recipient.sessionFile;
  const flushNotices = async reportRecipient => {
    if (!active() || !allowExperimentalActivation || !subscriptionLive || !lastSnapshot) return;
    if (await settleReportMail()) await commit();
    for (const notice of Object.values(state.notices ?? {})) {
      if (reportRecipient && (!isReportNotice(notice.kind) || notice.recipient?.id !== reportRecipient)) continue;
      // Historical abandonment retains unknown pending outcomes for inspection,
      // but a later route coordinator must never replay a retired sender's notice.
      if (notice.status !== 'pending' || !state.workers[notice.workerId]) continue;
      const route = state.routes[notice.route];
      const recipient = notice.recipient ?? route?.coordinator;
      if (!route || !recipient ||
          (notice.recipient && state.workers[notice.workerId]?.recipient?.id !== recipient.id)) continue;
      const owner = noticeOwner(notice);
      const reportMail = isReportNotice(notice.kind) &&
        ((owner && !owner[1].stopped) || notice.recipient?.role === 'reader-inbox');
      if (notice.kind === 'handoff' && !reportMail) continue;
      if (!reportMail && (state.paused || route.paused ||
          (owner && ['user', 'released'].includes(state.ownerWaits[owner[0]]?.kind)))) continue;
      const agent = lastSnapshot.agents.find(a => a.pane_id === recipient.paneId);
      if (!sameOccupant(agent, recipient)) {
        // Missing recipients leave notices pending. Persist the pause or a
        // delivery-pause fence change, not the same state on every wake.
        if (notice.recipient &&
            (!state.workers[notice.workerId].paused || state.inflight[notice.workerId]?.deliveryPause !== undefined)) {
          pauseWorker(state, notice.workerId);
          await commit();
        }
        continue;
      }
      if (!reportMail && !isSettled(agent)) continue;
      if (isReportNotice(notice.kind)) {
        try {
          const latest = await readObservation(root, notice.workerId);
          const worker = state.workers[notice.workerId];
          const liveWorker = lastSnapshot.agents.find(a => a.pane_id === worker?.paneId);
          const report = await readFile(await checkpointPath(notice.workerId), 'utf8');
          if (latest.stop !== notice.stop || latest.outcome !== 'completed' || latest.hold ||
              latest.session.id !== worker?.sessionId || latest.session.file !== worker?.sessionFile ||
              !sameOccupant(liveWorker, worker) || !isSettled(liveWorker) ||
              checkpointHash(report) !== notice.reportHash) {
            await staleReportNotice(notice); continue;
          }
        } catch (error) {
          if (error.code !== 'ENOENT') report('check completion freshness', error, diagnosticContext);
          continue;
        }
      }
      delete notice.unsentRecipient;
      notice.status = 'sending';
      await commit();
      try {
        const receipt = await withWorkerHandoff(root, notice.workerId, state.workers[notice.workerId],
          { effect: true }, () => sendAction(root, { ...notice, ownerToken: state.ownerToken }, recipient.id));
        if (receipt.accepted === false && receipt.stale === true && receipt.id === notice.id) {
          if (isReportNotice(notice.kind)) await staleReportNotice(notice);
          else { notice.status = 'stale'; await commit(); }
          continue;
        }
        if (receipt.accepted === false && receipt.deferred === true && receipt.id === notice.id) {
          notice.status = 'pending';
          if (reportMail && receipt.alerted === true) notice.alerted = true;
          await commit();
          continue;
        }
        const saved = await readJson(join(root, `receipt-${notice.id}.json`));
        if (!receipt.accepted || receipt.id !== notice.id) throw new Error('Notice delivery uncertain');
        if (receipt.reportMail) {
          if (!reportMailReceipt(notice, saved)) throw new Error('Report mail receipt identity mismatch');
          // Native Pi acceptance is not evidence that the custom entry is yet in the session.
          if (saved.status === 'queued') continue;
          if (saved.status !== 'sent') throw new Error('Report mail delivery uncertain');
          await markNoticeSent(notice, owner, saved.presentation === 'journal');
        } else {
          if (saved.status !== 'sent') throw new Error('Notice delivery uncertain');
          await markNoticeSent(notice, owner, true);
        }
      } catch (error) {
        if (error.code === 'OWNERSHIP_FENCE') {
          pauseWorker(state, notice.workerId);
          state.workers[notice.workerId].reason = 'Worker ownership unavailable';
          notice.status = 'pending'; // Definite pre-delivery rejection; no notice was accepted.
        } else {
          if (notice.recipient) pauseWorker(state, notice.workerId);
          else route.paused = true;
          notice.status = 'uncertain';
        }
        report('deliver notice', error, diagnosticContext);
        notice.failure = report.last;
      }
      await commit();
    }
    const token = state.ownerToken;
    const allowed = () => active() && subscriptionLive && !promptActive && state.ownerToken === token;
    for (const worker of Object.values(state.workers)) {
      if (!allowed() || worker.recipient?.role !== 'reader-inbox') continue;
      try {
        if (worker.readerAvailable?.ownerToken !== token &&
            await rememberReaderQueueCompletion(root, state, worker, lastSnapshot) && allowed()) {
          worker.readerAvailable = { ownerToken: token };
          await commit();
        }
        await refillReader(root, state, worker, lastSnapshot, allowed, sendWorkerAction);
      } catch (error) { report('advance reader queue', error, diagnosticContext); }
    }
  };
  const advanceQueuedAssignments = async ctx => {
    const token = state.ownerToken;
    const stillCurrent = () => active() && subscriptionLive && state.acceptStarts && !state.paused &&
      !promptActive && state.ownerToken === token;
    if (!stillCurrent()) return;
    for (const [grantId, outcome] of Object.entries(state.assignmentOutcomes)) {
      const pending = Object.values(state.retainedAssignments).find(transition =>
        transition.automatic && transition.oldClaim.grantId === grantId);
      const next = state.assignmentQueues[grantId]?.[0];
      if (pending?.blockedToken === token || (!pending && (!next || state.closedAssignments[grantId]))) continue;
      try {
        const id = pending?.grant.id ?? await startRetainedAssignment(root,
          { grantId, scope: next.scope, automatic: true }, state,
          pane => herdrRequest(socketPath, 'pane.get', { pane_id: pane }), () => snapshot(socketPath), stillCurrent, commit);
        await finishRetainedAssignment(root, state, id, stillCurrent, commit, retainedSend);
      } catch (error) {
        const message = error.message;
        if (stillCurrent() && (outcome.blocker !== message || pending?.blockedToken !== token)) {
          const transition = Object.values(state.retainedAssignments).find(item => item.oldClaim.grantId === grantId);
          if (transition) transition.blockedToken = token;
          if (!transition && outcome.blocker === message) continue;
          outcome.blocker = message;
          await commit();
          notify(ctx, `Queued assignment could not start: ${message}`, 'warning');
        }
      }
    }
  };
  const wake = async ctx => {
    if (!subscriptionLive) return;
    await isolateUnavailable();
    await parkTaskQuestions();
    await deliverQueuedDecisions(ctx);
    await flushNotices();
    await advanceQueuedAssignments(ctx);
    if (!active() || !allowExperimentalActivation || !subscriptionLive || promptActive || !ctx.isIdle() || wakePending) return;
    const version = inputVersion;
    const pending = await attention();
    if (!pending.length) return;
    for (const { id, stop } of pending) {
      if (state.repair[id]?.stop !== stop.stop) state.repair[id] = { stop: stop.stop, count: 0 };
    }
    await commit();
    const evidence = [];
    for (const { id, stop, readerUpdates: updates } of pending) {
      try {
        const path = await checkpointPath(id);
        const reportText = await readFile(path, 'utf8');
        evidence.push({ id, outcome: stop.outcome, stop: stop.stop, hold: stop.hold,
          holdReason: stop.holdReason, holdPrompt: stop.holdPrompt,
          coordinatorBound: !!recipientFor(state, id),
          checkpointPath: path, reportHash: checkpointHash(reportText),
          finalReply: stop.finalReply, statusEvidence: stop.statusEvidence, readerUpdates: updates,
          checkpoint: reportText.slice(0, 4096) });
      } catch (error) {
        if (!state.workers[id].paused) {
          pauseWorker(state, id);
          state.workers[id].reason = 'Worker checkpoint unavailable';
        }
        report('read attention checkpoint', error, ctx);
        state.workers[id].failure = report.last;
      }
    }
    await commit();
    if (!evidence.length || state.paused || !subscriptionLive || promptActive ||
        !ctx.isIdle() || inputVersion !== version) return;
    wakePending = true;
    queuedAttention = pending.map(({ id, stop }) => ({ id, stop: stop.stop }));
    pi.sendMessage({ customType: 'pi-continuation-attention', display: true,
      content: attentionContent(evidence) },
    { triggerTurn: true });
  };
  const observationLost = (ctx, error, phase) => {
    subscriptionLive = false;
    lastSnapshot = undefined;
    observationIssue = phase;
    report(observationOperations[phase], error, ctx);
    if (!state.paused) {
      state.paused = true;
      if (!state.reason && !state.failure) state.reason = observationPause;
    }
    if (!state.failure || state.failure === observationFailure)
      state.failure = observationFailure = report.last;
    void annotations?.refresh();
  };
  const subscribe = async (ctx, { verifyOwner, verifySnapshot } = {}) => {
    // Discovery filters stale pane IDs. Acknowledgement and a fresh snapshot
    // are both required before the new stream may schedule any work.
    const discovery = await snapshot(socketPath).catch(error => {
      throw Object.assign(error, { observationPhase: 'snapshot' });
    });
    const candidates = [...Object.values(state.workers).filter(w => !w.stopped).map(w => w.paneId),
      ...Object.values(state.routes).map(r => r.coordinator?.paneId).filter(Boolean),
      ...Object.values(state.workers).map(w => w.recipient?.paneId).filter(Boolean),
      ...Object.values(state.repair).flatMap(repair => repair.readers?.map(reader => reader.paneId) ?? [])];
    const paneIds = candidates.filter(id => discovery.agents.some(a => a.pane_id === id));
    const replacing = subscriptionLive;
    closeEvents?.();
    subscriptionLive = false;
    let failed, latest;
    const events = closeEvents = observe(socketPath, value => {
      if (closeEvents !== events) return;
      if (!subscriptionLive) { latest = value; return; }
      lastSnapshot = value;
      void queue(() => wake(ctx));
      void annotations?.refresh();
    }, (error, cause) => {
      if (closeEvents !== events) return;
      failed = Object.assign(error, { observationPhase: cause });
      if (!subscriptionLive) return;
      observationLost(ctx, error, cause);
      void queue(() => commit());
    }, paneIds);
    try {
      await events.ready;
      if (verifyOwner) await verifyOwner();
      // An event may invalidate the first snapshot during the ownership check.
      await events.settled();
      if (failed || closeEvents !== events) throw failed ?? new Error('Herdr observation changed');
      verifySnapshot?.(latest);
      lastSnapshot = latest;
      subscriptionLive = true;
    } catch (error) {
      events();
      if (closeEvents === events) closeEvents = undefined;
      const failure = failed ?? error;
      if (replacing && failure.observationPhase && active()) {
        observationLost(ctx, failure, failure.observationPhase);
        await commit();
        throw report.lastError;
      }
      throw failure;
    }
  };
  const reconnectObservation = async ctx => {
    if (recoveringObservation) return;
    recoveringObservation = true;
    const epoch = observationEpoch;
    try {
      if (!await ctx.ui.confirm('Reconnect supervisor to Herdr?',
        'Repair observation in this supervisor and resume only an automatic observation pause. Other pauses and unresolved deliveries stay in place.')) return;
      await queue(async () => {
        if (epoch !== observationEpoch || subscriptionLive || !observationIssue || !active() || persistenceFailed) return;
        const { ownerToken, supervisorSession } = state;
        const file = ctx.sessionManager.getSessionFile();
        const version = inputVersion;
        const verifyOwner = async () => {
          const lock = await readJson(supervisorLockPath(root));
          const saved = await readSupervisor(root);
          if (lock.token !== ownerToken || lock.pid !== process.pid || lock.sessionId !== supervisorSession ||
              saved.ownerToken !== ownerToken || saved.supervisorSession !== supervisorSession ||
              !await ownerAlive(root, ownerToken) || !active() || persistenceFailed || epoch !== observationEpoch ||
              ctx.sessionManager.getSessionId() !== supervisorSession || ctx.sessionManager.getSessionFile() !== file ||
              version !== inputVersion) throw new Error('Supervisor ownership or session changed');
        };
        const verifySnapshot = live => {
          const agent = live.agents.find(a => a.pane_id === paneId);
          if (!file || !sameOccupant(agent, { paneId, terminalId: agent?.terminal_id,
            workspaceId: agent?.workspace_id, tabId: agent?.tab_id, cwd: ctx.cwd,
            sessionKind: 'path', sessionValue: file })) throw new Error('Supervisor pane could not be verified');
        };
        try {
          await verifyOwner();
          await subscribe(ctx, { verifyOwner, verifySnapshot });
        } catch (error) {
          if (error.observationPhase) {
            observationLost(ctx, error, error.observationPhase);
            await commit();
            notify(ctx, `${observationCauses[observationIssue]}. Restore Herdr access, then use Start global supervision again.`, 'warning');
          } else {
            notify(ctx, 'Supervisor ownership or state could not be verified; inspect before restarting.', 'warning');
          }
          return;
        }
        if (!subscriptionLive) return;
        if (observationFailure && state.failure === observationFailure) {
          delete state.failure;
          if (state.reason === observationPause) {
            delete state.reason;
            state.paused = false;
          }
        }
        observationFailure = undefined;
        await commit();
        notify(ctx, state.paused ? 'Herdr observation restored; global pause preserved.' : 'Herdr observation restored.');
        await wake(ctx);
      });
    } finally { recoveringObservation = false; }
  };
  const reconcile = ctx => queue(async () => {
    if (!active() || !subscriptionLive) return;
    try { lastSnapshot = await snapshot(socketPath); await wake(ctx); }
    catch (error) {
      lastSnapshot = undefined;
      state.paused = true;
      if (error !== report.lastError) report('reconcile', error, ctx);
      state.failure = report.last;
      await commit();
    }
  });

  const startAnnotations = ctx => {
    const agent = lastSnapshot.agents.find(a => a.pane_id === paneId);
    const file = ctx.sessionManager.getSessionFile?.();
    const candidate = { paneId, sessionId: ctx.sessionManager.getSessionId(), sessionFile: file,
      cwd: ctx.cwd, terminalId: agent?.terminal_id, workspaceId: agent?.workspace_id,
      tabId: agent?.tab_id, sessionKind: 'path', sessionValue: file };
    annotations = createAnnotations({ root, socketPath, ownerToken: state.ownerToken,
      readSnapshot: async () => lastSnapshot,
      ownerBinding: file && sameOccupant(agent, candidate) ? candidate : undefined,
      readState: () => active() && subscriptionLive &&
        ctx.sessionManager.getSessionId() === displayState?.supervisorSession ? structuredClone(displayState) : undefined,
      onError: error => annotationReport('publish display', error, ctx) });
    void annotations.refresh();
  };

  const acceptCheckpointRecovery = (request, ctx) => queue(async () => {
    const binding = state.workers[request.workerId];
    if (!active() || !subscriptionLive || !binding || binding.stopped ||
        binding.sessionId !== request.sessionId || binding.sessionFile !== request.sessionFile ||
        !request.stop || state.inflight[request.workerId] ||
        Object.values(state.notices).some(notice => notice.workerId === request.workerId &&
          ['pending', 'sending', 'uncertain'].includes(notice.status)) ||
        ['pause', 'blocker', 'decision'].includes(state.dispositions[request.workerId]?.action))
      return { accepted: false };
    try {
      const live = await snapshot(socketPath);
      const agent = live.agents.find(candidate => candidate.pane_id === binding.paneId);
      if (!sameOccupant(agent, binding) || !isSettled(agent)) return { accepted: false };
      const observed = await readObservation(root, request.workerId);
      if (observed.hold || observed.outcome !== 'completed' || observed.stop !== request.stop ||
          observed.session.id !== binding.sessionId || observed.session.file !== binding.sessionFile ||
          checkpointHash(await readFile(await checkpointPath(request.workerId), 'utf8')) !== request.reportHash)
        return { accepted: false };
    } catch (error) {
      report('verify recovered checkpoint', error, ctx);
      return { accepted: false };
    }
    if (binding.paused) {
      if (binding.reason !== 'Worker checkpoint unavailable') return { accepted: false };
      // Only undo this exact automated failure pause; never clear an explicit
      // worker/route/global pause, disposition, receipt or delivery history.
      binding.paused = false;
      delete binding.reason;
      delete binding.failure;
      await commit();
    }
    await wake(ctx);
    return { accepted: true };
  });

  const acceptWorkerStart = (request, ctx) => queue(async () => {
    if (!active() || !subscriptionLive || !allowExperimentalActivation)
      return { accepted: false, message: 'Supervisor is not ready; inspect before starting this worker.' };
    try {
      const version = inputVersion;
      const live = await snapshot(socketPath);
      const { binding, route, repeated, replacement } = await workerStartCandidate(root, request, state, live, paneId);
      if (state.inflight[request.workerId] || Object.values(state.notices).some(notice =>
        notice.status === 'uncertain' && (notice.recipient ? notice.workerId === request.workerId : notice.route === route)))
        return { accepted: false, code: 'DELIVERY_PENDING', message: workerStartRefusal('DELIVERY_PENDING') };
      if (!repeated) {
        const join = () => withWorkerHandoff(root, request.workerId, binding, {}, async () => {
          // Both session mutexes remain held through the durable transition.
          // Confirmation is not a lease: re-read identity/opt-in after all waits.
          if (replacement) {
            const fresh = await snapshot(socketPath);
            const checked = await workerStartCandidate(root, request, state, fresh, paneId);
            requireReplaceableWorker(state, replacement, fresh);
            if (checked.replacement !== replacement || JSON.stringify(checked.binding) !== JSON.stringify(binding))
              throw Object.assign(new Error('Replacement changed'), { code: 'WORKER_CONFLICT' });
          }
          if (!active() || !subscriptionLive || promptActive || version !== inputVersion ||
              (binding.delegationId === request.nonce && (state.paused || state.routes[route]?.paused)) ||
              (state.workers[request.workerId] && state.workers[request.workerId] !== binding))
            throw new Error('Supervisor changed during worker start');
          if (replacement && !request.replaceWorkerId)
            return { accepted: false, replacementRequired: true, replaceWorkerId: replacement.workerId,
              workerId: request.workerId, nonce: request.nonce, ownerToken: state.ownerToken };
          // A confirmed worker opt-in enables only its newly created route. An
          // independently paused existing route/global scope is never lifted.
          if (replacement) {
            state.retiredWorkers[replacement.workerId] = { ...replacement, paused: true, retiredBy: request.workerId };
            delete state.workers[replacement.workerId];
          }
          state.routes[route] ??= { paused: false, coordinator: null };
          state.workers[request.workerId] ??= binding;
          if (binding.stopped) returnStoppedWorker(state, request.workerId);
          else setScopePaused(state, 'worker', request.workerId, false);
          binding.lastStartNonce = request.nonce;
          await commit();
        });
        let preview;
        if (replacement) {
          requireReplaceableWorker(state, replacement, live);
          preview = await withWorkerHandoff(root, replacement.workerId, replacement, {}, async () => {
            const old = await readWorkerRegistration(root, replacement.workerId);
            if (old.sessionId !== replacement.sessionId || old.sessionFile !== replacement.sessionFile ||
                old.paneId !== replacement.paneId || old.checkpoint !== replacement.checkpoint)
              throw Object.assign(new Error('Old registration changed'), { code: 'OWNERSHIP_FENCE' });
            return join();
          });
        } else await join();
        if (preview) return preview;
        await subscribe(ctx);
        await wake(ctx);
      }
      return { accepted: true, workerId: request.workerId, nonce: request.nonce,
        ownerToken: state.ownerToken, globalPaused: state.paused,
        routePaused: state.routes[route].paused, workerPaused: binding.paused };
    } catch (error) {
      report('join confirmed worker', error, ctx);
      return { accepted: false, code: error.code, message: workerStartRefusal(error.code) };
    }
  });

  async function deliveryRecord(kind, id) {
    if (!uuid(id)) return undefined;
    try { return await readJson(join(root, `${kind}-${id}.json`)); }
    catch { return undefined; } // Missing or unreadable evidence must not release a fence.
  }

  async function hasSentReceipt(id) {
    const receipt = await deliveryRecord('receipt', id);
    return receipt?.status === 'sent' && receipt.id === id;
  }

  async function deliverWorkerAction(action) {
    let response, transportError;
    try { response = await sendWorkerAction(root, action); }
    catch (error) { transportError = error; }
    // A receiver writes `sent` only after native injection. A lost response
    // does not make that exact durable result ambiguous or permit a resend.
    if (!await hasSentReceipt(action.id) ||
        (!transportError && (!response?.accepted || response.id !== action.id)))
      throw transportError ?? new Error('Receipt not confirmed');
  }

  function finishOwnerDecision(intent, fromChat) {
    const { sourceWorkerId, workerId, evidence } = intent;
    if (state.handled[sourceWorkerId] !== evidence.stop)
      recordDisposition(state, sourceWorkerId, evidence.stop, 'acknowledge');
    if (fromChat) state.ownerWaits[sourceWorkerId] = { kind: 'child', children: [workerId] };
    else delete state.ownerWaits[sourceWorkerId];
  }

  function questionEndpoints(owner, writer, live) {
    return active() && subscriptionLive && state.acceptStarts && !state.paused &&
      owner?.role === 'owner' && !owner.paused && !owner.stopped &&
      writer && !writer.paused && !writer.stopped &&
      !state.routes[owner.route]?.paused && !state.routes[writer.route]?.paused &&
      !state.inflight[writer.workerId] && writer.recipient?.id === owner.coordinatorId &&
      writer.recipient.sessionId === owner.sessionId && writer.recipient.sessionFile === owner.sessionFile &&
      sameOccupant(live.agents.find(agent => agent.pane_id === owner.paneId), owner) &&
      live.agents.some(agent => sameOccupant(agent, writer) && isSettled(agent));
  }

  async function parkTaskQuestions() {
    if (!active() || !subscriptionLive || state.paused || !lastSnapshot) return;
    let changed = false;
    for (const [ownerId, wait] of Object.entries(state.ownerWaits)) {
      const owner = state.workers[ownerId];
      const writerIds = wait.kind === 'child' ? wait.children :
        wait.taskQuestion && !wait.decisionId ? [wait.taskQuestion.writerId] : [];
      for (const id of writerIds) {
        const writer = state.workers[id];
        if (!questionEndpoints(owner, writer, lastSnapshot) || !writer.delegationId) continue;
        const observed = await deliveryRecord('observation', id);
        if (observed?.outcome !== 'completed' || observed.hold || observed.bootstrapPending || !uuid(observed.stop) ||
            observed.session?.id !== writer.sessionId || observed.session.file !== writer.sessionFile ||
            typeof observed.session.leaf !== 'string') continue;
        const children = wait.taskQuestion?.children ?? wait.children;
        if (wait.taskQuestion) {
          if (observed.stop === wait.taskQuestion.stop) continue;
          state.ownerWaits[ownerId] = { kind: 'child', children };
          changed = true;
        }
        if (!validTaskQuestion(observed.taskQuestion) || unresolvedDecisionAtStop(state.dispositions[id], observed.stop) ||
            await hasSentReceipt(observed.taskQuestion.id)) continue;
        const spawn = await deliveryRecord('spawn', writer.delegationId);
        if (spawn?.role !== 'writer' || spawn.status !== 'dispatched' || spawn.workerId !== id ||
            spawn.parentWorkerId !== ownerId || spawn.child?.sessionId !== writer.sessionId ||
            spawn.child.sessionFile !== writer.sessionFile) continue;
        const question = { ...observed.taskQuestion, writerId: id, stop: observed.stop, leaf: observed.session.leaf, children };
        state.ownerWaits[ownerId] = { kind: 'user', id: question.id, taskQuestion: question };
        changed = true;
        break;
      }
    }
    if (changed) await commit();
  }

  function finishTaskQuestion(ownerId, question) {
    state.ownerWaits[ownerId] = { kind: 'child', children: question.children };
  }

  async function submitTaskQuestion(owner, request) {
    const refused = { accepted: false, message: 'The exact task question is unavailable, changed, or paused. No answer sent.' };
    const wait = state.ownerWaits[owner.workerId];
    const question = wait?.taskQuestion;
    if (!question || wait.decisionId || !uuid(request.decision)) return refused;
    const capture = await deliveryRecord('question-input', request.decision);
    if (capture?.id !== request.decision || capture.waitId !== question.id || capture.workerId !== owner.workerId ||
        capture.ownerToken !== state.ownerToken || capture.session?.id !== owner.sessionId ||
        capture.session.file !== owner.sessionFile || !question.options.includes(capture.answer)) return refused;
    const writer = state.workers[question.writerId];
    const live = await snapshot(socketPath);
    if (promptActive || !questionEndpoints(owner, writer, live)) return refused;
    const observed = await readObservation(root, question.writerId);
    const observedOwner = await readObservation(root, owner.workerId);
    if (!matchesTaskQuestion(observed, writer, question) || observedOwner.hold ||
        observedOwner.session.id !== owner.sessionId || observedOwner.session.file !== owner.sessionFile ||
        observedOwner.session.leaf !== capture.session.leaf || observedOwner.version !== capture.version ||
        unresolvedDecisionAtStop(state.dispositions[writer.workerId], question.stop)) return refused;
    const intent = { id: wait.id, status: 'sending', type: 'task-question-answer', ownerToken: state.ownerToken,
      workerId: writer.workerId, stop: question.stop, sourceWorkerId: owner.workerId, answer: capture.answer,
      captureId: capture.id, ownerLeaf: capture.session.leaf, ownerVersion: capture.version };
    wait.decisionId = intent.id;
    question.sendOwnerToken = intent.ownerToken;
    await commit();
    try {
      await claim(join(root, `intent-${intent.id}.json`), intent);
      await deliverWorkerAction({ id: intent.id, workerId: intent.workerId,
        ownerToken: intent.ownerToken, stop: intent.stop });
    } catch { return { accepted: false, message: 'Answer delivery unconfirmed; the question is retained. Do not resend.' }; }
    finishTaskQuestion(owner.workerId, question);
    await commit();
    return { accepted: true };
  }

  async function recoverSentActions() {
    for (const [workerId, pending] of Object.entries(state.inflight)) {
      if (!state.workers[workerId] || !await hasSentReceipt(pending.id)) continue;
      const intent = await deliveryRecord('intent', pending.id);
      const budget = intent?.budget;
      if (intent?.id !== pending.id || intent?.workerId !== workerId || intent.stop !== pending.stop ||
          intent.status !== 'sending' || intent.type !== undefined || !uuid(intent.ownerToken) ||
          intent.ownerToken !== pending.ownerToken || ![1, 2].includes(budget?.count) ||
          typeof budget.checkpoint !== 'string' || checkpointHash(budget.checkpoint) !== budget.hash) continue;
      confirmResume(state, intent, budget);
    }
    for (const [sourceId, wait] of Object.entries(state.ownerWaits)) {
      if (wait.kind !== 'user' || !wait.id || wait.id !== wait.decisionId || !await hasSentReceipt(wait.id)) continue;
      const intent = await deliveryRecord('intent', wait.id);
      if (wait.taskQuestion) {
        const q = wait.taskQuestion;
        const owner = state.workers[sourceId], writer = state.workers[q.writerId];
        const capture = await deliveryRecord('question-input', intent?.captureId);
        if (owner?.role === 'owner' && writer?.recipient && intent?.id === wait.id &&
            intent.type === 'task-question-answer' && intent.status === 'sending' &&
            capture?.id === intent.captureId && capture.waitId === wait.id && capture.workerId === sourceId &&
            capture.ownerToken === intent.ownerToken && capture.answer === intent.answer && capture.version === intent.ownerVersion &&
            capture.session?.id === owner.sessionId && capture.session.file === owner.sessionFile &&
            capture.session.leaf === intent.ownerLeaf &&
            intent.sourceWorkerId === sourceId && intent.workerId === q.writerId && intent.stop === q.stop &&
            intent.ownerToken === q.sendOwnerToken && q.options.includes(intent.answer) && writer.recipient.id === owner.coordinatorId &&
            writer.recipient.sessionId === owner.sessionId && writer.recipient.sessionFile === owner.sessionFile)
          finishTaskQuestion(sourceId, q);
        continue;
      }
      if (intent?.id !== wait.id || intent.type !== 'owner-decision' || intent.status !== 'sending' ||
          intent.sourceWorkerId !== sourceId || !uuid(intent.stop) || !uuid(intent.evidence?.stop) ||
          !uuid(intent.ownerToken)) continue;
      const owner = state.workers[sourceId], writer = state.workers[intent.workerId];
      if (owner?.role !== 'owner' || !writer?.recipient || writer.recipient.id !== owner.coordinatorId ||
          writer.recipient.sessionId !== owner.sessionId) continue;
      const capture = await deliveryRecord('decision-input', intent.captureId);
      if (capture?.id !== intent.captureId || capture.workerId !== sourceId || capture.waitId !== wait.id ||
          capture.coordinatorId !== owner.coordinatorId || capture.sessionId !== owner.sessionId ||
          capture.sessionFile !== owner.sessionFile || capture.ownerToken !== (intent.captureOwnerToken ?? intent.ownerToken) ||
          typeof capture.answer !== 'string' || capture.answer !== intent.answer ||
          !isDeepStrictEqual(capture.evidence, intent.captureEvidence ?? intent.evidence)) continue;
      const fromChat = capture.chatReply !== undefined;
      if (fromChat && selectedReviewFinding(capture.chatReply, wait.findings) !== capture.answer) continue;
      finishOwnerDecision(intent, fromChat);
    }
  }

  async function deliverQueuedDecisions(ctx) {
    if (!active() || !subscriptionLive || state.paused || promptActive) return;
    for (const [id, wait] of Object.entries(state.ownerWaits)) {
      if (!wait.queuedDecision || !state.workers[id]) continue;
      try { await submitOwnerDecision(state.workers[id], wait.queuedDecision.captureId, wait.queuedDecision); }
      catch (error) { report('inspect queued owner decision', error, ctx); }
    }
  }

  async function submitOwnerDecision(owner, captureId, queued) {
    const refuse = message => ({ accepted: false, message });
    if (!uuid(captureId)) return refuse('No exact native decision capture');
    const decision = await readJson(join(root, `decision-input-${captureId}.json`));
    const wait = state.ownerWaits[owner.workerId];
    if (!uuid(wait?.id) || wait.kind !== 'user' || wait.taskQuestion || (queued ? queued !== wait.queuedDecision : !!wait.decisionId) ||
        decision.waitId !== wait.id ||
        decision.id !== captureId || decision.workerId !== owner.workerId || decision.coordinatorId !== owner.coordinatorId ||
        decision.sessionId !== owner.sessionId || decision.sessionFile !== owner.sessionFile ||
        decision.ownerToken !== (queued?.ownerToken ?? state.ownerToken) || typeof decision.answer !== 'string' ||
        !decision.answer.trim() || Buffer.byteLength(JSON.stringify(decision.answer)) > 4000)
      return refuse('Decision wait changed or already submitted; do not replay');
    const fromChat = decision.chatReply !== undefined;
    if (fromChat && selectedReviewFinding(decision.chatReply, wait.findings) !== decision.answer)
      return refuse('The chat reply does not select a finding from the exact pending question');
    const ownerObservation = await readObservation(root, owner.workerId);
    const evidence = ownerDecisionEvidence(ownerObservation, owner);
    const sameQuestionStop = evidence && evidence.stop === decision.evidence?.stop && evidence.leaf === decision.evidence?.leaf;
    if (!sameQuestionStop || (queued ? ownerObservation.hold : !isDeepStrictEqual(evidence, decision.evidence)))
      return refuse('Owner decision stop changed or is held');
    const writers = [];
    for (const candidate of Object.values(state.workers)) {
      if (candidate.recipient?.id !== owner.coordinatorId || candidate.recipient.sessionId !== owner.sessionId ||
          !candidate.delegationId) continue;
      const attempt = await readJson(spawnPath(root, candidate.delegationId));
      if (attempt.role === 'writer' && attempt.status === 'dispatched' && attempt.workerId === candidate.workerId &&
          attempt.parentWorkerId === owner.workerId && attempt.parent?.sessionId === owner.sessionId &&
          attempt.parent?.sessionFile === owner.sessionFile && attempt.child?.sessionId === candidate.sessionId &&
          attempt.child?.sessionFile === candidate.sessionFile) writers.push(candidate);
    }
    const [writer] = writers;
    const live = await snapshot(socketPath);
    const agent = live.agents.find(a => a.pane_id === writer?.paneId);
    const ownerAgent = live.agents.find(a => a.pane_id === owner.paneId);
    if (writers.length !== 1 || (queued && queued.writerId !== writer.workerId) ||
        !sameOccupant(ownerAgent, owner) || !sameOccupant(agent, writer) ||
        (queued && !isSettled(ownerAgent))) return refuse('One exact existing writer and owner are required');
    const observed = await readObservation(root, writer.workerId);
    if (!active() || !subscriptionLive || !state.acceptStarts || state.paused || (queued && promptActive) ||
        owner.paused || owner.stopped || writer.paused || writer.stopped ||
        state.routes[owner.route]?.paused || state.routes[writer.route]?.paused || state.inflight[writer.workerId] ||
        unresolvedDecisionAtStop(state.dispositions[writer.workerId], observed.stop) || observed.hold || observed.bootstrapPending ||
        observed.session.id !== writer.sessionId || observed.session.file !== writer.sessionFile)
      return refuse('Owner or writer is held, paused, or has unresolved work');
    if (fromChat && (agent.agent_status === 'working' || (isSettled(agent) && observed.outcome === 'working')) &&
        ['working', 'completed'].includes(observed.outcome)) {
      if (!queued) {
        // Fence both native decision inputs before recording that no send was attempted.
        wait.decisionId = wait.id;
        wait.queuedDecision = { captureId, writerId: writer.workerId, ownerToken: decision.ownerToken };
        await commit();
      }
      return { accepted: true, queued: true };
    }
    if (!isSettled(agent)) return refuse('One exact settled existing writer is required');
    if (observed.outcome !== 'completed' || !observed.stop)
      return refuse('Owner or writer is held, paused, or has unresolved work');
    const intent = { id: wait.id, status: 'sending', type: 'owner-decision', ownerToken: state.ownerToken,
      captureOwnerToken: decision.ownerToken, ...(queued && { captureEvidence: decision.evidence }),
      workerId: writer.workerId, stop: observed.stop, sourceWorkerId: owner.workerId, captureId, evidence, answer: decision.answer };
    // Commit the one-use fence before making any writer request. An uncertain
    // response keeps the exact wait fenced and is never retried or legacy-released.
    wait.decisionId = intent.id;
    delete wait.queuedDecision;
    await commit();
    try {
      await claim(join(root, `intent-${intent.id}.json`), intent);
      await deliverWorkerAction({ id: intent.id, workerId: intent.workerId,
        ownerToken: intent.ownerToken, stop: intent.stop });
    } catch {
      return refuse(`Decision delivery ${intent.id} is unconfirmed; wait retained. Inspect the receipt; do not resend.`);
    }
    finishOwnerDecision(intent, fromChat);
    await commit();
    return { accepted: true };
  }

  const acceptAssignmentOutcome = (request, ctx) => queue(async () => {
    if (!active() || !subscriptionLive || !state.acceptStarts || state.paused || promptActive)
      return { accepted: false };
    try { await recordAssignmentOutcome(root, state, request, await snapshot(socketPath)); }
    catch { return { accepted: false }; }
    await commit();
    void queue(() => wake(ctx));
    return { accepted: true };
  });

  const acceptRetainedStart = request => queue(async () => {
    const stillCurrent = () => active() && subscriptionLive && state.acceptStarts && !state.paused &&
      !promptActive && request.ownerToken === state.ownerToken;
    if (!stillCurrent()) return { accepted: false, message: 'Supervisor unavailable or paused' };
    try {
      const id = await startRetainedAssignment(root, request, state,
        pane => herdrRequest(socketPath, 'pane.get', { pane_id: pane }), () => snapshot(socketPath), stillCurrent, commit);
      if (!await finishRetainedAssignment(root, state, id, stillCurrent, commit, retainedSend))
        return { accepted: false, message: 'Retained start interrupted; inspect the exact queued assignment' };
      return { accepted: true, id };
    } catch (error) {
      return { accepted: false, message: error.message };
    }
  });

  const acceptAssignmentEnqueue = (request, ctx) => queue(async () => {
    if (!active() || !subscriptionLive || !state.acceptStarts)
      return { accepted: false, message: 'Supervisor unavailable; nothing was queued' };
    const live = await snapshot(socketPath);
    let entry;
    try { entry = await enqueueAssignment(root, state, request, live); }
    catch {
      return { accepted: false, message: 'Could not verify the planning assignment; nothing was queued' };
    }
    if (entry.accepted) {
      await commit();
      void queue(() => wake(ctx));
    }
    return entry;
  });

  const acceptOwnerWait = request => queue(async () => {
    if (!active() || !subscriptionLive || state.paused || !state.acceptStarts) return { accepted: false };
    const worker = state.workers[request.workerId];
    if (worker?.role !== 'owner' || worker.stopped || worker.paused ||
        worker.sessionId !== request.sessionId || worker.sessionFile !== request.sessionFile ||
        worker.coordinatorId !== request.coordinatorId || state.routes[worker.route]?.paused) return { accepted: false };
    const live = await snapshot(socketPath);
    if (!sameOccupant(live.agents.find(a => a.pane_id === worker.paneId), worker)) return { accepted: false };
    const recipient = await coordinatorCandidate(root, request.coordinatorId, state, live, paneId);
    if (recipient.role !== 'owner' || recipient.sessionId !== worker.sessionId) return { accepted: false };
    if (request.kind === 'report-ready') {
      lastSnapshot = live;
      await flushNotices(recipient.id);
      return { accepted: true };
    }
    if (request.kind === 'submit-decision') {
      try { return await submitOwnerDecision(worker, request.decision); }
      catch { return { accepted: false, message: 'Decision evidence unavailable or commit uncertain; inspect the exact wait before proceeding' }; }
    }
    if (request.kind === 'task-question-answer') return submitTaskQuestion(worker, request);
    if (request.kind === 'resume-user') {
      if (state.ownerWaits[request.workerId]?.kind !== 'user' || state.ownerWaits[request.workerId].decisionId ||
          state.ownerWaits[request.workerId].taskQuestion)
        return { accepted: false };
      await acknowledgeWaitingOwner(request.workerId);
      state.ownerWaits[request.workerId] = { kind: 'released',
        stop: (await readObservation(root, request.workerId)).stop };
    } else if (request.kind === 'settled-user') {
      const wait = state.ownerWaits[request.workerId];
      if (wait?.kind !== 'released') return { accepted: false };
      const observed = await readObservation(root, request.workerId);
      if (observed.session.id !== worker.sessionId || observed.session.file !== worker.sessionFile ||
          observed.outcome !== 'completed' || observed.hold || !observed.stop || observed.stop === wait.stop)
        return { accepted: false };
      delete state.ownerWaits[request.workerId];
    } else if (request.kind === 'user') {
      const pending = state.ownerWaits[request.workerId];
      if (request.findings !== undefined && !validReviewFindings(request.findings))
        return { accepted: false, message: 'Provide between one and ten bounded, nonempty findings' };
      if (pending?.kind === 'released') return { accepted: false };
      if (pending?.kind === 'user') return request.findings === undefined || isDeepStrictEqual(pending.findings, request.findings) ?
        { accepted: true } : { accepted: false, message: 'The original decision question is still pending' };
      state.ownerWaits[request.workerId] = { kind: 'user', id: randomUUID(),
        ...(request.findings && { findings: request.findings }) };
    } else if (request.kind === 'child' && Array.isArray(request.children) && request.children.length &&
        request.children.every(id => uuid(id) && state.workers[id]?.recipient?.id === recipient.id &&
          state.workers[id]?.recipient?.sessionId === recipient.sessionId)) {
      if (['user', 'released'].includes(state.ownerWaits[request.workerId]?.kind)) return { accepted: false };
      state.ownerWaits[request.workerId] = { kind: 'child', children: [...new Set(request.children)] };
    } else return { accepted: false };
    await commit();
    if (request.kind === 'child') await parkTaskQuestions();
    if (request.kind === 'child' || request.kind === 'settled-user') await flushNotices();
    return { accepted: true };
  });

  const acceptManagement = (request, ctx) => queue(async () => {
    if (!active() || !subscriptionLive) return { accepted: false, message: 'Supervisor unavailable' };
    try {
      return await applyManagementControl(root, request, state, () => snapshot(socketPath), commit);
    } catch (error) {
      report('manage worker', error, ctx);
      return { accepted: false, message: managementMessage(error) };
    }
  });

  const acceptReaderAssignment = (request, ctx) => queue(async () => {
    if (!active() || !subscriptionLive || state.paused || promptActive || request.ownerToken !== state.ownerToken ||
        !uuid(request.grantId) || !uuid(request.workerId)) return { accepted: false };
    const grant = await readJson(join(root, `delegation-${request.grantId}.json`));
    const binding = state.workers[request.workerId];
    const expected = grant.readerReuse?.find(reader => reader.workerId === request.workerId);
    if (!binding || !expected || grant.id !== request.grantId || grant.revoked || grant.role !== 'read-only' ||
        grant.ownerToken !== state.ownerToken || !grant.readerQueue?.initial?.[binding.workerId] ||
        !uuid(grant.readerInboxId)) return { accepted: false };
    const live = await snapshot(socketPath);
    const recipient = await coordinatorCandidate(root, grant.readerInboxId, state, live, paneId);
    if (recipient.role !== 'reader-inbox' || !sameOccupant(live.agents.find(agent => agent.pane_id === recipient.paneId), grant.parent) ||
        recipient.sessionId !== grant.parent.sessionId || recipient.sessionFile !== grant.parent.sessionFile ||
        state.routes[recipient.workspaceId]?.paused || !await readerRequesterEligible(root, state, grant))
      return { accepted: false };
    const excluded = Object.keys(state.workers).filter(id => id !== binding.workerId);
    const candidate = await findReusableReader(root, state, live, grant.parent, grant.readerQueue.model, excluded, true);
    if (!isDeepStrictEqual(candidate, expected)) return { accepted: false };
    const check = await sendWorkerAction(root, { type: 'reader-check', id: grant.id, workerId: binding.workerId,
      ownerToken: state.ownerToken, stop: expected.stop, model: grant.readerQueue.model }, binding.workerId);
    if (!check.accepted || !await rememberReaderQueueCompletion(root, state, binding, live) ||
        !active() || !subscriptionLive || promptActive) return { accepted: false };
    binding.readerAssignment = { grantId: grant.id, stop: expected.stop, previousRecipientId: binding.recipient.id };
    binding.recipient = recipient;
    delete binding.readerAvailable;
    await commit();
    await subscribe(ctx);
    return { accepted: true };
  });

  const acceptLaunchActivate = (request, ctx) => queue(async () => {
    if (!active() || !subscriptionLive || request.ownerToken !== state.ownerToken)
      return { accepted: false, message: 'Supervisor ownership unavailable' };
    if (state.paused && (state.failure || persistenceFailed ||
        (state.acceptStarts && state.reason !== 'Explicit global pause') ||
        (!state.acceptStarts && state.reason && state.reason !== 'Explicit global pause')))
      return { accepted: false, message: 'Supervisor fault or unknown pause requires inspection before activation' };
    if (!state.acceptStarts || state.paused) {
      state.acceptStarts = true;
      setScopePaused(state, 'global', undefined, false);
      await commit();
      lastSnapshot = await snapshot(socketPath);
      await wake(ctx);
    }
    return { accepted: true, ownerToken: state.ownerToken };
  });

  const acceptOwnerResume = request => queue(async () => {
    const version = inputVersion;
    const stillCurrent = () => active() && subscriptionLive && !state.paused && !promptActive && state.acceptStarts &&
      version === inputVersion && request.ownerToken === state.ownerToken;
    if (!uuid(request.grantId) || !stillCurrent()) return { accepted: false, message: 'Original supervisor is not available' };
    const readLive = () => snapshot(socketPath);
    const readPane = id => herdrRequest(socketPath, 'pane.get', { pane_id: id });
    try {
      if (request.type === 'prepare-owner-resume') {
        const grant = await readJson(join(root, `delegation-${request.grantId}.json`));
        const revalidate = async () => {
          const candidate = await retainedAbsentOwnerCandidate(root, request.requester, request.ownerId, state,
            await readLive(), readPane, readLive);
          if (!stillCurrent()) throw new Error('Supervisor changed before restoring the owner');
          return candidate;
        };
        const ticket = await prepareRetainedOwnerResume(root, { checkout: grant.checkout, grantId: grant.id, revalidate });
        return { accepted: true, id: ticket.id };
      }
      const intent = await readJson(join(root, `owner-resume-${request.grantId}.json`));
      if (request.id !== intent.id || !isDeepStrictEqual(request.requester, intent.requester))
        return { accepted: false, message: 'The exact original recovery requester changed' };
      const live = await readLive();
      if (!sameOccupant(live.agents.find(agent => agent.pane_id === intent.requester.paneId), intent.requester))
        return { accepted: false, message: 'The original recovery requester is unavailable' };
      const binding = request.type === 'bind-owner-resume' ?
        await bindRetainedOwnerResume(root, request.grantId, state, readPane, readLive, stillCurrent, commit) :
        await activateRetainedOwnerResume(root, request.grantId, state, live, stillCurrent, commit);
      return { accepted: true, id: intent.id, workerId: binding.workerId };
    } catch (error) {
      return { accepted: false, message: error.code ? 'Original owner recovery evidence is unavailable' : error.message };
    }
  });

  const acceptWriterReplacement = request => queue(async () => {
    const version = inputVersion;
    const stillCurrent = () => active() && subscriptionLive && !state.paused && !promptActive && state.acceptStarts &&
      version === inputVersion && request.ownerToken === state.ownerToken;
    const owner = state.workers[request.ownerId];
    if (!uuid(request.ownerId) || !owner || owner.role !== 'owner' || request.sessionId !== owner.sessionId ||
        request.sessionFile !== owner.sessionFile || request.paneId !== owner.paneId || !stillCurrent())
      return { accepted: false, message: 'Original owner or supervisor is not available for replacement' };
    const readLive = () => snapshot(socketPath);
    try {
      if (request.type === 'activate-replacement-enrollment') {
        if (!uuid(request.id)) return { accepted: false };
        const ticket = await readJson(spawnPath(root, request.id));
        if (ticket.id !== request.id || ticket.parentWorkerId !== owner.workerId) return { accepted: false };
        await activateReplacementEnrollment(root, ticket, state, await readLive(), stillCurrent, commit);
        return { accepted: true };
      }
      if (request.type === 'finish-writer-replacement') {
        if (!uuid(request.id)) return { accepted: false };
        return { accepted: true, workerId: await finishRetainedWriterReplacement(root, owner.workerId,
          request.id, state, await readLive(), commit) };
      }
      if (!uuid(request.waitId) || state.ownerWaits[owner.workerId]?.id !== request.waitId)
        return { accepted: false, message: 'The original saved review selection changed' };
      let candidate;
      const revalidate = async transfer => {
        let prepared;
        if (uuid(transfer?.to)) {
          try { prepared = await readJson(spawnPath(root, transfer.to)); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          if (prepared && (prepared.status !== 'prepared' || prepared.paneRequested ||
              prepared.paneId || prepared.child || prepared.replacementWaitId !== request.waitId))
            throw new Error('Replacement already has a possible pane or task effect');
        }
        candidate = await retainedWriterCandidate(root, owner.workerId, state, await readLive(),
          id => herdrRequest(socketPath, 'pane.get', { pane_id: id }), readLive, transfer, prepared);
        if (!stillCurrent()) throw new Error('Supervisor changed before writer replacement');
        return candidate;
      };
      const grant = await readJson(join(root, `delegation-${owner.coordinatorId}.json`));
      const intent = await transferRetainedWriterClaim(root, { ownerId: owner.workerId, waitId: request.waitId,
        checkout: grant.checkout, revalidate });
      const ticket = await prepareRetainedWriterTicket(root, candidate, intent);
      return { accepted: true, id: ticket.id };
    } catch (error) {
      return { accepted: false, message: error.code ? 'Original writer replacement evidence is unavailable' : error.message };
    }
  });

  const acceptLaunchClose = request => queue(async () => {
    const version = inputVersion;
    const stillCurrent = () => active() && subscriptionLive && !state.paused && !promptActive &&
      version === inputVersion && state.acceptStarts && request.ownerToken === state.ownerToken;
    if (!uuid(request.id) || !uuid(request.grantId) || !stillCurrent())
      return { accepted: false, message: 'Supervisor unavailable for assignment closeout' };
    try {
      const grantId = await closeLaunchAssignment(root, request, state,
        id => herdrRequest(socketPath, 'pane.get', { pane_id: id }), () => snapshot(socketPath), stillCurrent, commit);
      return { accepted: true, id: request.id, grantId };
    } catch (error) {
      return { accepted: false, message: error.code ? 'Closeout evidence unavailable; inspect supervisor status' : error.message };
    }
  });

  const acceptLaunchAbandonAssignment = request => queue(async () => {
    const version = inputVersion;
    const stillCurrent = () => active() && subscriptionLive && !state.paused && !promptActive &&
      version === inputVersion && state.acceptStarts && request.ownerToken === state.ownerToken;
    if (!uuid(request.id) || !uuid(request.grantId) || !stillCurrent())
      return { accepted: false, message: 'Supervisor unavailable for assignment abandonment' };
    try {
      const grantId = await abandonLaunchAssignment(root, request, state,
        id => herdrRequest(socketPath, 'pane.get', { pane_id: id }), () => snapshot(socketPath), stillCurrent, commit);
      return { accepted: true, id: request.id, grantId };
    } catch (error) {
      return { accepted: false, message: error.code ? 'Abandonment evidence unavailable; inspect supervisor status' : error.message };
    }
  });

  const acceptLaunchAbandon = request => queue(async () => {
    const version = inputVersion;
    const stillCurrent = () => active() && subscriptionLive && !state.paused && !promptActive &&
      version === inputVersion && state.acceptStarts && request.ownerToken === state.ownerToken;
    if (!uuid(request.id) || !uuid(request.workerId) || !stillCurrent())
      return { accepted: false, message: 'Supervisor unavailable for assignment abandonment' };
    try {
      const workerId = await abandonLaunchApproval(root, request, state,
        id => herdrRequest(socketPath, 'pane.get', { pane_id: id }), () => snapshot(socketPath), stillCurrent, commit);
      return { accepted: true, id: request.id, workerId };
    } catch (error) {
      return { accepted: false, message: error.code ? 'Historical approval evidence unavailable; inspect supervisor status' : error.message };
    }
  });

  const acceptLaunchArchive = request => queue(async () => {
    const version = inputVersion;
    const stillCurrent = () => active() && subscriptionLive && !state.paused && !promptActive &&
      version === inputVersion && state.acceptStarts && request.ownerToken === state.ownerToken;
    if (!uuid(request.id) || !stillCurrent()) return { accepted: false, message: 'Supervisor unavailable for notice disposition' };
    try {
      const archived = await archiveLaunchNotices(root, request, state,
        id => herdrRequest(socketPath, 'pane.get', { pane_id: id }), () => snapshot(socketPath), stillCurrent, commit);
      return { accepted: true, id: request.id, archived };
    } catch (error) {
      // Expected/refused archival is not a global continuation failure.
      return { accepted: false, message: error.code ? 'Historical notice evidence unavailable; inspect supervisor status' : error.message };
    }
  });

  const command = async (args, ctx, { bootstrap = false } = {}) => {
      diagnosticContext = ctx;
      if (ctx.mode !== 'tui' || !socketPath || process.env.HERDR_ENV !== '1') {
        notify(ctx, 'Herdr-managed Pi TUI required', 'error'); return;
      }
      const [verb, kind, id] = args.trim().split(/\s+/);
      if (verb === 'init' || verb === 'start') {
        if (active()) {
          if (verb === 'start' && !subscriptionLive && observationIssue && allowExperimentalActivation)
            return reconnectObservation(ctx);
          if (verb === 'init' || (state.acceptStarts && !state.paused)) {
            notify(ctx, 'Supervisor already running; existing scope pauses preserved'); return;
          }
          if (!allowExperimentalActivation || !subscriptionLive)
            throw new Error('Supervisor unavailable; inspect before starting');
          if (!bootstrap && !await ctx.ui.confirm('Start continuation supervisor?',
            'Enable this supervisor and accept explicitly opted-in workers. Existing worker and route pauses remain unchanged.')) return;
          state.acceptStarts = true;
          setScopePaused(state, 'global', undefined, false);
          await commit();
          await reconcile(ctx);
          notify(ctx, 'Supervisor started; use Join this session to supervision in /continuation in each selected worker'); return;
        }
        const localRoles = ctx.sessionManager.getBranch?.() ?? [];
        if (localRoles.some(e => e.type === 'custom' &&
            ['pi-continuation-worker', 'pi-continuation-coordinator'].includes(e.customType) &&
            e.data?.sessionId === ctx.sessionManager.getSessionId()))
          throw new Error('A worker or coordinator cannot become the supervisor');
        if (verb === 'start' && !allowExperimentalActivation)
          throw new Error('Start requires the ordinary extension profile');
        if (!bootstrap && !await ctx.ui.confirm('Start continuation supervisor?', verb === 'start' ?
          'Enable this supervisor and accept only workers explicitly joining supervision. Existing worker and route pauses remain unchanged.' :
          'Claim one supervisor owner; all new scopes remain paused.')) return;
        await ensureRoot(root);
        const token = randomUUID();
        await claimSupervisor(root, { token, pid: process.pid, sessionId: ctx.sessionManager.getSessionId() },
          { recover: !bootstrap });
        try {
          closeOwner = await startOwnerServer(root, token, request => request?.type === 'management-control' ?
            acceptManagement(request, ctx) : request?.type === 'reader-assign' ?
              acceptReaderAssignment(request, ctx) : request?.type === 'launch-activate' ?
              acceptLaunchActivate(request, ctx) : request?.type === 'owner-wait' ?
              acceptOwnerWait(request) : request?.type === 'assignment-enqueue' ? acceptAssignmentEnqueue(request, ctx) :
              request?.type === 'assignment-outcome' ? acceptAssignmentOutcome(request, ctx) :
              request?.type === 'assignment-retained-start' ? acceptRetainedStart(request) :
              request?.type === 'launch-archive' ? acceptLaunchArchive(request) :
              request?.type === 'launch-abandon-assignment' ? acceptLaunchAbandonAssignment(request) :
              request?.type === 'launch-abandon' ? acceptLaunchAbandon(request) :
              ['prepare-owner-resume', 'bind-owner-resume', 'activate-owner-resume'].includes(request?.type) ? acceptOwnerResume(request) :
              ['prepare-writer-replacement', 'activate-replacement-enrollment', 'finish-writer-replacement'].includes(request?.type) ? acceptWriterReplacement(request) :
              request?.type === 'launch-close' ? acceptLaunchClose(request) :
              request?.type === 'reviewer-recovery-health' ? { healthy: active() && subscriptionLive &&
                !promptActive && !persistenceFailed && state.acceptStarts && !state.paused &&
                request.ownerToken === state.ownerToken && request.sessionId === state.supervisorSession } :
              request?.type === 'checkpoint-recovered' ? acceptCheckpointRecovery(request, ctx) : acceptWorkerStart(request, ctx));
          try { state = await readSupervisor(root); }
          catch (error) {
            if (error.code !== 'ENOENT') throw report('restore state', error);
            state = newSupervisor();
          }
          const supervisorSession = ctx.sessionManager.getSessionId();
          if (Object.values(state.workers).some(w => w.sessionId === supervisorSession) ||
              Object.values(state.routes).some(r => r.coordinator?.sessionId === supervisorSession))
            throw new Error('A worker or coordinator cannot become the supervisor');
          // Record the actual predecessor before replacing the durable owner tuple.
          state.predecessorSupervisor = state.ownerToken ?
            { token: state.ownerToken, sessionId: state.supervisorSession } : undefined;
          state.supervisorSession = supervisorSession;
          state.acceptStarts = verb === 'start';
          if (verb === 'start') setScopePaused(state, 'global', undefined, false);
          for (const [workerId, binding] of Object.entries(state.workers)) {
            if (binding.checkpoint) continue;
            // Older bindings did not pin checkpoint identity; observation is safe,
            // but continuing from a newly pinned path needs explicit activation.
            pauseWorker(state, workerId);
            binding.reason = 'Checkpoint binding requires inspection and activation';
            try {
              binding.checkpoint = (await readWorkerRegistration(root, workerId)).checkpoint;
            } catch (error) {
              report('restore checkpoint binding', error, ctx);
              binding.failure = report.last;
            }
          }
          await recoverSentActions();
          await settleReportMail();
          recoverUncertain(state);
          if (!allowExperimentalActivation) state.paused = true;
          state.ownerToken = token;
          state.ownerPid = process.pid;
          await commit();
          await subscribe(ctx);
          startAnnotations(ctx);
          watcher = watch(root, (_event, filename) => {
            // Own state/receipt writes must not retry a deferred notice in a hot loop.
            if (!filename) return;
            const name = filename.toString();
            const receipt = /^receipt-([a-f0-9-]{36})\.json$/.exec(name);
            if (/^(observation|spawn)-[a-f0-9-]{36}\.json$/.test(name) ||
                (receipt && state.notices[receipt[1]]?.status === 'sending'))
              void queue(() => wake(ctx));
          });
          void queue(() => wake(ctx));
          notify(ctx, verb === 'start' ?
            'Supervisor started; use Join this session to supervision in /continuation in each selected worker' :
            'Supervisor claimed; global pause remains ' + state.paused);
        } catch (error) {
          const closingAnnotations = annotations?.close(); annotations = undefined;
          closeEvents?.(); closeEvents = undefined;
          await closeOwner?.(); closeOwner = undefined;
          await release(supervisorLockPath(root), token);
          await closingAnnotations;
          throw error;
        }
        return;
      }
      if (!active()) { notify(ctx, 'Claim or start the supervisor before managing its scopes', 'warning'); return; }
      if (verb === 'status') {
        const workers = {};
        for (const [workerId, binding] of Object.entries(state.workers)) {
          let observed;
          try { observed = await readObservation(root, workerId); }
          catch { observed = { outcome: 'unknown' }; }
          workers[workerId] = { route: binding.route, paneId: binding.paneId,
            paused: binding.paused, reason: binding.reason, failure: binding.failure,
            outcome: observed.outcome, stop: observed.stop, holdPrompt: observed.holdPrompt, ownerWait: state.ownerWaits[workerId],
            handled: state.handled[workerId], nudges: state.budgets[workerId]?.count ?? 0,
            repair: state.repair[workerId], inflight: state.inflight[workerId],
            next: binding.paused ? 'inspect and explicitly activate' :
              observed.stop && observed.stop !== state.handled[workerId] ?
                'disposition pending' : 'await new work' };
        }
        const retiredWorkers = Object.fromEntries(Object.entries(state.retiredWorkers).map(([id, old]) =>
          [id, { paneId: old.paneId, sessionId: old.sessionId, retiredBy: old.retiredBy }]));
        notify(ctx, JSON.stringify({ globalPaused: state.paused, globalReason: state.reason,
          failure: state.failure, subscriptionLive, queuedAssignmentBlocker: ownerRolloverBlocker(state),
          routes: state.routes, workers, notices: state.notices, retiredWorkers }).slice(0, 6000)); return;
      }
      if (verb === 'coordinator') {
        if (!state.routes[kind] || !uuid(id)) throw new Error('Usage: coordinator <route> <coordinator-id>');
        const live = await snapshot(socketPath);
        const binding = await coordinatorCandidate(root, id, state, live, paneId);
        if (binding.role === 'owner') throw new Error('An assignment owner cannot be a workspace-wide coordinator');
        const existing = state.routes[kind].coordinator;
        if (existing) {
          if (existing.id === id) { notify(ctx, 'Coordinator already bound; pauses preserved'); return; }
          throw new Error('Coordinator already bound; replacement requires explicit recovery');
        }
        if (!await ctx.ui.confirm('Bind exact coordinator?', `Route ${kind}, session ${binding.sessionId}. No approval authority is delegated.`)) return;
        state.routes[kind].coordinator = binding;
        await commit();
        await subscribe(ctx);
        return;
      }
      if (verb === 'add') {
        if (!uuid(kind) || !id) throw new Error('Usage: add <worker-id> <route>');
        if (state.workers[kind]) { notify(ctx, 'Already registered; existing pause preserved'); return; }
        const live = await snapshot(socketPath);
        const binding = await workerCandidate(root, kind, id, state, live, paneId);
        if (!await ctx.ui.confirm('Register exact worker?',
          `Route ${id}, pane ${binding.paneId}, session ${binding.sessionId}. Confirm old continuation owner is stopped before activation.`)) return;
        state.routes[id] ??= { paused: true, coordinator: null };
        state.workers[kind] = binding;
        await commit();
        await subscribe(ctx);
        notify(ctx, 'Registered paused; activate scopes explicitly'); return;
      }
      if (verb === 'handoff') {
        const reference = JSON.parse(args.trim().slice(verb.length).trim());
        const workerId = reference.target?.workerId;
        const binding = state.workers[workerId];
        if (!binding?.paused || binding.handoff || state.handled[workerId] || state.inflight[workerId] ||
            state.budgets[workerId] || Object.values(state.notices).some(n => n.workerId === workerId))
          throw new Error('Handoff requires a newly bound paused worker without prior dispositions');
        if (!await ctx.ui.confirm('Attach selected ownership handoff?',
          'Confirm the old adapter enforces this witness and you inspected its retained pauses, spent budget, pending notices and history. The current stop will not be replayed; the new budget starts exhausted until evidenced progress. No scope is activated.')) return;
        const candidate = { ...binding, handoff: reference };
        await withWorkerHandoff(root, workerId, candidate, {}, async () => {
          const observation = await readObservation(root, workerId);
          if (!observation.stop || observation.bootstrapPending || observation.outcome === 'working' ||
              observation.session.id !== binding.sessionId || observation.session.file !== binding.sessionFile)
            throw new Error('Handoff requires an observed exact settled stop; no initial-run inference');
          const checkpoint = await readFile(await checkpointPath(workerId), 'utf8');
          binding.handoff = reference;
          state.handled[workerId] = observation.stop;
          state.resumed[workerId] = observation.stop; // Never replay a stop the old owner may have delivered.
          state.budgets[workerId] = { count: 2, hash: checkpointHash(checkpoint), checkpoint };
          await commit();
        });
        notify(ctx, 'Ownership attached paused; old history retained, current stop not replayed'); return;
      }
      if (verb === 'resolve-notice') {
        const notice = state.notices[kind];
        if (!uuid(kind) || notice?.status !== 'uncertain') throw new Error('Usage: resolve-notice <notice-id>');
        if (!await ctx.ui.confirm('Resolve uncertain notice?',
          `After inspecting coordinator state, mark notice ${kind} resolved without resending. Route remains paused.`)) return;
        notice.status = 'resolved';
        await commit(); return;
      }
      if (verb === 'resolve') {
        if (!uuid(kind) || !state.inflight[kind] || id !== state.inflight[kind].id)
          throw new Error('Usage: resolve <worker-id> <pending-action-id>');
        const intent = state.inflight[kind];
        if (!await ctx.ui.confirm('Resolve ambiguous action?',
          `After inspecting receipt and worker state, mark old stop ${intent.stop} handled without retry. Worker remains paused.`)) return;
        resolveResume(state, kind);
        await commit(); return;
      }
      if (verb === 'activate' || verb === 'pause') {
        const enabled = verb === 'activate';
        if (enabled && !allowExperimentalActivation)
          throw new Error('Activation disabled: Pi prompt-hold timing is not proven safe for real workers');
        if (enabled && !subscriptionLive) throw new Error('Herdr observation unavailable; use Start global supervision before activation');
        if (enabled && ((kind === 'worker' && state.inflight[id]) ||
            (kind === 'route' && Object.values(state.notices).some(n => n.route === id && n.status === 'uncertain'))))
          throw new Error('Uncertain delivery requires explicit inspection and resolution');
        const target = kind === 'global' ? state : kind === 'route' ? state.routes[id] :
          kind === 'worker' ? state.workers[id] : undefined;
        if (!target) throw new Error('Unknown scope or id');
        if (!await ctx.ui.confirm(`${verb} ${kind}?`,
          `Set only ${kind} ${id ?? ''} to ${enabled ? 'active' : 'paused'}? Other pauses remain unchanged.`)) return;
        const updateScope = async () => {
          if (enabled && kind === 'worker') {
            const live = await snapshot(socketPath);
            const agent = live.agents.find(a => a.pane_id === target.paneId);
            if (!sameOccupant(agent, target))
              throw new Error('Worker identity unavailable; inspect before activation');
          }
          if (!enabled && kind === 'global' && state.reason === observationPause)
            state.reason = 'Explicit global pause';
          setScopePaused(state, kind, id, !enabled);
          await commit();
        };
        if (enabled && kind === 'worker')
          await withWorkerHandoff(root, id, target, {}, updateScope);
        else await updateScope();
        if (enabled) await reconcile(ctx);
        return;
      }
      notify(ctx, 'Unknown continuation-supervisor action', 'warning');
  };
  if (legacySupervisorCommand) pi.registerCommand('continuation-supervisor', {
    description: 'Start automatic enrollment: start | explicit setup/status/control: init | status | add <worker-id> <route> | handoff <JSON reference> | coordinator <route> <id> | activate/pause <global|route|worker> [id] | resolve <worker-id> <action-id>',
    handler: command,
  });

  pi.registerTool({
    name: 'continuation_disposition', label: 'Continuation disposition',
    description: 'Disposition an exact stop. Use wait-for-readers when the coordinator has no useful work until its existing Herdr Pi readers settle; supply those reader pane IDs and cite the pinned checkpoint. This is not a pause or a completion. Resume, completion and handoff cite pinned checkpoint evidence. Completion and handoff require reportHash. Use completion only for the whole backlog; use handoff for a settled, unheld result awaiting owner review or coordination, without pausing the worker. Use blocker only when the worker cannot proceed, not for a separate rollout caveat. Blocker, decision or pause may cite final reply or labeled Herdr blocked status evidence. Never grants approval or lifts pauses.',
    parameters: Type.Object({ workerId: Type.String(), stop: Type.String(),
      action: Type.Union([Type.Literal('resume'), Type.Literal('acknowledge'), Type.Literal('pause'), Type.Literal('notify'),
        Type.Literal('wait-for-readers')]),
      readers: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 32, description: 'Existing reader pane IDs in this coordinator workspace; only for wait-for-readers.' })),
      kind: Type.Optional(Type.Union([Type.Literal('completion'), Type.Literal('handoff'), Type.Literal('blocker'), Type.Literal('decision')])),
      evidence: Type.String(), reportHash: Type.Optional(Type.String()) }),
    async execute(_toolCallId, args, _signal, _update, ctx) {
      diagnosticContext = ctx;
      const text = await queue(async () => {
        if (_signal?.aborted) return 'Cancelled';
        if (!active() || !uuid(args.workerId) || !uuid(args.stop) || !args.evidence.trim())
          return 'No active owner or missing evidence';
        if (!allowExperimentalActivation) return 'Activation disabled: prompt-hold boundary unverified';
        const binding = state.workers[args.workerId];
        if (!binding || binding.stopped || (args.action !== 'acknowledge' &&
            (state.paused || binding.paused || state.routes[binding.route]?.paused))) return 'Paused';
        const decisionWait = () => ['user', 'released'].includes(state.ownerWaits[args.workerId]?.kind);
        if (args.action === 'resume' && decisionWait())
          return 'Owner is waiting for a user decision; no continuation through this gate';
        lastSnapshot = await snapshot(socketPath);
        const reviewedAgent = lastSnapshot.agents.find(a => a.pane_id === binding.paneId);
        const reviewedInput = inputVersion;
        await isolateUnavailable();
        if (args.action !== 'acknowledge' &&
            (binding.paused || state.routes[binding.route]?.paused)) return 'Paused';
        let observation;
        try {
          if (args.action === 'notify' || args.action === 'pause') {
            const agent = lastSnapshot.agents.find(a => a.pane_id === binding.paneId);
            if (sameOccupant(agent, binding) && (isSettled(agent) || agent.agent_status === 'blocked')) {
              observation = blockedStop(args.workerId, agent);
              if (!observation) {
                observation = await readObservation(root, args.workerId);
                if (observation.session?.id !== binding.sessionId) observation = undefined;
                if (observation?.outcome === 'completed' && !observation.hold &&
                    (await readPrerequisite(root, binding))?.status === 'waiting')
                  return 'This worker is waiting for named task files, not a Return to supervision action.';
              }
            }
          } else {
            const currentReport = await current(args.workerId, args.stop);
            if (currentReport.refusal) return currentReport.refusal;
            observation = currentReport.observation;
          }
        } catch (error) {
          pauseWorker(state, args.workerId);
          report('read disposition observation', error, ctx);
          binding.failure = report.last;
          await commit();
          return 'Worker observation unreadable; only that worker paused';
        }
        if (!observation || observation.stop !== args.stop)
          return 'Stale report or stop ID; use current attention, not this old request. No action accepted.';
        if (args.action === 'notify' && isReportNotice(args.kind)) {
          if (observation.hold || observation.outcome === 'approval') return heldReport;
          if (observation.outcome !== 'completed')
            return 'Report is not a successfully completed eligible turn; report notice not accepted.';
        }
        if (args.action === 'resume' && state.resumed[args.workerId] === args.stop)
          return 'Continuation already delivered for this stop; do not resend it.';
        if (args.action !== 'notify' && state.handled[args.workerId] === args.stop)
          return 'Stop already handled; do not replay it. Only fresh attention can request a new assessment.';
        let checkpoint;
        try {
          checkpoint = await readFile(await checkpointPath(args.workerId), 'utf8');
        } catch (error) {
          pauseWorker(state, args.workerId);
          report('read disposition checkpoint', error, ctx);
          binding.failure = report.last;
          await commit();
          return 'Worker checkpoint unreadable; only that worker paused';
        }
        if (args.action === 'wait-for-readers') {
          if (state.ownerWaits[args.workerId] || unresolvedDecisionAtStop(state.dispositions[args.workerId], args.stop))
            return 'This worker already has a protected wait; reader wait not accepted.';
          if (!checkpoint.includes(args.evidence.trim()) || !args.readers?.length)
            return 'Reader wait requires pinned checkpoint evidence and the active reader pane IDs.';
          const readers = [...new Set(args.readers)].map(id =>
            busyReader(lastSnapshot.agents.find(agent => agent.pane_id === id)));
          if (readers.some(reader => !reader || reader.paneId === binding.paneId || reader.workspaceId !== binding.workspaceId))
            return 'A selected reader is no longer an exact working Pi session in this workspace. Check the current results or remaining readers before deciding.';
          state.repair[args.workerId] = { stop: args.stop, count: 0, readers };
          await commit();
          attentionTurn = attentionTurn.filter(item => item.id !== args.workerId || item.stop !== args.stop);
          await subscribe(ctx);
          return 'Waiting for the observed readers; the coordinator stays supervised and will be reassessed when one settles or becomes unavailable.';
        }
        if (args.action === 'resume' && pendingReaderUpdates(args.workerId, args.stop)?.length === 0)
          return 'The observed readers are still working. No continuation sent.';
        const plan = planDisposition(state, args, checkpoint,
          observation.finalReply ?? observation.statusEvidence ?? '');
        if (plan.kind === 'reject') return plan.message;
        const dispose = action => {
          if (state.blocked[args.workerId]?.stop === args.stop) {
            state.blocked[args.workerId].handled = true;
            pauseWorker(state, args.workerId);
          } else recordDisposition(state, args.workerId, args.stop, action);
        };
        if (plan.kind === 'notify') {
          const notice = addNotice(state, { id: randomUUID(), ...plan.notice });
          dispose(args.kind);
          await commit();
          await flushNotices();
          return `Material notice ${notice.status}${notice.status === 'pending' && notice.alerted ? ' (alert shown)' : ''}`;
        }
        if (plan.kind === 'pause' || plan.kind === 'acknowledge') {
          dispose(plan.kind);
          await commit();
          return plan.kind === 'pause' ? 'Worker paused' : 'Stop acknowledged; independent acceptance not implied';
        }
        if (plan.kind === 'budget-exhausted') {
          recordDisposition(state, args.workerId, args.stop, 'blocker');
          binding.reason = plan.reason;
          if (recipientFor(state, args.workerId)) {
            addNotice(state, { id: randomUUID(), workerId: args.workerId, stop: args.stop,
              kind: 'blocker', text: plan.reason + '; inspect before resuming', route: binding.route });
          }
          await commit();
          await flushNotices();
          return 'Two nudges without evidenced progress; worker paused';
        }
        if (_signal?.aborted || state.paused || binding.paused || state.routes[binding.route]?.paused ||
            decisionWait()) return 'Cancelled, paused or waiting for a user decision';
        const id = randomUUID();
        const intent = prepareResume(state, args.workerId, args.stop, id);
        state.inflight[args.workerId].ownerToken = intent.ownerToken;
        await commit();
        try {
          await atomicJson(join(root, `intent-${id}.json`), { ...intent, budget: plan.budget });
          if (_signal?.aborted) throw new Error('Cancelled before delivery');
          const delivery = await snapshot(socketPath);
          const agent = delivery.agents.find(a => a.pane_id === binding.paneId);
          if (_signal?.aborted || !subscriptionLive || promptActive || inputVersion !== reviewedInput ||
              state.paused || binding.paused || state.routes[binding.route]?.paused || decisionWait() ||
              !sameOccupant(agent, binding) || !isSettled(agent) ||
              !Number.isSafeInteger(reviewedAgent.state_change_seq) ||
              agent.state_change_seq !== reviewedAgent.state_change_seq ||
              agent.completion_seq !== reviewedAgent.completion_seq) {
            // Definite pre-delivery refusal, not an ambiguous accepted request.
            await atomicJson(join(root, `intent-${id}.json`), { ...intent, status: 'rejected' });
            delete state.inflight[args.workerId];
            recordDisposition(state, args.workerId, args.stop, 'pause');
            await commit();
            return 'Worker state changed; paused before delivery; no continuation sent';
          }
          await deliverWorkerAction(intent);
          confirmResume(state, intent, plan.budget);
          await commit();
          return 'Continuation delivered to exact native stop; not task acceptance';
        } catch (error) {
          pauseUncertainResume(state, args.workerId);
          if (error !== report.lastError) report('deliver continuation', error, ctx);
          binding.failure = report.last;
          await commit();
          return 'Ambiguous delivery: worker paused for inspection; no retry';
        }
      });
      return { content: [{ type: 'text', text }], details: {} };
    },
  });

  pi.on('input', async (event, ctx) => {
    if (event.source === 'interactive' || event.source === 'rpc') inputVersion++;
    if (!active() || event.source !== 'interactive' || event.streamingBehavior || event.images?.length) return;
    // Authorize one exact worker from native input, not a model's interpretation
    // of quoted text, previous chat, or a worker's report.
    const request = /^(?:please\s+)?unpause[ \t]+([^\r\n]+)$/i.exec(event.text.trim());
    if (!request) return;
    const name = request[1].replace(/[.!]$/, '').trim().toLowerCase();
    const version = inputVersion;
    const stillCurrent = () => active() && subscriptionLive && !promptActive && inputVersion === version;
    try {
      await queue(async () => {
        if (!allowExperimentalActivation || !stillCurrent()) {
          notify(ctx, 'Supervisor not ready; no worker unpaused', 'warning');
          return;
        }
        const live = await snapshot(socketPath);
        const matches = Object.values(state.workers).filter(binding => {
          const agent = live.agents.find(item => item.pane_id === binding.paneId);
          const pane = live.panes?.find(item => item.pane_id === binding.paneId);
          return sameOccupant(agent, binding) && (binding.workerId === name ||
            displayName(agent, '', pane?.label).toLowerCase() === name);
        });
        if (matches.length !== 1) {
          notify(ctx, 'No unique current worker matches; use the exact worker ID', 'warning');
          return;
        }
        const [binding] = matches;
        const id = binding.workerId;
        const disposition = state.dispositions[id];
        const decisionHeld = disposition?.action === 'decision' &&
          unresolvedDecisionAtStop(disposition, (await readObservation(root, id)).stop);
        if (binding.stopped || state.inflight[id] || binding.failure || state.ownerWaits[id] || decisionHeld ||
            Object.values(state.notices).some(n => n.workerId === id && n.status === 'uncertain')) {
          notify(ctx, 'Worker stopped or requires inspection; no pause changed', 'warning');
          return;
        }
        await withWorkerHandoff(root, id, binding, {}, async () => {
          const latest = await snapshot(socketPath);
          if (!stillCurrent() || !sameOccupant(latest.agents.find(a => a.pane_id === binding.paneId), binding)) {
            notify(ctx, 'Worker or supervisor changed; no pause changed', 'warning');
            return;
          }
          setScopePaused(state, 'worker', id, false);
          if (binding.reason === 'Explicit worker pause') delete binding.reason;
          await commit();
          notify(ctx, 'Worker unpaused. Separate holds and other scopes are unchanged.', 'info');
        });
      });
      await reconcile(ctx);
    } catch (error) {
      report('unpause worker', error, ctx);
      notify(ctx, 'Could not verify unpause; inspect supervision status', 'warning');
    }
    return { action: 'handled' };
  });
  pi.on('ui_prompt_start', () => { promptActive = true; inputVersion++; });
  pi.on('ui_prompt_end', () => { promptActive = false; });
  pi.on('session_start', async (event, ctx) => {
    if (active()) { void reconcile(ctx); return; }
    if (!bootstrapId || event.reason !== 'startup') return;
    if (!uuid(bootstrapId)) throw new Error('Invalid supervisor bootstrap ID');
    const path = supervisorStartPath(root, bootstrapId);
    let intent;
    try {
      intent = await withSupervisorStartupFence(root, bootstrapId, async () => {
        const starting = await readJson(path);
        const pending = await readJson(supervisorPendingPath(root));
        if (pending.token !== bootstrapId || starting.id !== bootstrapId ||
            starting.status !== 'start-requested' || starting.pane?.pane_id !== paneId ||
            starting.cwd !== ctx.cwd || !ctx.sessionManager.getSessionFile())
          throw new Error('Supervisor bootstrap identity or intent changed');
        const activating = { ...starting, status: 'activating',
          sessionId: ctx.sessionManager.getSessionId(), sessionFile: ctx.sessionManager.getSessionFile() };
        await atomicJson(path, activating);
        return activating;
      });
      await command('start', ctx, { bootstrap: true });
      if (!active() || state.supervisorSession !== ctx.sessionManager.getSessionId() ||
          state.paused || !state.acceptStarts)
        throw new Error('Supervisor bootstrap was not established');
      await atomicJson(path, { ...intent, status: 'ready', sessionId: state.supervisorSession });
    } catch (error) {
      if (intent?.status === 'activating') await atomicJson(path, { ...intent, status: 'held', failure: error.message });
      throw error;
    }
  });
  pi.on('before_agent_start', event => {
    if (event.messageType !== 'custom' || event.message?.customType !== 'pi-continuation-attention') return;
    attentionTurn = queuedAttention;
    queuedAttention = [];
    wakePending = false;
  });
  pi.on('agent_settled', (event, ctx) => {
    if (!active()) return;
    if (event.aborted) {
      state.paused = true;
      state.reason = 'Supervisor turn aborted; inspect before activation';
      attentionTurn = [];
      return queue(() => commit());
    }
    const attempted = attentionTurn;
    attentionTurn = [];
    if (!attempted.length) {
      if (!wakePending) void queue(() => wake(ctx));
      return;
    }
    return queue(async () => {
      for (const { id, stop } of await attention()) {
        if (!attempted.some(item => item.id === id && item.stop === stop.stop)) continue;
        recordUnresolvedAttention(state, id, stop.stop, randomUUID());
      }
      await commit();
      await wake(ctx);
    });
  });
  pi.on('session_shutdown', async () => {
    const closingAnnotations = annotations?.close(); annotations = undefined;
    observationEpoch++;
    watcher?.close(); closeEvents?.(); closeEvents = undefined; subscriptionLive = false;
    await serial; // Finish any queued receipt/notice before releasing the owner and state root.
    await writes; // Human command snapshots share this tail, not the model queue.
    if (closeOwner) {
      const token = state.ownerToken;
      await closeOwner(); closeOwner = undefined;
      try {
        await claim(endedSupervisorPath(root, token), { token, sessionId: state.supervisorSession });
      } catch (error) { report('record ended supervisor for reviewer recovery', error); }
      await release(supervisorLockPath(root), token);
    }
    // A failed-save handler cannot wait for its own drain. Shutdown can and must.
    await drainingOwner;
    await closingAnnotations;
  });
  return {
    get active() { return active(); },
    get observationStatus() {
      if (!observationIssue) return;
      const cause = observationCauses[observationIssue];
      return subscriptionLive ? `Herdr connected · last incident: ${cause}` :
        `${cause} · use Start global supervision to reconnect`;
    },
    get observationUnavailable() { return !!observationIssue && !subscriptionLive; },
    command,
  };
}
