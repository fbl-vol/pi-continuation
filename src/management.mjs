import { randomUUID } from 'node:crypto';
import { Type } from 'typebox';
import { join } from 'node:path';
import { defaultRoot, readJson, claim } from './store.mjs';
import { isId, ownerRolloverBlocker, readSupervisor, readObservation } from './contracts.mjs';
import { currentSession } from './session.mjs';
import { snapshot, sameOccupant } from './herdr.mjs';
import { ownerAlive, sendAction } from './ipc.mjs';
import { withWorkerHandoff } from './ownership.mjs';
import { unresolvedStartupForWorker } from './delegation.mjs';
import { setScopePaused, stopWorker } from './policy.mjs';
import { displayName, workerStatus } from './status.mjs';
import { readPrerequisite } from './prerequisites.mjs';
import { diagnostics } from './diagnostics.mjs';
import { deliveryFields, reviewFixPreferenceGuidance, readDeliveryPreferences,
  saveDeliveryPreferences, readAssignmentDeliveryPreferences,
  saveAssignmentDeliveryPreferences } from './preferences.mjs';

const controlPath = (root, id) => join(root, `management-${id}.json`);
const unchanged = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const refuse = message => { throw Object.assign(new Error(message), { code: 'MANAGEMENT_REFUSAL' }); };
export const managementMessage = error => error.code === 'MANAGEMENT_REFUSAL' ? error.message :
  error.code === 'DELIVERY_PENDING' ? 'Unresolved worker delivery requires inspection before Stop' :
    'Management request failed; inspect supervision status before retrying';

function requesterBinding(ctx, live, paneId) {
  const session = currentSession(ctx);
  const agent = live.agents.find(a => a.pane_id === paneId);
  const binding = { paneId, sessionId: session.id, sessionFile: session.file,
    cwd: ctx.cwd, terminalId: agent?.terminal_id, workspaceId: agent?.workspace_id,
    tabId: agent?.tab_id, sessionKind: 'path', sessionValue: session.file };
  if (!session.id || !session.file || !binding.terminalId || !sameOccupant(agent, binding))
    refuse('Exact current Pi/Herdr identity is required');
  return binding;
}

/** Owner-only transition. The durable opt-in is written by the native command,
 * never by a model activation tool. A consumed/lost request is not replayed. */
export async function applyManagementControl(root, request, state, readLive, commit) {
  if (request?.type !== 'management-control' || !isId(request.id) || request.ownerToken !== state.ownerToken)
    refuse('Management owner changed');
  const intent = await readJson(controlPath(root, request.id));
  if (intent.id !== request.id || intent.ownerToken !== state.ownerToken ||
      intent.supervisorSession !== state.supervisorSession || !['pause', 'stop'].includes(intent.action) ||
      !isId(intent.target?.workerId)) refuse('No matching native management confirmation');
  const binding = state.workers[intent.target.workerId];
  const validate = live => {
    if (!binding || binding.stopped || !unchanged(binding, intent.target) ||
        !sameOccupant(live.agents.find(a => a.pane_id === binding.paneId), binding) ||
        !sameOccupant(live.agents.find(a => a.pane_id === intent.requester?.paneId), intent.requester))
      refuse('Selected session changed; reopen the management menu');
  };
  validate(await readLive());
  return withWorkerHandoff(root, binding.workerId, binding, {}, async () => {
    validate(await readLive());
    if (intent.action === 'stop') {
      const observation = await readObservation(root, binding.workerId);
      if (observation.session.id !== binding.sessionId || observation.session.file !== binding.sessionFile ||
          observation.bootstrapPending) refuse('Worker startup is unverified or unresolved; inspect before Stop');
      const startup = await unresolvedStartupForWorker(root, binding);
      if (startup?.unverified) refuse('Delegation history cannot be verified; inspect before Stop');
      if (startup?.related) refuse('Unresolved delegated startup requires inspection before Stop');
    }
    await claim(join(root, `management-used-${intent.id}.json`), { id: intent.id });
    if (intent.action === 'stop') stopWorker(state, binding.workerId, intent.id);
    else setScopePaused(state, 'worker', binding.workerId, true);
    await commit();
    return { accepted: true, id: intent.id };
  });
}

