import { createHash } from 'node:crypto';

// Deterministic policy and transitions only: no Pi, transport, storage or clocks.
// The workflow owns when a transition is persisted relative to an external effect.
export const checkpointHash = checkpoint => createHash('sha256').update(checkpoint).digest('hex');
export const isReportNotice = kind => kind === 'completion' || kind === 'handoff';

function existingNotice(state, workerId, stop, kind) {
  return Object.values(state.notices).find(n => n.workerId === workerId && n.stop === stop &&
    n.kind === kind && !(isReportNotice(kind) && n.status === 'stale'));
}

export const recipientFor = (state, workerId) => state.workers[workerId]?.recipient ??
  state.routes[state.workers[workerId]?.route]?.coordinator;

export function unresolvedDecisionAtStop(disposition, stop) {
  // A recorded decision is historical only when both stops are known and differ.
  return disposition?.action === 'decision' && (!stop || !disposition.stop || disposition.stop === stop);
}

export function planDisposition(state, args, checkpoint, materialEvidence = '') {
  const reject = message => ({ kind: 'reject', message });
  const evidence = args.evidence.trim();
  const materialHold = args.action === 'pause' ||
    (args.action === 'notify' && ['blocker', 'decision'].includes(args.kind));
  if (!checkpoint.trim() && !(materialHold && materialEvidence.trim()))
    return reject('Empty checkpoint and no material evidence; hold');
  if (!checkpoint.includes(evidence) && !(materialHold && materialEvidence.includes(evidence)))
    return reject('Evidence is absent from the current checkpoint or eligible final reply/status evidence');
  const worker = state.workers[args.workerId];
  const report = args.action === 'acknowledge' ||
    (args.action === 'notify' && isReportNotice(args.kind));
  if (report && args.reportHash !== checkpointHash(checkpoint))
    return reject('Checkpoint changed or report hash missing; inspect current report');
  if (args.action === 'notify') {
    if (!args.kind || !recipientFor(state, args.workerId) || (args.kind === 'handoff' && !worker.recipient))
      return reject('Material kind and exact coordinator binding required');
    const existing = existingNotice(state, args.workerId, args.stop, args.kind);
    if (existing) return reject(`Notice already ${existing.status}`);
    return { kind: 'notify', notice: { workerId: args.workerId, stop: args.stop,
      kind: args.kind, text: evidence, route: worker.route,
      ...(worker.recipient ? { recipient: worker.recipient } : {}),
      ...(report ? { reportHash: args.reportHash } : {}) } };
  }
  if (args.action === 'pause') return { kind: 'pause' };
  if (args.action === 'acknowledge') return { kind: 'acknowledge' };
  const previous = state.budgets[args.workerId];
  const hash = checkpointHash(checkpoint);
  const newResult = previous && previous.hash !== hash && !previous.checkpoint?.includes(evidence);
  const count = newResult ? 0 : previous?.count ?? 0;
  if (count >= 2) return { kind: 'budget-exhausted', reason: 'Two nudges without evidenced progress' };
  return { kind: 'resume', budget: { count: count + 1, hash, checkpoint } };
}

export function recordDisposition(state, workerId, stop, action) {
  state.handled[workerId] = stop;
  state.dispositions[workerId] = { stop, action };
  if (state.repair[workerId]?.stop === stop) delete state.repair[workerId].readers;
  if (['pause', 'blocker', 'decision'].includes(action)) pauseWorker(state, workerId);
  // A later notice must never clear a successful delivery's no-resend guard.
}

export function addNotice(state, notice) {
  const existing = notice.stop && existingNotice(state, notice.workerId, notice.stop, notice.kind);
  if (existing) return existing;
  const saved = { ...notice, ...(state.workers[notice.workerId]?.recipient ?
    { recipient: state.workers[notice.workerId].recipient } : {}), status: 'pending' };
  const recipient = recipientFor(state, notice.workerId);
  if (saved.kind === 'blocker' && recipient) {
    // Older owners could defer a send without consuming this proof. Refuse
    // rollback against the upgraded supervisor snapshot instead.
    state.schemaVersion = 2;
    saved.unsentRecipient = structuredClone(recipient);
  }
  state.notices[notice.id] = saved;
  return saved;
}

export function prepareResume(state, workerId, stop, id) {
  state.inflight[workerId] = { id, stop };
  return { id, workerId, stop, ownerToken: state.ownerToken, status: 'sending' };
}

export function pauseWorker(state, workerId) {
  const pending = state.inflight[workerId];
  if (pending) delete pending.deliveryPause;
  state.workers[workerId].paused = true;
}

