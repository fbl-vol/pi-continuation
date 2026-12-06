import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readJson, atomicJson, claim } from './store.mjs';
import { currentSession } from './session.mjs';
import { listenJson, ownerAlive } from './ipc.mjs';
import { ownerDecisionEvidence, readSupervisor, readObservation, isId, matchesTaskQuestion } from './contracts.mjs';
import { diagnostics } from './diagnostics.mjs';
import { withWorkerHandoff } from './ownership.mjs';
import { spawnPath } from './delegation.mjs';
import { unresolvedDecisionAtStop } from './policy.mjs';
import { readPrerequisite } from './prerequisites.mjs';
import { readerGrantId, readerRequesterEligible, readerResultAddress } from './reader-queue.mjs';

// Never start this listener without an explicitly registered native worker session.
export function receive(root, worker, pi, context, stopVersion, isHeld, retain) {
  const report = diagnostics('worker');
  return listenJson(root, worker.workerId,
    action => action?.type === 'retained-assignment' && retain ? retain(action, context, worker) :
      accept(root, worker, action, context, pi, stopVersion, isHeld),
    error => report('accept continuation', error, context));
}

export async function accept(root, worker, action, ctx, pi, stopVersion = () => 0,
  isHeld = () => false) {
  if (!action || !isId(action.id)) return { accepted: false, reason: 'invalid action' };
  const initial = await readSupervisor(root);
  const binding = initial.workers?.[worker.workerId];
  if (action.type === 'reader-check') {
    const observation = await readObservation(root, worker.workerId);
    const session = currentSession(ctx);
    return { accepted: action.ownerToken === initial.ownerToken && action.workerId === worker.workerId &&
      binding?.recipient?.role === 'reader-inbox' && !initial.paused && !initial.routes[binding.route]?.paused &&
      !binding.paused && !binding.stopped && !observation.hold && !isHeld() && ctx.isIdle() &&
      observation.outcome === 'completed' && observation.stop === action.stop && observation.version === stopVersion() &&
      session.id === binding.sessionId && session.file === binding.sessionFile && session.leaf === observation.session.leaf &&
      !!ctx.model && `${ctx.model.provider}/${ctx.model.id}` === action.model };
  }
  try {
    // Conservatively spend rollback eligibility on any addressed delivery attempt,
    // even if later stop/approval checks reject it. Hold the fence through send.
    return await withWorkerHandoff(root, worker.workerId, binding, { effect: true }, () =>
      acceptOwned(root, worker, action, ctx, pi, stopVersion, isHeld, binding?.handoff));
  } catch (error) {
    if (error.code === 'OWNERSHIP_FENCE') return { accepted: false, reason: 'ownership unavailable' };
    throw error;
  }
}

// A refill is new work from a finite, confirmed queue, not a generic resume.
// Let the existing exact-stop receiver own the one-use claim and injection.
async function currentReaderRefill(root, state, binding, intent, observed) {
  if (!isId(intent.grantId) || !binding?.delegationId || binding.stopped || binding.recipient?.role !== 'reader-inbox' ||
      intent.workerId !== binding.workerId || intent.stop !== observed.stop ||
      observed.taskQuestion || state.inflight[binding.workerId] ||
      unresolvedDecisionAtStop(state.dispositions[binding.workerId], observed.stop)) return false;
  const spawn = await readJson(spawnPath(root, binding.delegationId));
  const grant = await readJson(join(root, `delegation-${intent.grantId}.json`));
  const queue = grant.readerQueue;
  const initial = queue?.initial?.[binding.workerId];
  const matches = task => task?.id === intent.id && task.text === intent.task;
  return spawn.status === 'dispatched' && spawn.role === 'read-only' && spawn.workerId === binding.workerId &&
    readerGrantId(binding, spawn.grantId) === intent.grantId &&
    (spawn.grantId === grant.id || initial) && spawn.child?.sessionId === binding.sessionId && spawn.child?.sessionFile === binding.sessionFile &&
    grant.id === intent.grantId && grant.role === 'read-only' && !grant.revoked &&
    grant.ownerToken === state.ownerToken && grant.readerInboxId === binding.recipient.id &&
    grant.parent?.sessionId === binding.recipient.sessionId && grant.parent?.sessionFile === binding.recipient.sessionFile &&
    typeof queue?.model === 'string' && queue.model === intent.model && Array.isArray(queue.tasks) &&
    (matches(initial) || queue.tasks.some(matches)) && await readerRequesterEligible(root, state, grant) &&
    Object.values(state.notices).some(notice => notice.workerId === binding.workerId &&
      notice.stop === observed.stop && notice.kind === 'completion' && notice.status === 'sent' &&
      readerResultAddress(notice, binding, observed.stop));
}

