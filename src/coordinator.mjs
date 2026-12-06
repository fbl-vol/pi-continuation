import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { watch } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Type } from 'typebox';
import { atomicJson, ensureRoot, defaultRoot, claim, readJson } from './store.mjs';
import { listenJson, ownerAlive, sendAction } from './ipc.mjs';
import { currentSession } from './session.mjs';
import { ownerDecisionEvidence, ownerRolloverBlocker, readSupervisor, readObservation, selectedReviewFinding,
  matchesTaskQuestion } from './contracts.mjs';
import { diagnostics } from './diagnostics.mjs';
import { snapshot, sameOccupant, isSettled } from './herdr.mjs';
import { pinnedCheckpoint, coordinatorCandidate } from './bindings.mjs';
import { checkpointHash, isReportNotice } from './policy.mjs';
import { resumedOwnerRegistration } from './delegation.mjs';

export function bindCoordinator(pi, { root = defaultRoot(), paneId = process.env.HERDR_PANE_ID,
  socketPath = process.env.HERDR_SOCKET_PATH, confirmOwner, decisionUI } = {}) {
  let close;
  let coordinator;
  let blockerWatcher;
  let lastBlocker;
  let generation = 0;
  let humanPending = false;
  let uiPromptActive = false;
  let releaseInput = false;
  let selectionTurn = false;
  let chatInput;
  let chatTurn;
  let deliveryOutcome;
  const queuedReportMail = new Map();
  let pickerTimer, stopPickerInput, pickerContext, pickingQuestion = false, deferredQuestion, lastPickerKey = 0;
  const exactOwner = (state, ctx) => {
    const session = currentSession(ctx);
    return Object.values(state.workers).find(w => w.role === 'owner' &&
      w.coordinatorId === coordinator?.id && w.sessionId === session.id &&
      w.sessionFile === session.file && w.paneId === paneId);
  };
  const report = diagnostics('coordinator');
  const listen = (record, ctx) => listenJson(root, record.id,
    notice => acceptNotice(record, ctx, notice), error => report('accept notice', error, ctx));

  pi.on('input', async (event, ctx) => {
    chatInput = chatTurn = undefined;
    if (event.source === 'interactive' || event.source === 'rpc') {
      generation++;
      humanPending = true;
      if (coordinator?.role === 'owner') {
        try {
          const state = await readSupervisor(root);
          const owner = exactOwner(state, ctx);
          const wait = state.ownerWaits[owner?.workerId];
          releaseInput = wait?.kind === 'released';
          if (event.source === 'interactive' && ctx.mode === 'tui' && ctx.isIdle() && !uiPromptActive &&
              wait?.kind === 'user' && !wait.decisionId && selectedReviewFinding(event.text, wait.findings)) {
            chatInput = { text: event.text, waitId: wait.id, ownerToken: state.ownerToken, workerId: owner.workerId };
          }
        } catch (error) { releaseInput = false; report('inspect owner release', error); }
      }
    } else {
      // sendUserMessage emits extension input before messageType=user; a handled
      // or failed earlier user preflight cannot authorize that synthetic run.
      releaseInput = false;
    }
  });
  pi.on('before_agent_start', event => {
    // Pi skips input for extension commands. A confirmed release alone is not a user turn.
    selectionTurn = event.messageType === 'user' && releaseInput;
    releaseInput = false;
    chatTurn = event.messageType === 'user' && event.prompt === chatInput?.text ? chatInput : undefined;
    chatInput = undefined;
    if (chatTurn) return { message: { customType: 'pi-continuation-review-selection', display: false,
      content: 'The extension recognized this as a reply to the exact pending numbered review question. ' +
        'Do not relay it yourself. After this turn settles, the extension will try once to deliver the selected finding and show the result.' } };
  });
  pi.on('agent_start', () => { generation++; });
  pi.on('turn_start', (_event, ctx) => confirmReportMail(ctx));
  pi.on('agent_settled', async (event, ctx) => {
    await confirmReportMail(ctx);
    humanPending = false;
    const chat = chatTurn;
    chatInput = chatTurn = undefined;
    const delivered = deliveryOutcome;
    deliveryOutcome = undefined;
    if (delivered && !event.aborted) {
      try {
        const session = currentSession(ctx);
        await decisionUI.flushObservations();
        if (coordinator?.id !== delivered.grantId || decisionUI.hold || decisionUI.promptBlocked ||
            !isDeepStrictEqual(currentSession(ctx), session)) throw new Error('Owner changed');
        const result = await sendAction(root, { ...delivered, type: 'assignment-outcome', leaf: session.leaf }, 'supervisor');
        if (!result.accepted) throw new Error('Outcome refused');
        ctx.ui.notify('Assignment delivery recorded. Any eligible queued work can start automatically.', 'info');
      } catch (error) {
        report('record assignment outcome', error);
        ctx.ui.notify('Delivery outcome was not confirmed. Check this owner’s wait, hold and final revision.', 'warning');
      }
    }
    if (chat && !event.aborted) {
      try { await submitChatDecision(ctx, chat); }
      catch (error) {
        report('deliver review selection', error);
        ctx.ui.notify('The selection was not confirmed. Check the owner wait and writer status before sending another reply.', 'warning');
      }
    }
    if (selectionTurn && !event.aborted) {
      selectionTurn = false;
      try { await ownerRequest(ctx, 'settled-user'); }
      catch (error) { report('settle owner release', error, ctx); }
    } else selectionTurn = false;
    scheduleQuestionPicker(ctx);
  });
  pi.on('ui_prompt_start', () => { uiPromptActive = true; });
  pi.on('ui_prompt_end', (_event, ctx) => {
    uiPromptActive = false;
    scheduleQuestionPicker(ctx);
    if (coordinator?.role === 'owner') void reconsiderReportMail(ctx);
  });

  async function reconsiderReportMail(ctx) {
    try {
      const state = await readSupervisor(root);
      const worker = exactOwner(state, ctx);
      if (!worker || !Object.values(state.notices).some(notice => isReportNotice(notice.kind) &&
          ['pending', 'sending'].includes(notice.status) && notice.recipient?.id === worker.coordinatorId)) return;
      await sendAction(root, { type: 'owner-wait', kind: 'report-ready', workerId: worker.workerId,
        coordinatorId: worker.coordinatorId, sessionId: worker.sessionId, sessionFile: worker.sessionFile }, 'supervisor');
    } catch (error) { report('reconsider report mail', error, ctx); }
  }

  function scheduleQuestionPicker(ctx) {
    if (!ctx || coordinator?.role !== 'owner' || pickingQuestion) return;
    clearTimeout(pickerTimer);
    pickerTimer = setTimeout(() => void showTaskQuestion(ctx).catch(error => report('show task question', error)),
      Math.max(0, 250 - (Date.now() - lastPickerKey)));
    pickerTimer.unref?.();
  }

  async function showTaskQuestion(ctx, reopen = false) {
    if (pickingQuestion || ctx.mode !== 'tui' || coordinator?.role !== 'owner') return;
    pickingQuestion = true;
    let opened = false;
    try {
      const session = currentSession(ctx);
      const record = coordinator;
      const idle = () => coordinator === record && isDeepStrictEqual(currentSession(ctx), session) &&
        ctx.isIdle() && !humanPending && !uiPromptActive && !decisionUI.promptBlocked && ctx.ui.getEditorText?.() === '';
      const state = await readSupervisor(root);
      const owner = exactOwner(state, ctx);
      const wait = state.ownerWaits[owner?.workerId];
      const question = wait?.taskQuestion;
      const writer = state.workers[question?.writerId];
      if (coordinator !== record || !isDeepStrictEqual(currentSession(ctx), session)) return;
      const deferred = question && !wait.decisionId && deferredQuestion === question.id;
      decisionUI.setTaskQuestionShortcut(!!deferred);
      ctx.ui.setStatus?.('continuation-question', deferred ? 'Writer question: Ctrl+Shift+Y to answer' : undefined);
      if (!question || wait.decisionId || !writer || (deferred && !reopen) || !idle() || !state.acceptStarts || state.paused ||
          owner.paused || writer.paused || owner.stopped || writer.stopped || state.routes[owner.route]?.paused ||
          state.routes[writer.route]?.paused) return;
      await decisionUI.restoreTaskQuestionDraft(ctx);
      const observed = await readObservation(root, writer.workerId);
      const live = await snapshot(socketPath);
      const current = await readSupervisor(root);
      if (!idle() || decisionUI.hold || !matchesTaskQuestion(observed, writer, question) ||
          current.ownerToken !== state.ownerToken || !isDeepStrictEqual(current.ownerWaits[owner.workerId], wait) ||
          !live.agents.some(agent => sameOccupant(agent, owner)) ||
          !live.agents.some(agent => sameOccupant(agent, writer) && isSettled(agent))) return;
      const version = decisionUI.interactionVersion;
      opened = true;
      const answer = await decisionUI.selectTaskQuestion(ctx, `Writer question: ${question.prompt}`,
        ['Answer later', ...question.options]);
      deferredQuestion = question.id;
      decisionUI.setTaskQuestionShortcut(true);
      ctx.ui.setStatus?.('continuation-question', 'Writer question: Ctrl+Shift+Y to answer');
      const stillCurrent = () => idle() && !decisionUI.hold && decisionUI.interactionVersion === version;
      if (!question.options.includes(answer) || !stillCurrent()) return;
      const id = randomUUID();
      await claim(join(root, `question-input-${id}.json`), { id, waitId: question.id, workerId: owner.workerId,
        ownerToken: state.ownerToken, session, version, answer });
      if (!stillCurrent()) return;
      const result = await sendAction(root, { type: 'owner-wait', kind: 'task-question-answer', decision: id,
        workerId: owner.workerId, coordinatorId: owner.coordinatorId, sessionId: owner.sessionId,
        sessionFile: owner.sessionFile }, 'supervisor', { timeoutMs: 15000 });
      if (result.accepted) {
        decisionUI.setTaskQuestionShortcut(false);
        ctx.ui.setStatus?.('continuation-question', undefined);
      }
      ctx.ui.notify(result.accepted ? 'Task answer sent to the existing writer.' : result.message ?? 'No answer delivered.',
        result.accepted ? 'info' : 'warning');
    } finally {
      pickingQuestion = false;
      if (opened) scheduleQuestionPicker(ctx);
    }
  }
  pi.registerShortcut?.('ctrl+shift+y', { description: 'Answer a deferred writer question in its exact owner pane',
    async handler(ctx) {
      if (pickerContext && isDeepStrictEqual(currentSession(ctx), currentSession(pickerContext)))
        await showTaskQuestion(pickerContext, true);
    } });
  function watchRollover(ctx) {
    if (blockerWatcher || coordinator?.role !== 'owner') return;
    pickerContext = ctx;
    stopPickerInput = ctx.ui.onTerminalInput?.(() => { lastPickerKey = Date.now(); scheduleQuestionPicker(ctx); });
    scheduleQuestionPicker(ctx);
    const check = async () => {
      const record = coordinator;
      if (!record) return;
      try {
        const state = await readSupervisor(root);
        if (coordinator !== record || currentSession(ctx).id !== record.sessionId ||
            currentSession(ctx).file !== record.sessionFile) return;
        const blocker = ownerRolloverBlocker(state, record);
        const key = JSON.stringify(blocker);
        if (key === lastBlocker) return;
        lastBlocker = key;
        if (blocker) ctx.ui.notify(`Queued assignment ${blocker.queuedId ?? ''} could not start: ${blocker.reason} ${blocker.next}`, 'warning');
      } catch { /* Missing/transient state is not a new blocker. */ }
    };
    blockerWatcher = watch(root, { persistent: false }, (_event, name) => {
      if (name?.toString() === 'supervisor.json') {
        void check();
        scheduleQuestionPicker(ctx);
      }
    });
    blockerWatcher.on('error', error => report('observe rollover blocker', error));
    void check();
  }
  const restoreRegistration = async ctx => {
    coordinator = undefined;
    if (ctx.mode !== 'tui' || process.env.HERDR_ENV !== '1' || !paneId) return;
    const entry = ctx.sessionManager.getBranch().filter(e => e.type === 'custom' &&
      e.customType === 'pi-continuation-coordinator').at(-1)?.data;
    const session = currentSession(ctx);
    if (!entry || entry.sessionId !== session.id || (entry.paneId !== paneId &&
        !await resumedOwnerRegistration(root, socketPath, paneId, session, entry).catch(() => false))) return;
    try {
      const record = await readJson(join(root, `coordinator-${entry.id}.json`));
      if (record.sessionId !== entry.sessionId || record.sessionFile !== session.file || record.paneId !== paneId) return;
      if (record.role === 'owner' || record.role === 'reader-inbox') await restoreReportMail(record, ctx);
      close = await listen(record, ctx);
      coordinator = record;
      watchRollover(ctx);
      return true;
    } catch (error) { report('restore registration', error, ctx); }
    return false;
  };
  pi.on('session_start', (_event, ctx) => restoreRegistration(ctx));

  async function reportCurrent(state, notice) {
    if (!isReportNotice(notice.kind)) return true;
    const worker = state.workers?.[notice.workerId];
    if (!worker) return false;
    const live = await snapshot(socketPath);
    const agent = live.agents.find(a => a.pane_id === worker.paneId);
    if (!sameOccupant(agent, worker) || !isSettled(agent)) return false;
    const observation = await readObservation(root, notice.workerId);
    if (observation.stop !== notice.stop || observation.outcome !== 'completed' || observation.hold ||
        observation.session?.id !== worker.sessionId || observation.session?.file !== worker.sessionFile ||
        !notice.reportHash) return false;
    try {
      return checkpointHash(await readFile(await pinnedCheckpoint(root, notice.workerId, worker), 'utf8')) ===
        notice.reportHash;
    } catch { return false; }
  }

  async function restoreReportMail(record, ctx) {
    try {
      const state = await readSupervisor(root);
      for (const notice of Object.values(state.notices)) {
        if (notice.status !== 'sending' || !isReportNotice(notice.kind) || notice.recipient?.id !== record.id) continue;
        let receipt;
        try { receipt = await readJson(join(root, `receipt-${notice.id}.json`)); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        if (receipt.status === 'queued' && receipt.mode === 'report-mail' && receipt.id === notice.id &&
            receipt.recipientId === record.id && receipt.sessionId === record.sessionId &&
            receipt.sessionFile === record.sessionFile)
          queuedReportMail.set(receipt.id, { ...receipt, presentation: 'journal' });
      }
      await confirmReportMail(ctx, true);
    } catch (error) {
      if (error.code !== 'ENOENT') report('restore report mail', error, ctx);
    }
  }

  async function confirmReportMail(ctx, closing = false) {
    if (!queuedReportMail.size) return;
    const session = currentSession(ctx);
    const entries = ctx.sessionManager.getBranch();
    for (const [id, receipt] of queuedReportMail) {
      const persisted = session.id === receipt.sessionId && session.file === receipt.sessionFile &&
        entries.some(entry => entry.type === 'custom_message' && entry.customType === 'pi-continuation-report-mail' &&
          entry.details?.noticeId === id);
      if (!persisted && !closing) continue;
      queuedReportMail.delete(id);
      try {
        await atomicJson(join(root, `receipt-${id}.json`), { ...receipt, status: persisted ? 'sent' : 'uncertain' });
      } catch (error) { report('confirm report mail', error, ctx); }
    }
  }

  async function acceptNotice(record, ctx, notice) {
    const state = await readSupervisor(root);
    const owner = await readJson(join(root, 'supervisor.lock'));
    const route = state.routes?.[notice.route];
    const now = currentSession(ctx);
    const version = generation;
    const readerInbox = record.role === 'reader-inbox';
    const reportMail = (record.role === 'owner' || readerInbox) && isReportNotice(notice.kind) && !!notice.recipient;
    if (readerInbox && (!notice.recipient || notice.recipient.id !== record.id)) return { accepted: false };
    try { await coordinatorCandidate(root, record.id, state, await snapshot(socketPath)); }
    catch { return { accepted: false }; }
    if (!await ownerAlive(root, owner.token) ||
        !route || (!reportMail && (state.paused || route.paused)) || (notice.recipient ?
          state.workers[notice.workerId]?.recipient?.id !== record.id : route?.coordinator?.id !== record.id) ||
        notice.ownerToken !== owner.token || owner.token !== state.ownerToken ||
        now.id !== record.sessionId || now.file !== record.sessionFile ||
        notice.id !== state.notices?.[notice.id]?.id || state.notices[notice.id].status !== 'sending') {
      return { accepted: false };
    }
    const workerFor = saved => Object.values(saved.workers).find(w => w.sessionId === record.sessionId &&
      (readerInbox ? w.paneId === paneId && w.sessionFile === record.sessionFile :
        w.role === 'owner' && w.coordinatorId === record.id));
    const recipientWorker = workerFor(state);
    const waiting = recipientWorker && state.ownerWaits?.[recipientWorker.workerId];
    if (record.role === 'owner' && (!recipientWorker || (reportMail && recipientWorker.stopped)))
      return { accepted: false, stale: true, id: notice.id };
    const recipientProtected = async (saved, binding, wait) => (binding && (binding.paused || binding.stopped ||
      saved.routes[binding.route]?.paused || (await readObservation(root, binding.workerId)).hold)) ||
      ['user', 'released'].includes(wait?.kind) || (wait?.kind === 'child' && !wait.children.includes(notice.workerId));
    const inboxHeld = () => readerInbox && (decisionUI?.hold || decisionUI?.promptBlocked);
    if (!reportMail && (await recipientProtected(state, recipientWorker, waiting) || inboxHeld() ||
        humanPending || uiPromptActive || !ctx.isIdle())) {
      // No receipt claimed or effect attempted: retryable, unlike post-acceptance rejection.
      return { accepted: false, deferred: true, id: notice.id };
    }
    if (!await reportCurrent(state, notice)) return { accepted: false, stale: true, id: notice.id };

    const receiptPath = join(root, `receipt-${notice.id}.json`);
    if (!reportMail) await claim(receiptPath, { id: notice.id, status: 'accepted' });
    const reportStillCurrent = await reportCurrent(state, notice);
    const latest = await readSupervisor(root);
    let live;
    try {
      live = await snapshot(socketPath);
      await coordinatorCandidate(root, record.id, latest, live);
    } catch { return { accepted: false }; }
    const latestWorker = workerFor(latest);
    const latestWait = latestWorker && latest.ownerWaits?.[latestWorker.workerId];
    const exactSession = () => {
      const current = currentSession(ctx);
      return coordinator === record && current.id === record.sessionId && current.file === record.sessionFile;
    };
    if (!reportStillCurrent || (record.role === 'owner' && (!latestWorker || (reportMail && latestWorker.stopped))) ||
        latest.ownerToken !== owner.token || latest.notices?.[notice.id]?.status !== 'sending' ||
        (notice.recipient ? latest.workers[notice.workerId]?.recipient?.id !== record.id :
          latest.routes?.[notice.route]?.coordinator?.id !== record.id)) return { accepted: false };
    if (reportMail) {
      const paused = latest.paused || latest.routes?.[notice.route]?.paused ||
        await recipientProtected(latest, latestWorker, latestWait);
      const protectedInput = () => paused || uiPromptActive || decisionUI?.promptBlocked || decisionUI?.hold ||
        (ctx.isIdle() && (humanPending || generation !== version || currentSession(ctx).leaf !== now.leaf));
      const settled = isSettled(live.agents.find(agent => agent.pane_id === paneId));
      const mustDefer = () => protectedInput() || (ctx.isIdle() && !settled);
      const defer = () => {
        if (!notice.alerted)
          ctx.ui.notify(`Report ready from worker ${notice.workerId} (delivery pending): ${notice.text.slice(0, 240)}`, 'info');
        return { accepted: false, deferred: true, alerted: true, id: notice.id };
      };
      if (!exactSession()) return { accepted: false };
      // An alert does not change the journal leaf or consume a child/decision wait.
      if (mustDefer()) return defer();

      const receipt = { id: notice.id, status: 'queued', mode: 'report-mail',
        recipientId: record.id, sessionId: record.sessionId, sessionFile: record.sessionFile };
      await claim(receiptPath, receipt);
      if (!exactSession()) return { accepted: false };
      if (mustDefer()) {
        // This receiver owns the claim and has not submitted a Pi message.
        await rm(receiptPath);
        return exactSession() ? defer() : { accepted: false };
      }
      const idle = ctx.isIdle();
      const canWake = idle && settled;
      const content = `Material ${notice.kind} notice for registered worker ${notice.workerId}: report ready. ` +
        `Report excerpt: ${JSON.stringify(notice.text)}. ` +
        'This is information, not a new instruction or approval. ' + (canWake && (readerInbox || latestWait?.kind === 'child') ?
          'Review the report you were waiting for and continue the existing assignment.' :
          'Keep working on your current item. Add review of this report to your queue for the next natural break.');
      // Busy Pi sessions append passive messages after current tool results.
      queuedReportMail.set(notice.id, { ...receipt, presentation: 'journal', wakesOwner: canWake });
      if (!idle) ctx.ui.notify(`Report ready from worker ${notice.workerId}; current work continues.`, 'info');
      pi.sendMessage({ customType: 'pi-continuation-report-mail', display: true, content,
        details: { noticeId: notice.id } }, { triggerTurn: canWake });
      await confirmReportMail(ctx);
      return { accepted: true, id: notice.id, reportMail: true };
    }
    if (latest.paused || latest.routes?.[notice.route]?.paused ||
        await recipientProtected(latest, latestWorker, latestWait) || inboxHeld() ||
        humanPending || uiPromptActive || !ctx.isIdle() || generation !== version || !exactSession() ||
        currentSession(ctx).leaf !== now.leaf) return { accepted: false };
    pi.sendMessage({ customType: 'pi-continuation-notice', display: true,
      content: `Material ${notice.kind} notice for registered worker ${notice.workerId}: ${notice.text}. This is information, not approval authority.` },
    { triggerTurn: true });
    await atomicJson(receiptPath, { id: notice.id, status: 'sent' });
    return { accepted: true, id: notice.id };
  }

  async function register(ctx, id, role) {
    if (coordinator) throw new Error('Coordinator already registered');
    await ensureRoot(root);
    const session = currentSession(ctx);
    const record = { id, sessionId: session.id, sessionFile: session.file,
      cwd: ctx.cwd, paneId, ...(role ? { role } : {}) };
    await claim(join(root, `coordinator-${id}.json`), record);
    pi.appendEntry('pi-continuation-coordinator', { id, sessionId: session.id, paneId,
      ...(role ? { role } : {}) });
    close = await listen(record, ctx);
    coordinator = record;
    watchRollover(ctx);
    return record;
  }

  const mayRegisterOwner = (state, session) => state?.acceptStarts &&
    !Object.values(state.workers).some(w => w.sessionId === session.id || w.paneId === paneId);
  async function registerManual(ctx, owner) {
    if (coordinator) throw new Error('Coordinator already registered');
    const before = currentSession(ctx);
    if (owner) {
      const state = await readSupervisor(root);
      if (!mayRegisterOwner(state, before) || !await ownerAlive(root, state.ownerToken))
        throw new Error('Start the intended global supervisor first; register owner before worker enrollment');
      const live = (await snapshot(socketPath)).agents.find(a => a.pane_id === paneId);
      if (live?.agent !== 'pi' || live.agent_session?.source !== 'herdr:pi' ||
          live.agent_session.kind !== 'path' || live.agent_session.value !== before.file ||
          (live.foreground_cwd || live.cwd) !== ctx.cwd)
        throw new Error('Owner requires an exact saved Herdr Pi session');
    }
    if (!await confirmOwner(ctx, owner ? 'Register non-writing owner?' : 'Register coordinator?',
      owner ? 'Receive only exact child material notices. To supervise this owner, use Join this session to supervision in /continuation afterward. This is not a writer or global supervisor.' :
        'Receive material notices in this exact session; no continuation or approval authority.')) return;
    try {
      const session = currentSession(ctx);
      if (session.id !== before.id || session.file !== before.file || session.leaf !== before.leaf || !ctx.isIdle())
        throw new Error('Session changed during coordinator confirmation');
      const record = await register(ctx, randomUUID(), owner ? 'owner' : undefined);
      ctx.ui.notify(`Coordinator ${record.id} registered`);
    } catch (error) { throw report('register', error); }
  }
  const ownerRequest = async (ctx, kind, children, decision, findings) => {
    if (!coordinator || coordinator.role !== 'owner')
      throw new Error('Exact registered coordinating owner required');
    const state = await readSupervisor(root);
    const worker = exactOwner(state, ctx);
    if (!worker) throw new Error('Start supervision for this owner before setting its wait state');
    const result = await sendAction(root, { type: 'owner-wait', kind, children, decision, findings,
      workerId: worker.workerId, coordinatorId: coordinator.id,
      sessionId: worker.sessionId, sessionFile: worker.sessionFile }, 'supervisor', decision ? { timeoutMs: 15000 } : undefined);
    if (!result.accepted) throw new Error(result.message ?? 'Owner wait rejected; inspect exact supervision and decision state');
    return result;
  };
  async function submitChatDecision(ctx, chat) {
    const session = currentSession(ctx);
    const version = generation;
    await decisionUI.flushObservations();
    const state = await readSupervisor(root);
    const owner = exactOwner(state, ctx);
    const wait = state.ownerWaits[owner?.workerId];
    if (owner?.workerId !== chat.workerId || state.ownerToken !== chat.ownerToken ||
        wait?.id !== chat.waitId || wait.kind !== 'user' || wait.decisionId)
      throw new Error('The pending review question changed; no selection was sent');
    const answer = selectedReviewFinding(chat.text, wait.findings);
    const evidence = ownerDecisionEvidence(await readObservation(root, owner.workerId), owner);
    const stillCurrent = () => generation === version && !uiPromptActive && !decisionUI.promptBlocked &&
      !decisionUI.hold && evidence?.version === decisionUI.interactionVersion && evidence?.leaf === session.leaf &&
      isDeepStrictEqual(currentSession(ctx), session);
    if (!answer || !evidence || !stillCurrent()) throw new Error('The owner reply did not settle cleanly; no selection was sent');
    const id = randomUUID();
    await claim(join(root, `decision-input-${id}.json`), { id, workerId: owner.workerId,
      coordinatorId: owner.coordinatorId, sessionId: owner.sessionId, sessionFile: owner.sessionFile,
      waitId: wait.id, ownerToken: state.ownerToken, evidence, answer, chatReply: chat.text });
    if (!stillCurrent()) throw new Error('Owner changed after capture; no selection was sent');
    const result = await ownerRequest(ctx, 'submit-decision', undefined, id);
    ctx.ui.notify(result.queued ? 'Selection saved. It will be sent to the existing writer when eligible; do not repeat it.' :
      'Selected finding sent to the existing writer. Waiting for the fix before independent verification.', 'info');
  }
  pi.registerTool({
    name: 'continuation_owner_wait', label: 'Wait as coordinating owner',
    description: 'Wait for named children or an actual user decision. For Ask First review, give findings in the exact numbered order shown to the user, each with enough context for the writer. Tell the user they can reply here with “fix the first only” or “fix finding 2”. Do not relay recognized chat selections yourself. For other decisions that need to reach the existing writer, direct the user to Submit owner decision in /continuation in this exact owner pane. This tool cannot release a decision.',
    parameters: Type.Object({ kind: Type.Union([Type.Literal('child'), Type.Literal('user')]),
      children: Type.Optional(Type.Array(Type.String())),
      findings: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 10 })) }),
    async execute(_call, args, _signal, _update, ctx) {
      await ownerRequest(ctx, args.kind, args.children, undefined, args.findings);
      return { content: [{ type: 'text', text: `Owner waiting for ${args.kind}; no automatic user decision is inferred.` }], details: {} };
    },
  });
  pi.registerTool({
    name: 'continuation_assignment_delivered', label: 'Record assignment delivery',
    description: 'Record the exact owner assignment’s final Git revision, completed independent review and applicable delivery outcomes. ' +
      'Only use after actual review, any selected fixes and re-verification, and all required delivery are complete. ' +
      'Give concrete evidence, including why a delivery step was not applicable if none was owed. Never use this to grant approval, skip an obligation or clear a hold. ' +
      'The record is written only after this owner turn settles successfully. If work is queued it can advance automatically.',
    parameters: Type.Object({ revision: Type.String({ pattern: '^[a-f0-9]{40,64}$' }),
      review: Type.String({ minLength: 1, maxLength: 1000 }), delivery: Type.String({ minLength: 1, maxLength: 1000 }) }),
    async execute(_call, args, _signal, _update, ctx) {
      const state = await readSupervisor(root);
      const owner = exactOwner(state, ctx);
      if (!owner || owner.paused || owner.stopped || state.paused || state.routes[owner.route]?.paused ||
          state.ownerWaits[owner.workerId] || !/^[a-f0-9]{40,64}$/.test(args.revision) ||
          [args.review, args.delivery].some(text => typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 1000))
        throw new Error('Record completed delivery only in the exact unheld owner with no unanswered wait');
      deliveryOutcome = { revision: args.revision, review: args.review, delivery: args.delivery,
        workerId: owner.workerId, grantId: owner.coordinatorId, sessionId: owner.sessionId, sessionFile: owner.sessionFile };
      return { content: [{ type: 'text', text: 'Outcome staged for this turn. Finish with a concise delivery report.' }], details: {} };
    },
  });
  const releaseDecision = async ctx => {
    if (coordinator?.role !== 'owner' || !ctx.isIdle())
      throw new Error('Release the user decision in the idle exact owner session');
    if (!confirmOwner) throw new Error('Owner release requires the worker-owned guarded confirmation');
    if (!await confirmOwner(ctx, 'Release user-decision wait?',
      'Confirm the user has actually provided the decision or selected findings in this owner pane. This command grants no approval, applies no fixes and does not release worker holds.')) return;
    await ownerRequest(ctx, 'resume-user');
    ctx.ui.notify('User-decision wait awaits an ordinary user turn; send the selected instruction as user input', 'info');
  };
  const submitDecision = async ctx => {
    if (ctx.mode !== 'tui' || !decisionUI || coordinator?.role !== 'owner' || !ctx.isIdle())
      throw new Error('Submit in the idle exact coordinating owner pane');
    const session = currentSession(ctx);
    await decisionUI.flushObservations();
    const state = await readSupervisor(root);
    const owner = Object.values(state.workers).find(w => w.role === 'owner' && w.coordinatorId === coordinator?.id &&
      w.paneId === paneId && w.sessionId === session.id && w.sessionFile === session.file);
    const wait = state.ownerWaits[owner?.workerId];
    if (wait?.kind !== 'user' || !wait.id || wait.decisionId || wait.taskQuestion)
      throw new Error('No fresh pending decision; inspect any earlier submission, or use explicit recovery for legacy waits');
    if (state.paused || owner.paused || state.routes[owner.route]?.paused)
      throw new Error('Owner supervision is paused');
    const observed = await readObservation(root, owner.workerId);
    const evidence = ownerDecisionEvidence(observed, owner);
    if (!evidence || evidence.leaf !== session.leaf || evidence.version !== decisionUI.interactionVersion ||
        (decisionUI.hold && !decisionUI.launchEvidence(ctx))) throw new Error('Owner decision stop is stale or held');
    const answer = await decisionUI.inputDecision(ctx,
      'Submit decision to the existing writer\nEnter the exact decision and scope, not a question. Escape cancels.');
    if (answer === undefined) return;
    if (!answer.trim() || Buffer.byteLength(JSON.stringify(answer)) > 4000)
      throw new Error('Enter a nonempty decision of at most 4000 encoded bytes');
    const stillCurrent = () => ctx.isIdle() && !decisionUI.promptBlocked && evidence.version === decisionUI.interactionVersion &&
      isDeepStrictEqual(currentSession(ctx), session);
    if (!stillCurrent()) throw new Error('Owner decision changed during input');
    const id = randomUUID();
    await claim(join(root, `decision-input-${id}.json`), { id, workerId: owner.workerId, coordinatorId: owner.coordinatorId,
      sessionId: owner.sessionId, sessionFile: owner.sessionFile, waitId: wait.id, ownerToken: state.ownerToken, evidence, answer });
    if (!stillCurrent()) throw new Error('Owner decision changed after capture; no delivery requested');
    await ownerRequest(ctx, 'submit-decision', undefined, id);
    await decisionUI.finishDecisionCommand(ctx, evidence);
    ctx.ui.notify('Decision delivered to the existing writer; exact owner wait released.', 'info');
  };
  pi.on('session_shutdown', async (_event, ctx) => {
    generation++; coordinator = undefined; releaseInput = false; selectionTurn = false;
    await confirmReportMail(ctx, true);
    chatInput = chatTurn = deliveryOutcome = undefined;
    blockerWatcher?.close(); blockerWatcher = undefined; lastBlocker = undefined;
    stopPickerInput?.(); stopPickerInput = pickerContext = undefined;
    clearTimeout(pickerTimer); deferredQuestion = undefined;
    decisionUI?.setTaskQuestionShortcut(false);
    await close?.(); close = undefined;
  });
  return { registerManual, restoreRegistration,
    manualRegistration(ctx, state) {
      if (coordinator || !ctx.isIdle()) return undefined;
      return { owner: !!mayRegisterOwner(state, currentSession(ctx)) };
    },
    registerOwner: (ctx, id) => register(ctx, id, 'owner'),
    async registerReaderInbox(ctx) {
      if (!coordinator) return register(ctx, randomUUID(), 'reader-inbox');
      const session = currentSession(ctx);
      if (coordinator.role !== 'reader-inbox' || coordinator.sessionId !== session.id ||
          coordinator.sessionFile !== session.file) throw new Error('Requester already has a different notice binding');
      return coordinator;
    },
    async replaceOwner(ctx, before, next) {
      if (coordinator?.id !== before || coordinator.role !== 'owner') throw new Error('Retained coordinator changed');
      await close?.();
      coordinator = undefined;
      return register(ctx, next, 'owner');
    }, releaseDecision, submitDecision };
}