export async function managementSnapshot(root, socketPath, ctx) {
  let state;
  try { state = await readSupervisor(root); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const live = await snapshot(socketPath);
  const running = !!state && await ownerAlive(root, state.ownerToken);
  const session = currentSession(ctx);
  const workers = [];
  for (const binding of Object.values(state?.workers ?? {})) {
    const agent = live.agents.find(a => a.pane_id === binding.paneId);
    const pane = live.panes?.find(p => p.pane_id === binding.paneId);
    const current = sameOccupant(agent, binding);
    let observation, observationError, prerequisite, prerequisiteError;
    try { observation = await readObservation(root, binding.workerId); }
    catch (error) { observationError = error.code ?? 'UNEXPECTED'; }
    try { prerequisite = await readPrerequisite(root, binding); }
    catch { prerequisiteError = true; }
    let status = workerStatus(state, binding, agent, observation);
    if (!binding.stopped && !current)
      status = { label: pane || agent ? 'Session changed' : 'Pane closed', kind: 'unavailable' };
    else if (!binding.stopped && !running)
      status = { label: 'Supervisor unavailable', kind: 'unavailable' };
    workers.push({ binding, agent, observation, observationError, prerequisite, prerequisiteError, current,
      name: displayName(current ? agent : undefined, 'Worker', pane?.label), status });
  }
  return { state, live, running, workers,
    own: workers.find(w => w.binding.sessionId === session.id && w.binding.sessionFile === session.file) };
}

async function chooseSupervisorControl(view, select, input) {
  const { state } = view;
  const routes = Object.keys(state.routes);
  const pending = Object.entries(state.inflight);
  const uncertain = Object.values(state.notices).filter(notice => notice.status === 'uncertain');
  const choose = (title, options) => select(title, [...options, 'Cancel']);
  const token = async title => {
    const value = (await input(title))?.trim();
    if (value && /\s/.test(value)) refuse('Enter one exact ID, without spaces');
    return value;
  };
  const choice = await choose('Manual supervisor controls', [
    'Show supervisor status', 'Pause or activate a scope', 'Bind a pinned worker',
    ...(routes.length ? ['Bind a route notice recipient'] : []),
    ...(view.workers.some(row => row.binding.paused) ? ['Attach an ownership handoff'] : []),
    ...(pending.length ? ['Resolve an ambiguous action'] : []),
    ...(uncertain.length ? ['Resolve an uncertain notice'] : []),
  ]);
  let command, row;
  if (choice === 'Show supervisor status') command = 'status';
  if (choice === 'Pause or activate a scope') {
    const kind = await choose('Select one scope', ['Global', ...(routes.length ? ['Route'] : []),
      ...(view.workers.length ? ['Worker'] : [])]);
    let id = '';
    if (kind === 'Route') {
      id = await choose('Select a route', routes);
      if (!routes.includes(id)) return;
    } else if (kind === 'Worker') {
      const labels = view.workers.map(w => `${w.name} · ${w.binding.workerId}`);
      row = view.workers[labels.indexOf(await choose('Select an exact worker', labels))];
      if (!row) return;
      id = row.binding.workerId;
    } else if (kind !== 'Global') return;
    const verb = await choose(`Control ${kind.toLowerCase()}${id ? ` ${id}` : ''}`, ['Pause', 'Activate']);
    if (verb === 'Pause' || verb === 'Activate') command = `${verb.toLowerCase()} ${kind.toLowerCase()} ${id}`;
  }
  if (choice === 'Bind a pinned worker') {
    const id = await token('Enter the exact worker ID from pinned-checkpoint registration');
    const route = id && await token('Enter the worker’s workspace ID');
    if (route) command = `add ${id} ${route}`;
  }
  if (choice === 'Bind a route notice recipient') {
    const route = await choose('Choose the route for the notice recipient', routes);
    const id = routes.includes(route) && await token('Enter the exact coordinator ID');
    if (id) command = `coordinator ${route} ${id}`;
  }
  if (choice === 'Attach an ownership handoff') {
    const witness = (await input('Enter the exact ownership handoff JSON reference'))?.trim();
    if (witness) command = `handoff ${witness}`;
  }
  if (choice === 'Resolve an ambiguous action') {
    const labels = pending.map(([id, intent]) => `${id} · ${intent.id}`);
    const selected = pending[labels.indexOf(await choose('Choose an exact worker and pending action', labels))];
    if (selected) command = `resolve ${selected[0]} ${selected[1].id}`;
  }
  if (choice === 'Resolve an uncertain notice') {
    const labels = uncertain.map(notice => `${notice.route} · ${notice.id}`);
    const notice = uncertain[labels.indexOf(await choose('Choose an exact uncertain notice', labels))];
    if (notice) command = `resolve-notice ${notice.id}`;
  }
  return { command, row };
}

function rolloverDetails(state, binding) {
  const blocker = ownerRolloverBlocker(state, { ...binding, id: binding.coordinatorId });
  return blocker ? [`Queued assignment ${blocker.queuedId ?? ''} could not start: ${blocker.reason}`, blocker.next] : [];
}

function details(view, row, reviewerRecoveryReason) {
  const { binding, observation, status } = row;
  return [row.name + ' — ' + status.label,
    `Supervisor: ${view.running ? 'running' : 'unavailable'}`,
    ...(binding.role === 'owner' ? rolloverDetails(view.state, binding) : []),
    ...(view.state.ownerWaits?.[binding.workerId]?.queuedDecision ?
      ['Review selection saved for the exact writer; delivery waits for eligibility. Do not repeat the answer.'] : []),
    ...(reviewerRecoveryReason ? [`Reviewer recovery unavailable: ${reviewerRecoveryReason}`] : []),
    `Global pause: ${view.state.paused}; workspace pause: ${view.state.routes[binding.route]?.paused}; worker pause: ${binding.paused}`,
    `Hold: ${observation?.hold === true ? observation.holdReason ?? 'held' : observation ? 'none reported' : 'unknown'}`,
    ...(observation?.hold && observation.holdPrompt ? [
      `Prompt observed: ${observation.holdPrompt.source}${observation.holdPrompt.kind ? ` / ${observation.holdPrompt.kind}` : ''}`,
    ] : []),
    ...(observation?.hold && observation.holdError ? [
      observation.holdError.kind === 'run' ? 'Cause: a Pi turn ended in error; later success does not clear this hold.' :
        'Cause: the continuation checkpoint could not be updated.',
      `Hold recorded: ${new Date(observation.holdError.at).toISOString()}`,
      'Resolve the cause, then use Start/Return or Clear this session hold in /continuation in that worker.',
    ] : observation?.hold && observation.holdReason === 'error' ? [
      'Cause/time unavailable for this retained error hold; inspect the worker session before clearing it.',
    ] : []),
    ...(row.observationError ? ['Observation unavailable; inspect the retained report'] : []),
    ...(row.prerequisiteError ? ['File-wait record unavailable; inspect before continuing'] : []),
    ...(row.prerequisite?.status === 'waiting' ?
      [`Waiting for task files: ${row.prerequisite.files.join(', ')}. Supply them and name the path in this worker pane.`] : []),
    `Nudges spent: ${view.state.budgets[binding.workerId]?.count ?? 0}`,
    `Session: ${binding.sessionId}`, `Worker: ${binding.workerId}`,
    `Pane: ${binding.paneId}`, `Checkpoint: ${binding.checkpoint}`,
    ...(binding.reason ? ['Reason: ' + binding.reason] : [])].join('\n');
}

async function requestControl(root, socketPath, paneId, ctx, worker, view, row, stop, current) {
  if (!await worker.confirmDelegation(ctx, stop ? 'Stop supervising this exact worker?' : 'Pause this exact worker?',
    `${row.name}. ` + (stop ? 'Withdraw from the active list, retaining identity, history, budgets and receipts. Only its own explicit Start/Return can rejoin. Unresolved effects refuse Stop.' :
      'Pause only this worker. Other workers and global/workspace pauses, holds and history are unchanged.'))) return;
  if (!current()) refuse('Session changed during confirmation');
  const intent = { id: randomUUID(), action: stop ? 'stop' : 'pause',
    ownerToken: view.state.ownerToken, supervisorSession: view.state.supervisorSession,
    requester: requesterBinding(ctx, await snapshot(socketPath), paneId), target: row.binding };
  if (!current()) refuse('Session changed before management request');
  await claim(controlPath(root, intent.id), intent);
  if (!current()) refuse('Session changed; management confirmation retained but not sent');
  const result = await sendAction(root, { type: 'management-control', id: intent.id,
    ownerToken: intent.ownerToken }, 'supervisor');
  if (result.accepted !== true || result.id !== intent.id)
    refuse(result.message ?? 'Management response uncertain; inspect status, do not replay');
  ctx.ui.notify(stop ? 'Worker stopped; history retained. Return only from that session.' : 'Only the selected worker paused.', 'info');
}

export function bindManagement(pi, worker, supervisor, coordinator, { root = defaultRoot(), delegation,
  socketPath = process.env.HERDR_SOCKET_PATH, paneId = process.env.HERDR_PANE_ID } = {}) {
  const report = diagnostics('management');
  pi.registerTool({
    name: 'continuation_delivery_preferences', label: 'Assignment delivery preferences',
    description: 'Read current human-set delivery preferences for this exact coordinating owner, subject to repository and assignment rules. Choices never grant Git publication.',
    parameters: Type.Object({}),
    async execute(_call, _args, _signal, _update, ctx) {
      const view = await managementSnapshot(root, socketPath, ctx);
      const owner = view.own;
      if (!owner?.current || owner.binding.role !== 'owner')
        refuse('Exact supervised coordinating owner required for delivery preferences');
      const grant = await readJson(join(root, `delegation-${owner.binding.coordinatorId}.json`));
      if (!grant.ownerLaunch || grant.id !== owner.binding.coordinatorId)
        refuse('Exact owner assignment unavailable');
      const effective = await readAssignmentDeliveryPreferences(root, grant);
      return { content: [{ type: 'text', text: deliveryFields.map(field =>
        `${field.label}: ${effective[field.key]}`).join('\n') +
        `\n${reviewFixPreferenceGuidance} These settings do not grant publication.` }],
      details: { grantId: grant.id, effective } };
    },
  });
  pi.registerCommand('continuation', {
    description: 'Manage this session and known supervised workers without copying IDs',
    handler: async (_args, ctx) => {
      if (ctx.mode !== 'tui' || !paneId || !socketPath || process.env.HERDR_ENV !== '1') {
        ctx.ui.notify('Herdr-managed Pi TUI required', 'warning'); return;
      }
      const menuEvidence = worker.takeReadOnlyMenuEvidence(ctx);
      const session = currentSession(ctx);
      const version = worker.interactionVersion;
      const current = () => unchanged(currentSession(ctx), session) &&
        worker.interactionVersion === version && !worker.promptBlocked;
      const select = async (title, choices, cancelStart) => {
        const value = await worker.selectManagement(ctx, title, choices);
        // Cancelling this exact local request is safe if Pi settled while the menu was open.
        if (value === 'Cancel pending Start/Return' && cancelStart) return value;
        if (!current()) refuse('Session or prompt changed; reopen the management menu');
        return value;
      };
      const editPreferences = async (title, saved, save) => {
        const draft = { ...saved };
        while (true) {
          const rows = deliveryFields.map(field => `${field.label}: ${draft[field.key]}`);
          const choice = await select(`${title}\nRepository rules and human decisions still apply.`,
            [...rows, 'Save', 'Cancel']);
          if (!choice || choice === 'Cancel') return;
          if (choice === 'Save') {
            if (!current()) refuse('Session changed before saving delivery preferences');
            await save(draft);
            ctx.ui.notify('Delivery preferences saved', 'info');
            return;
          }
          const field = deliveryFields[rows.indexOf(choice)];
          if (!field) refuse('Delivery preference selection changed');
          const selected = await select(`${field.label} · ${draft[field.key]}` +
            (field.key === 'fixReviewFindings' ? '\nHuman-selection rules and existing waits still apply.' : ''),
            [...field.choices, 'Back']);
          if (field.choices.includes(selected)) draft[field.key] = selected;
        }
      };
      try {
        let view;
        try { view = await managementSnapshot(root, socketPath, ctx); }
        catch (error) {
          if (!supervisor.active || !supervisor.observationUnavailable) throw error;
          // The local owner can still offer repair while Herdr's snapshot is unavailable.
          const choice = await select(`Continuation · ${supervisor.observationStatus}`,
            ['Start global supervision', 'Pause global supervision', 'Close']);
          if (choice === 'Start global supervision') return await supervisor.command('start', ctx);
          if (choice === 'Pause global supervision') return await supervisor.command('pause global', ctx);
          return;
        }
        if (!current()) refuse('Session changed while reading supervision');
        const freshView = async row => {
          const fresh = await managementSnapshot(root, socketPath, ctx);
          if (!current() || fresh.running !== view.running ||
              fresh.state?.ownerToken !== view.state?.ownerToken ||
              (row && !unchanged(fresh.state?.workers[row.binding.workerId], row.binding)))
            refuse('Supervisor or selected session changed; reopen the management menu');
          return fresh;
        };
        const here = view.own ? view.own.status.label : supervisor.active ?
          (view.state?.paused ? 'Supervisor — paused' : 'Supervisor') : 'Not supervised';
        const rows = view.workers.filter(row => !row.binding.stopped && row.current);
        const previous = view.workers.filter(row => !row.binding.stopped && !row.current);
        const labels = rows.map((row, index) => `${index + 1}. ${row.name} — ${row.status.label}`);
        const previousChoice = `Previous / unavailable registrations (${previous.length})`;
        const reviewerRecovery = view.running && view.own?.current && view.own.binding.role === 'owner'
          ? await delegation?.reviewerRecoveryStatus(ctx) : undefined;
        const manualDelegation = await delegation?.manualDelegationActions(ctx,
          view.running ? view.state?.ownerToken : undefined).catch(error => {
          report('read manual delegation', error, ctx);
          return {};
        });
        const manualCoordinator = coordinator.manualRegistration(ctx, view.running ? view.state : undefined);
        if (!current()) refuse('Session changed while reading supervision');
        const cancelStart = worker.captureStartCancellation(ctx);
        const stopOwn = 'Stop supervision for this session';
        const choices = ['Delivery preferences',
          ...(cancelStart ? ['Cancel pending Start/Return'] : []),
          ...(view.own?.binding.role === 'owner' ? ['This assignment: delivery'] : []),
          ...(reviewerRecovery?.available ? ['Restore read-only reviewer delegation'] : []),
          ...(view.own ? ['This session: details'] : []),
          ...(view.running && view.own?.current && !view.own.binding.stopped ? [stopOwn] : []),
          ...(view.own?.current && ['idle', 'done'].includes(view.own.agent?.agent_status) &&
            worker.hold && view.own.observation?.hold ? ['Clear this session hold'] : []),
          ...(view.own?.current && ['idle', 'done'].includes(view.own.agent?.agent_status) &&
            view.own.binding.role === 'owner' &&
            view.state.ownerWaits?.[view.own.binding.workerId]?.kind === 'user' &&
            !view.state.ownerWaits[view.own.binding.workerId].taskQuestion ?
            [...(view.state.ownerWaits[view.own.binding.workerId].id &&
              !view.state.ownerWaits[view.own.binding.workerId].decisionId ? ['Submit owner decision'] : []),
            ...(!view.state.ownerWaits[view.own.binding.workerId].decisionId ? ['Release this owner decision wait'] : [])] : []),
          ...(supervisor.active ? ['Pause global supervision', 'Start global supervision'] :
            view.running ? [view.own ? 'Return this session to supervision' : 'Join this session to supervision'] : ['Start supervisor here']),
          ...labels, ...(previous.length ? [previousChoice] : []),
          ...(manualDelegation?.authorize ? ['Authorize scoped delegation'] : []),
          ...(manualDelegation?.revoke ? ['Revoke delegation'] : []),
          ...(manualCoordinator ? ['Register manual coordinator'] : []),
          ...(!worker.registered && !view.own && !supervisor.active ? ['Register with an existing checkpoint'] : []),
          ...(supervisor.active ? ['Manual supervisor controls'] :
            !view.running && !worker.registered ? ['Claim supervisor for manual bindings'] : []), 'Close'];
        const title = `Continuation · ${here}${view.running ? '' : ' · supervisor unavailable'}` +
          (supervisor.active && supervisor.observationStatus ? `\n${supervisor.observationStatus}` : '');
        const choice = await select(`${title}\nCurrent workers (${rows.length})`, choices, cancelStart);
        if (!choice || choice === 'Close') return await worker.finishReadOnlyMenu(ctx, menuEvidence);
        if (choice === stopOwn)
          return await requestControl(root, socketPath, paneId, ctx, worker, view, view.own, true, current);
        if (choice === 'Cancel pending Start/Return' && cancelStart) {
          cancelStart();
          if (current()) await worker.finishReadOnlyMenu(ctx, menuEvidence);
          return;
        }
        if (choice === 'Delivery preferences')
          return editPreferences('Delivery preferences · defaults for new assignments',
            await readDeliveryPreferences(root), draft => saveDeliveryPreferences(root, draft));
        if (choice === 'Clear this session hold') {
          await freshView(view.own);
          return worker.clearHold(ctx);
        }
        if (choice === 'Submit owner decision') {
          await freshView(view.own);
          return coordinator.submitDecision(ctx);
        }
        if (choice === 'Release this owner decision wait') {
          const fresh = await freshView(view.own);
          if (fresh.state.ownerWaits?.[view.own.binding.workerId]?.kind !== 'user')
            refuse('Owner decision changed; reopen the management menu');
          return coordinator.releaseDecision(ctx);
        }
        if (choice === 'Restore read-only reviewer delegation' && reviewerRecovery?.available) {
          await freshView(view.own);
          return await delegation.recoverReviewers(ctx);
        }
        if (choice === 'Authorize scoped delegation' && manualDelegation?.authorize) {
          const role = await select('Choose the maximum role for this delegation', ['read-only', 'writer', 'Cancel']);
          if (role !== 'read-only' && role !== 'writer') return;
          const scope = await worker.inputDecision(ctx, 'Enter the agreed assignment scope for this delegation');
          if (scope === undefined) return;
          const fresh = await freshView();
          return delegation.authorizeDelegation(ctx, role, scope.trim().replace(/\s+/g, ' '), fresh.state.ownerToken);
        }
        if (choice === 'Revoke delegation' && manualDelegation?.revoke) {
          await freshView();
          return delegation.revokeDelegation(ctx, manualDelegation.revoke);
        }
        if (choice === 'Register with an existing checkpoint' && !worker.registered && !view.own && !supervisor.active) {
          const checkpoint = (await worker.inputDecision(ctx, 'Enter the path to an existing checkpoint file'))?.trim();
          if (!checkpoint) return;
          if (!current()) refuse('Session changed; reopen the management menu');
          const mode = await select('Register this exact session paused',
            ['Observe only', ...(ctx.isIdle() ? ['Send an initial task'] : []), 'Cancel']);
          let message;
          if (mode === 'Send an initial task') {
            message = await worker.inputDecision(ctx, 'Enter the exact initial task to send after registration');
            if (!message?.trim()) return;
            if (!current()) refuse('Session changed; reopen the management menu');
          } else if (mode !== 'Observe only') return;
          return worker.registerPinned(ctx, checkpoint, message);
        }
        if (choice === 'Register manual coordinator' && manualCoordinator) {
          const ownerRole = 'Non-writing coordinating owner';
          const role = await select('Choose a manual coordinator role',
            ['Notice recipient', ...(manualCoordinator.owner ? [ownerRole] : []), 'Cancel']);
          if (role !== 'Notice recipient' && !(role === ownerRole && manualCoordinator.owner)) return;
          await freshView();
          return coordinator.registerManual(ctx, role === ownerRole);
        }
        if (choice === 'This assignment: delivery') {
          const path = join(root, `delegation-${view.own.binding.coordinatorId}.json`);
          const grant = await readJson(path);
          if (!grant.ownerLaunch || grant.id !== view.own.binding.coordinatorId)
            refuse('Exact owner assignment unavailable');
          const previous = await readAssignmentDeliveryPreferences(root, grant);
          return editPreferences('This assignment · delivery preferences', previous, async draft => {
            await freshView(view.own);
            const latest = await readJson(path);
            if (latest.revoked || !unchanged(latest, grant))
              refuse('Assignment changed; reopen delivery preferences');
            await saveAssignmentDeliveryPreferences(root, grant.id, draft);
          });
        }
        if (choice === 'Manual supervisor controls' && supervisor.active && view.state) {
          const selected = await chooseSupervisorControl(view, select, title => worker.inputDecision(ctx, title));
          if (!selected?.command) return;
          await freshView(selected.row);
          return supervisor.command(selected.command, ctx);
        }
        if (choice === 'Start global supervision' && supervisor.active && supervisor.observationUnavailable)
          return await supervisor.command('start', ctx);
        await freshView();
        if (choice === 'Claim supervisor for manual bindings' && !view.running && !worker.registered)
          return supervisor.command('init', ctx);
        if (choice === 'Pause global supervision') return supervisor.command('pause global', ctx);
        if (choice === 'Start global supervision' || choice === 'Start supervisor here') return supervisor.command('start', ctx);
        if (choice === 'Return this session to supervision' || choice === 'Join this session to supervision') return worker.start(ctx);
        let row = choice === 'This session: details' ? view.own : rows[labels.indexOf(choice)];
        const inspectingPrevious = choice === previousChoice;
        if (inspectingPrevious) {
          const previousLabels = previous.map((item, index) => `${index + 1}. ${item.name} — ${item.status.label}`);
          const selected = await select('Previous / unavailable registrations', [...previousLabels, 'Close']);
          if (!selected || selected === 'Close') return await worker.finishReadOnlyMenu(ctx, menuEvidence);
          row = previous[previousLabels.indexOf(selected)];
        }
        if (!row) return;
        const fresh = await freshView(row);
        const selected = fresh.workers.find(w => w.binding.workerId === row.binding.workerId);
        const canControl = !inspectingPrevious && view.running && !row.binding.stopped && sameOccupant(selected.agent, row.binding);
        const canReturn = !inspectingPrevious && row === view.own && view.running;
        const action = await select(`${selected.name} · ${selected.status.label}`, ['Details',
          ...(canControl ? ['Pause this worker', 'Stop supervising this worker'] : []),
          ...(canReturn ? ['Return this session to supervision'] : []), 'Close']);
        if (!action || action === 'Close') return await worker.finishReadOnlyMenu(ctx, menuEvidence);
        const latest = await freshView(row);
        if (action === 'Details') {
          const selected = latest.workers.find(w => w.binding.workerId === row.binding.workerId);
          const reason = selected.current && selected === latest.own ? reviewerRecovery?.reason : undefined;
          ctx.ui.notify(details(latest, selected, reason), 'info');
          return await worker.finishReadOnlyMenu(ctx, menuEvidence);
        }
        if (action === 'Return this session to supervision') return worker.start(ctx);
        await requestControl(root, socketPath, paneId, ctx, worker, view, row,
          action === 'Stop supervising this worker', current);
      } catch (error) {
        report('manage session', error, ctx);
        ctx.ui.notify(managementMessage(error), 'warning');
      }
    },
  });
}