async function currentDecision(root, state, binding, intent, observed) {
  if (intent.type === 'reader-refill') return currentReaderRefill(root, state, binding, intent, observed);
  if (intent.type === 'task-question-answer') {
    const owner = state.workers[intent.sourceWorkerId];
    const wait = state.ownerWaits[intent.sourceWorkerId];
    const question = wait?.taskQuestion;
    if (owner?.role !== 'owner' || owner.paused || owner.stopped || state.routes[owner.route]?.paused ||
        !binding || binding.recipient?.id !== owner.coordinatorId || binding.recipient.sessionId !== owner.sessionId ||
        binding.recipient.sessionFile !== owner.sessionFile || !question || wait.decisionId !== intent.id ||
        question.id !== intent.id || question.writerId !== binding.workerId || intent.workerId !== binding.workerId ||
        question.sendOwnerToken !== intent.ownerToken || intent.stop !== question.stop || !question.options.includes(intent.answer) ||
        state.inflight[binding.workerId] || unresolvedDecisionAtStop(state.dispositions[binding.workerId], question.stop) ||
        !matchesTaskQuestion(observed, binding, question)) return false;
    const ownerReport = await readObservation(root, owner.workerId);
    return !ownerReport.hold && ownerReport.session.id === owner.sessionId && ownerReport.session.file === owner.sessionFile &&
      ownerReport.session.leaf === intent.ownerLeaf && ownerReport.version === intent.ownerVersion;
  }
  if (observed.taskQuestion) return false;
  if (intent.type !== 'owner-decision') return true;
  const stop = observed.stop;
  const owner = state.workers[intent.sourceWorkerId];
  const wait = state.ownerWaits[intent.sourceWorkerId];
  return owner?.role === 'owner' && !owner.paused && !state.routes[owner.route]?.paused &&
    binding?.recipient?.id === owner.coordinatorId && binding.recipient.sessionId === owner.sessionId &&
    intent.workerId === binding.workerId && wait?.kind === 'user' && wait.id === intent.id && wait.decisionId === intent.id &&
    !state.inflight[binding.workerId] && !unresolvedDecisionAtStop(state.dispositions[binding.workerId], stop) &&
    isDeepStrictEqual(ownerDecisionEvidence(await readObservation(root, owner.workerId), owner), intent.evidence);
}

