import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readJson, claim } from './store.mjs';
import { isId, readObservation } from './contracts.mjs';
import { isSettled, sameOccupant } from './herdr.mjs';
import { unresolvedDecisionAtStop } from './policy.mjs';

async function optional(path) {
  try { return await readJson(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export async function readerRequesterEligible(root, state, grant) {
  const id = grant.requesterWorkerId;
  if (id === undefined) return true; // Ordinary unsupervised inboxes have no worker binding.
  const worker = isId(id) && state.workers[id];
  const parent = grant.parent;
  if (!worker || worker.paused || worker.stopped || state.paused || state.routes[worker.route]?.paused ||
      !parent || ['paneId', 'terminalId', 'workspaceId', 'tabId', 'sessionId', 'sessionFile', 'cwd']
        .some(key => parent[key] !== worker[key])) return false;
  const observed = await readObservation(root, id).catch(() => undefined);
  return !!observed && !observed.hold && !observed.bootstrapPending && !observed.taskQuestion &&
    observed.session.id === worker.sessionId && observed.session.file === worker.sessionFile &&
    !unresolvedDecisionAtStop(state.dispositions[id], observed.stop);
}

export const readerGrantId = (worker, launchGrantId) => worker.readerAssignment?.grantId ?? launchGrantId;

export function readerResultAddress(notice, worker, stop) {
  return notice.recipient?.id === worker.recipient?.id ||
    (worker.readerAssignment?.stop === stop && notice.recipient?.id === worker.readerAssignment.previousRecipientId);
}

function requesterDeparted(live, binding) {
  return Array.isArray(live.panes) && [...live.panes, ...live.agents].every(row =>
    row.pane_id !== binding.paneId && row.terminal_id !== binding.terminalId &&
    row.agent_session?.value !== binding.sessionFile);
}

async function carriesAvailability(root, state, worker, grant) {
  const ownerToken = worker.readerAvailable?.ownerToken;
  if (!ownerToken) return false;
  if (ownerToken !== state.ownerToken) {
    const predecessor = state.predecessorSupervisor;
    if (ownerToken !== predecessor?.token) return false;
    const ended = await optional(join(root, `supervisor-ended-${ownerToken}.json`));
    if (ended?.token !== ownerToken || ended.sessionId !== predecessor.sessionId) return false;
  }
  const proof = await optional(completionPath(root, grant.id));
  return proof?.ownerToken === grant.ownerToken;
}

async function readyReader(root, state, worker, live, allowCompleted = false) {
  if (state.paused || worker.paused || worker.stopped || state.routes[worker.route]?.paused ||
      worker.recipient?.role !== 'reader-inbox' || !worker.delegationId || state.inflight[worker.workerId]) return;
  const reader = live.agents.find(agent => agent.pane_id === worker.paneId);
  const requester = live.agents.find(agent => agent.pane_id === worker.recipient.paneId);
  const departed = allowCompleted && requesterDeparted(live, worker.recipient);
  if (!sameOccupant(reader, worker) || !isSettled(reader) || !(departed || sameOccupant(requester, worker.recipient))) return;
  const spawn = await readJson(join(root, `spawn-${worker.delegationId}.json`));
  if (spawn.status !== 'dispatched' || spawn.role !== 'read-only' || spawn.workerId !== worker.workerId ||
      !isId(spawn.grantId) || !sameOccupant(reader, spawn.child)) return;
  const grantId = readerGrantId(worker, spawn.grantId);
  if (!isId(grantId)) return;
  const grant = await readJson(join(root, `delegation-${grantId}.json`));
  if (grant.id !== grantId || (grantId !== spawn.grantId && !grant.readerQueue?.initial?.[worker.workerId]) ||
      (grant.readerQueue && grant.readerQueue.model !== spawn.model) || grant.revoked ||
      (grant.ownerToken !== state.ownerToken && !(allowCompleted && await carriesAvailability(root, state, worker, grant))) ||
      grant.readerInboxId !== worker.recipient.id ||
      !(departed ? grant.parent?.paneId === worker.recipient.paneId && grant.parent?.terminalId === worker.recipient.terminalId &&
        grant.parent?.sessionId === worker.recipient.sessionId && grant.parent?.sessionFile === worker.recipient.sessionFile :
        sameOccupant(requester, grant.parent))) return;
  const report = await readObservation(root, worker.workerId);
  if (report.outcome !== 'completed' || report.hold || report.taskQuestion ||
      report.session.id !== worker.sessionId || report.session.file !== worker.sessionFile ||
      unresolvedDecisionAtStop(state.dispositions[worker.workerId], report.stop) ||
      !Object.values(state.notices).some(notice => notice.workerId === worker.workerId &&
        notice.stop === report.stop && notice.kind === 'completion' && notice.status === 'sent' &&
        readerResultAddress(notice, worker, report.stop))) return;
  return { worker, grant, report, model: spawn.model };
}

const hasPendingNotice = (state, worker) => Object.values(state.notices).some(notice => notice.workerId === worker.workerId &&
  ['pending', 'sending', 'uncertain'].includes(notice.status));

async function readerTasksFinished(root, ready) {
  const { grant, worker, report } = ready;
  const queue = grant.readerQueue;
  for (const task of [queue?.initial?.[worker.workerId], ...(queue?.tasks ?? [])].filter(Boolean)) {
    const intent = await optional(join(root, `intent-${task.id}.json`));
    const receipt = await optional(join(root, `receipt-${task.id}.json`));
    if (!intent || intent.grantId !== grant.id ||
        (intent.workerId === worker.workerId && intent.stop === report.stop) || receipt?.status !== 'sent') return false;
  }
  return true;
}

const completionPath = (root, id) => join(root, `reader-queue-complete-${id}.json`);
const witness = ({ worker, report }) => ({ workerId: worker.workerId, sessionId: worker.sessionId, stop: report.stop });

async function completedQueue(root, state, live, ready) {
  const { grant, worker, report } = ready;
  if (report.stop === worker.readerAssignment?.stop) return;
  const saved = await optional(completionPath(root, grant.id));
  if (saved) return saved.ownerToken === grant.ownerToken && saved.members.some(member =>
    member.workerId === worker.workerId && member.sessionId === worker.sessionId && member.stop === report.stop) ? saved : undefined;
  const launches = grant.chatReader?.launches ?? [];
  const reused = Object.keys(grant.readerQueue?.initial ?? {});
  const count = launches.length + reused.length;
  if (!count) return;
  if (count === 1 && await readerTasksFinished(root, ready))
    return { ownerToken: state.ownerToken, members: [witness(ready)] };
  const ids = [...reused];
  for (const { key } of launches) {
    const digest = createHash('sha256').update(`${grant.id}\n${key}`).digest('hex');
    const keyed = await optional(join(root, `spawn-key-${digest}.json`));
    if (!isId(keyed?.id)) return;
    const ticket = await optional(join(root, `spawn-${keyed.id}.json`));
    if (ticket?.id !== keyed.id || ticket.grantId !== grant.id || ticket.status !== 'dispatched' || !isId(ticket.workerId)) return;
    const receipt = await optional(join(root, `spawn-receipt-${ticket.id}.json`));
    if (receipt?.id !== ticket.id || receipt.status !== 'sent') return;
    ids.push(ticket.workerId);
  }
  if (new Set(ids).size !== count || !ids.includes(worker.workerId)) return;
  const members = [];
  for (const id of ids) {
    const member = state.workers[id];
    if (!member || hasPendingNotice(state, member)) return;
    const settled = id === worker.workerId ? ready : await readyReader(root, state, member, live, true);
    if (settled?.grant.id !== grant.id || settled.report.stop === member.readerAssignment?.stop ||
        !await readerTasksFinished(root, settled)) return;
    members.push(witness(settled));
  }
  return { ownerToken: state.ownerToken, members };
}

// Pin all members before changing any one binding, so the first handoff cannot
// erase the completion evidence needed to reuse the remaining slots.
export async function rememberReaderQueueCompletion(root, state, worker, live) {
  if (hasPendingNotice(state, worker)) return false;
  const ready = await readyReader(root, state, worker, live, true);
  const proof = ready && await completedQueue(root, state, live, ready);
  if (!proof) return false;
  try { await claim(completionPath(root, ready.grant.id), proof); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return true;
}

// A reader can survive a departed requester only with positive native absence
// and complete queue evidence. An unknown recipient or held slot is not spare capacity.
export async function readerAvailableAfterDeparture(root, state, worker, live) {
  if (worker.recipient?.role !== 'reader-inbox' || !requesterDeparted(live, worker.recipient) || hasPendingNotice(state, worker))
    return false;
  const ready = await readyReader(root, state, worker, live, true);
  return !!ready?.model && !!await completedQueue(root, state, live, ready);
}

export async function findReusableReader(root, state, live, requester, model, excluded = [], allowHandoff = false) {
  for (const worker of Object.values(state.workers)) {
    if (excluded.includes(worker.workerId)) continue;
    const ownsReader = worker.recipient?.sessionId === requester.sessionId && worker.recipient.sessionFile === requester.sessionFile;
    if (!ownsReader && (!allowHandoff || worker.workspaceId !== requester.workspaceId || worker.cwd !== requester.cwd))
      continue;
    if (hasPendingNotice(state, worker)) continue;
    const ready = await readyReader(root, state, worker, live, !!worker.readerAvailable);
    if (!ready || ready.model !== model) continue;
    if (await completedQueue(root, state, live, ready)) return { workerId: worker.workerId, grantId: ready.grant.id, stop: ready.report.stop,
      recipientId: worker.recipient.id };
  }
}

// Each reader gets at most one new task per delivered stop. Shared tasks are
// claimed by the first free reader; an uncertain effect stays with that reader.
export async function refillReader(root, state, worker, live, allowed, send) {
  if (!allowed()) return;
  const ready = await readyReader(root, state, worker, live);
  const queue = ready?.grant.readerQueue;
  if (!Array.isArray(queue?.tasks)) return;
  const { grant, report } = ready;
  if (!await readerRequesterEligible(root, state, grant)) return;
  const tasks = [queue.initial?.[worker.workerId], ...queue.tasks].filter(Boolean);
  for (const task of tasks) {
    if (!isId(task.id)) return;
    const path = join(root, `intent-${task.id}.json`);
    const prior = await optional(path);
    if (prior) {
      if (prior.grantId !== grant.id) return;
      if (prior.workerId !== worker.workerId) continue;
      if (prior.stop === report.stop || (await optional(join(root, `receipt-${task.id}.json`)))?.status !== 'sent') return;
      continue;
    }
    if (!allowed()) return;
    const intent = { type: 'reader-refill', id: task.id, status: 'sending', grantId: grant.id,
      workerId: worker.workerId, ownerToken: state.ownerToken, stop: report.stop, task: task.text, model: queue.model };
    try { await claim(path, intent); }
    catch (error) { if (error.code === 'EEXIST') return; throw error; }
    if (!allowed()) return;
    const reply = await send(root, intent, worker.workerId);
    if (!reply.accepted || reply.id !== intent.id)
      throw new Error(reply.reason ?? 'Reader refill could not be confirmed');
    return;
  }
}