export function pauseUncertainResume(state, workerId) {
  const worker = state.workers[workerId];
  if (!worker.paused && state.inflight[workerId]?.ownerToken)
    state.inflight[workerId].deliveryPause = true;
  worker.paused = true;
}

export function confirmResume(state, intent, budget) {
  const worker = state.workers[intent.workerId];
  if (state.inflight[intent.workerId]?.deliveryPause === true && !worker.stopped) {
    worker.paused = false;
    if (worker.failure?.operation === 'deliver continuation') delete worker.failure;
  }
  recordDisposition(state, intent.workerId, intent.stop, 'resume');
  state.resumed[intent.workerId] = intent.stop;
  delete state.inflight[intent.workerId];
  state.budgets[intent.workerId] = budget;
}

export function resolveResume(state, workerId) {
  const intent = state.inflight[workerId];
  state.handled[workerId] = intent.stop;
  state.resumed[workerId] = intent.stop;
  delete state.inflight[workerId];
}

// Called only after a human confirms changing this scope. No other pause is lifted.
export function setScopePaused(state, kind, id, paused) {
  const target = kind === 'global' ? state : kind === 'route' ? state.routes[id] : state.workers[id];
  if (!paused && kind === 'worker' && target.stopped)
    throw new Error('Stopped worker must return explicitly from its own session');
  if (!paused && target.paused && kind === 'worker') {
    const repair = state.repair[id];
    if (repair?.readers) state.repair[id] = { stop: repair.stop, count: 0, readers: repair.readers };
    else delete state.repair[id];
    if (state.blocked?.[id]) delete state.blocked[id].handled;
    const disposition = state.dispositions[id];
    if (disposition && disposition.stop === state.handled[id] &&
        ['pause', 'blocker', 'decision'].includes(disposition.action)) delete state.handled[id];
  }
  if (paused && kind === 'worker') target.reason = 'Explicit worker pause';
  if (kind === 'global') {
    if (paused && !target.reason && !target.failure) target.reason = 'Explicit global pause';
    if (!paused && target.reason === 'Explicit global pause') delete target.reason;
  }
  if (paused && kind === 'worker') pauseWorker(state, id);
  else target.paused = paused;
}

/** Retained withdrawal, not permanent retirement or resolution of an effect. */
export function stopWorker(state, workerId, stopToken) {
  const worker = state.workers[workerId];
  if (!worker || worker.stopped) throw new Error('Worker is not actively supervised');
  if (state.inflight[workerId] || Object.values(state.notices).some(notice =>
    notice.workerId === workerId && ['pending', 'sending', 'uncertain'].includes(notice.status)))
    throw Object.assign(new Error('Unresolved worker delivery requires inspection before Stop'), { code: 'DELIVERY_PENDING' });
  worker.stoppedPaused = worker.paused;
  worker.stopToken = stopToken;
  worker.stopped = true;
  worker.paused = true;
}

/** Only the existing confirmed own-session start path may call this. */
export function returnStoppedWorker(state, workerId) {
  const worker = state.workers[workerId];
  if (!worker?.stopped) throw new Error('Worker is not stopped');
  // Joining the list is not permission to lift a pause that predated Stop, nor
  // to rearm a handled stop or the unresolved-attention/continuation budget.
  worker.paused = worker.stoppedPaused;
  delete worker.stopped;
  delete worker.stoppedPaused;
  delete worker.stopToken;
}

export function recoverUncertain(state) {
  for (const workerId of Object.keys(state.inflight)) {
    if (state.workers[workerId]) pauseUncertainResume(state, workerId);
  }
  for (const notice of Object.values(state.notices)) {
    if (notice.status === 'sending') {
      if (notice.recipient && state.workers[notice.workerId]) pauseWorker(state, notice.workerId);
      else state.routes[notice.route].paused = true;
      notice.status = 'uncertain';
    }
  }
}

export function recordUnresolvedAttention(state, workerId, stop, noticeId) {
  const prior = state.repair[workerId];
  if (prior?.stop !== stop) state.repair[workerId] = { stop, count: 0 };
  else if (prior.count < 1) prior.count++;
  else {
    const worker = state.workers[workerId];
    pauseWorker(state, workerId);
    prior.failure = 'Unresolved after corrective wake';
    if (recipientFor(state, workerId) && !prior.noticeId) {
      const notice = addNotice(state, { id: noticeId, workerId, stop, kind: 'blocker',
        text: 'Continuation disposition unresolved after corrective wake', route: worker.route });
      prior.noticeId = notice.id;
    }
  }
}