async function acceptOwned(root, worker, action, ctx, pi, stopVersion, isHeld, handoff) {
  const state = await readSupervisor(root);
  const owner = await readJson(join(root, 'supervisor.lock'));
  const binding = state.workers?.[worker.workerId];
  const observation = await readObservation(root, worker.workerId);
  const intent = await readJson(join(root, `intent-${action.id}.json`));
  const session = currentSession(ctx);
  const version = stopVersion();
  if (worker.delegationId && (await readJson(spawnPath(root, worker.delegationId))).status !== 'dispatched')
    return { accepted: false, reason: 'delegated assignment requires inspection' };
  if (JSON.stringify(binding?.handoff) !== JSON.stringify(handoff) ||
      observation.version !== version || observation.hold || isHeld() ||
      (binding && (await readPrerequisite(root, binding))?.status === 'waiting') ||
      !await ownerAlive(root, owner.token) || !await currentDecision(root, state, binding, intent, observation))
    return { accepted: false, reason: 'stop changed or supervisor unavailable' };
  // Persist the one-use receipt, then recheck current state and stop generation.
  // The final eligibility check and message injection have no intervening await.
  if (ctx.mode !== 'tui' || !ctx.isIdle() || owner.token !== state.ownerToken ||
      owner.token !== action.ownerToken || owner.pid !== state.ownerPid ||
      state.paused ||
      state.routes?.[binding?.route]?.paused !== false || binding?.paused !== false ||
      binding?.sessionId !== worker.sessionId || action.workerId !== worker.workerId ||
      action.id !== intent.id || intent.status !== 'sending' ||
      intent.ownerToken !== owner.token || intent.stop !== action.stop ||
      observation.outcome !== 'completed' || observation.stop !== action.stop ||
      observation.session.id !== session.id || observation.session.file !== session.file ||
      observation.session.leaf !== session.leaf || session.id !== worker.sessionId ||
      session.file !== worker.sessionFile) {
    return { accepted: false, reason: 'stale or paused' };
  }
  const modelMatches = () => intent.type !== 'reader-refill' ||
    (ctx.model && `${ctx.model.provider}/${ctx.model.id}` === intent.model);
  if (!modelMatches()) return { accepted: false, reason: 'requested reader model changed' };
  // A crash between receipt persistence and send is ambiguous: the supervisor
  // must suspend and inspect rather than repeat this action.
  try { await claim(join(root, `receipt-${action.id}.json`), { id: action.id, status: 'accepted' }); }
  catch (error) {
    if (error.code === 'EEXIST') return { accepted: false, reason: 'duplicate action' };
    throw error;
  }
  const latest = await readSupervisor(root);
  const latestObservation = await readObservation(root, worker.workerId);
  const delegatedReady = !worker.delegationId ||
    (await readJson(spawnPath(root, worker.delegationId))).status === 'dispatched';
  if (!delegatedReady || (await readPrerequisite(root, binding))?.status === 'waiting' ||
      !await currentDecision(root, latest, latest.workers[worker.workerId], intent, latestObservation) ||
      JSON.stringify(latest.workers?.[worker.workerId]?.handoff) !== JSON.stringify(handoff) ||
      latest.paused || latest.routes?.[binding.route]?.paused !== false ||
      latest.workers?.[worker.workerId]?.paused !== false || latest.ownerToken !== owner.token ||
      latestObservation.hold || latestObservation.version !== version ||
      latestObservation.stop !== action.stop || latestObservation.session.id !== session.id ||
      latestObservation.session.file !== session.file || latestObservation.session.leaf !== session.leaf ||
      !ctx.isIdle() || currentSession(ctx).leaf !== session.leaf || isHeld() || stopVersion() !== version || !modelMatches()) {
    return { accepted: false, reason: 'session changed after receipt' };
  }
  const content = intent.type === 'reader-refill' ?
    `Next read-only task from your approved reader queue (action ${action.id}). This grants no scope beyond the exact task.\n\n${intent.task}` :
    intent.type === 'task-question-answer' ?
    `Answer to your exact task question (action ${action.id}). Use it only within the existing approved assignment; ` +
    `it grants no new approval or scope.\n\n${intent.answer}` : intent.type === 'owner-decision' ?
    `Decision submitted in your exact coordinating owner pane (action ${action.id}). Apply only the selected scope within the existing assignment. ` +
    `Do not infer missing selections or bypass independent review. If the selection is unclear, report it without editing.\n\n${intent.answer}` :
    `Continue the already approved assignment from your existing checkpoint. Do not bypass pauses, approvals, or review requirements. Action ${action.id}.`;
  pi.sendMessage({ customType: 'pi-continuation',
    content,
    display: true }, { triggerTurn: true });
  await atomicJson(join(root, `receipt-${action.id}.json`), { id: action.id, status: 'sent' });
  return { accepted: true, id: action.id };
}
