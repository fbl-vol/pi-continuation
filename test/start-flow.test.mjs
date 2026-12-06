import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile, readdir, rm, mkdir } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { startFixture } from './fixtures/start-flow.mjs';
import { atomicJson, readJson } from '../src/store.mjs';
import { ownerServer, sendAction } from '../src/ipc.mjs';
import { managedCheckpointText } from '../src/checkpoint.mjs';
import { checkpointHash } from '../src/policy.mjs';

const start = async f => {
  await f.supervisorCommand('start');
  await f.workerStart();
  assert.ok(f.workerId(), JSON.stringify(f.worker.notifications));
  assert.ok((await f.state()).workers[f.workerId()], JSON.stringify(f.worker.notifications));
};

async function turn(f, text, reply, { aborted = false, stopReason = 'stop' } = {}) {
  f.worker.raw(text);
  await f.worker.emit('input', { source: 'interactive', text });
  f.worker.user(text);
  await f.worker.emit('agent_start');
  f.worker.assistant(reply, stopReason);
  await f.worker.emit('agent_settled', { aborted });
}

const disposition = async (f, action, evidence) => {
  const observation = await f.observation();
  const state = await f.state();
  const checkpoint = await readFile(state.workers[f.workerId()].checkpoint, 'utf8');
  return f.supervisor.dispose({ workerId: f.workerId(), stop: observation.stop, action,
    evidence, reportHash: checkpointHash(checkpoint) });
};

async function waitForReturn(f) {
  await f.worker.emit('agent_settled', { aborted: true });
  f.worker.ctx.isIdle = () => false;
  await f.worker.emit('agent_start');
  await f.workerStart();
  assert.ok(f.worker.continuation.captureStartCancellation(f.worker.ctx));
}

test('P1/P3 reload restores the exact worker after a v0.7.21 join failure left a stale parked report', async t => {
  const f = await startFixture(t);
  await start(f);
  const id = f.workerId();
  const binding = (await f.state()).workers[id];
  const marker = f.worker.entries.find(e => e.customType === 'pi-continuation-worker');
  delete marker.data.stateRoot; // v0.7.21 did not include this field.
  f.worker.raw('/reload');
  await f.worker.continuation.flushObservations();
  const typing = await f.observation();
  assert.equal(typing.holdReason, 'typing');
  assert.ok(typing.parkedReport);
  const path = join(f.root, `observation-${id}.json`);
  // Old join failure advanced the version but left the parked typing evidence.
  const retained = { ...typing, holdReason: 'restored', version: typing.version + 1, commandReport: undefined };
  await atomicJson(path, retained);

  await f.worker.emit('session_shutdown', { reason: 'reload' });
  await f.worker.emit('session_start', { reason: 'reload' });
  assert.equal(f.worker.continuation.registered, true, JSON.stringify(f.worker.notifications));
  assert.equal(f.worker.continuation.hold, true, 'unknown local holds stay held');
  assert.deepEqual((await f.state()).workers[id], binding);
  assert.equal(f.worker.entries.filter(e => e.customType === 'pi-continuation-worker').length, 1);
  assert.ok(!f.worker.notifications.some(([message]) => /restore (observation|registration) failed/.test(message)));
  assert.deepEqual(f.worker.messages, []);
});

test('P1/P3 a lost reply after join commit preserves the user typing fence without another join', async t => {
  let requests = 0;
  const f = await startFixture(t, {
    startOwnerServer: (root, token, handler) => ownerServer(root, token, async request => {
      if (request.type !== 'worker-start') return handler(request);
      requests++;
      const joined = await handler(request);
      assert.equal(joined.accepted, true);
      f.worker.raw('/reload');
      await f.worker.continuation.flushObservations();
      return undefined; // Drop the reply after the commit on the actual IPC path.
    }),
  });
  await start(f);
  const id = f.workerId();
  const record = await readJson(join(f.root, `worker-${id}.json`));
  assert.equal((await f.state()).workers[id].lastStartNonce, record.start.nonce);
  assert.equal(requests, 1);
  assert.equal((await f.observation()).holdReason, 'typing');
  assert.ok(f.worker.notifications.some(([message]) => message.startsWith('Worker supervision started;')));
  assert.ok(!f.worker.notifications.some(([message]) => /start worker failed/.test(message)));
});

test('P1/P3 a manual join reconciles a commit after its deadline without replay', async t => {
  let requests = 0;
  let release;
  let joining;
  const gate = new Promise(resolve => { release = resolve; });
  const f = await startFixture(t, {
    startOwnerServer: (root, token, handler) => ownerServer(root, token, async request => {
      if (request.type !== 'worker-start') return handler(request);
      requests++;
      joining = gate.then(() => handler(request));
      return joining;
    }),
  });
  try {
    await f.supervisorCommand('start');
    const began = performance.now();
    await f.workerStart();
    assert.ok(performance.now() - began >= 14_500, 'manual join uses its own IPC deadline');
    const id = f.workerId();
    const record = await readJson(join(f.root, `worker-${id}.json`));
    assert.equal((await f.observation()).pendingJoin, record.start.nonce);
    assert.equal((await f.observation()).hold, true);
    assert.equal((await f.state()).workers[id], undefined);

    await f.worker.emit('session_shutdown', { reason: 'reload' });
    await f.worker.emit('session_start', { reason: 'reload' });
    release();
    assert.equal((await joining).accepted, true);
    const deadline = performance.now() + 5000;
    while ((await f.observation()).hold && performance.now() < deadline) await delay(20);
    assert.equal((await f.observation()).hold, false);
    assert.equal((await f.observation()).pendingJoin, undefined);
    assert.equal((await f.state()).workers[id].lastStartNonce, record.start.nonce);
    assert.equal(requests, 1);
    assert.deepEqual(f.worker.messages, []);
  } finally { release(); await joining; }
});

for (const scenario of ['settled', 'paused', 'replaced']) test(`P2/P4/P5 the coordinator waits for its existing readers (${scenario})`, async t => {
  const paused = scenario === 'paused';
  const f = await startFixture(t);
  let stream;
  let subscriptions;
  f.onRequest((request, socket) => {
    if (request.method === 'events.subscribe') {
      stream = socket;
      subscriptions = request.params.subscriptions;
    }
  });
  await start(f);
  const id = f.workerId();
  const report = await f.observation();
  const decision = { workerId: id, stop: report.stop, evidence: 'Stage one produced the artifact.' };
  const readers = ['w:p2', 'w:p3'];
  for (const pane of readers) {
    f.agents.push({ ...f.agents[0], pane_id: pane, terminal_id: `terminal-${pane}`, agent_status: 'working',
      agent_session: { source: 'herdr:pi', agent: 'pi', kind: 'path', value: join(f.root, `${pane.at(-1)}.jsonl`) } });
  }
  const wait = await f.supervisor.dispose({ ...decision, action: 'wait-for-readers', readers });
  assert.match(wait.content[0].text, /Waiting for the observed readers/);
  assert.match((await f.supervisor.dispose({ ...decision, action: 'resume' })).content[0].text, /readers are still working/);
  assert.equal((await f.state()).workers[id].paused, false);
  assert.equal((await f.state()).handled[id], undefined);
  assert.deepEqual(Object.keys((await f.state()).workers), [id], 'readers are not enrolled');
  assert.deepEqual(f.worker.messages, []);

  await f.supervisor.emit('session_shutdown');
  await f.supervisorCommand('start');
  assert.ok(readers.every(pane => subscriptions.some(s => s.type === 'pane.agent_status_changed' && s.pane_id === pane)));
  f.supervisor.ctx.isIdle = () => true;
  const wake = Promise.withResolvers();
  const send = f.supervisor.pi.sendMessage;
  f.supervisor.pi.sendMessage = (...args) => { send(...args); wake.resolve(args[0]); };
  const event = () => stream.write(JSON.stringify({ event: { type: 'pane.agent_status_changed', pane_id: readers[0] } }) + '\n');
  if (paused) await f.supervisorCommand(`pause worker ${id}`);
  event(); // No additional native work while both exact readers are busy.
  assert.equal(await Promise.race([wake.promise.then(() => 'woke'), delay(50, 'waiting')]), 'waiting');
  if (scenario === 'replaced') f.agents[1].agent_session.value = join(f.root, 'replacement.jsonl');
  else {
    f.agents[1].agent_status = 'idle';
    f.agents[1].completion_seq++;
  }
  event();
  if (paused) {
    assert.equal(await Promise.race([wake.promise.then(() => 'woke'), delay(50, 'waiting')]), 'waiting');
    assert.equal((await f.state()).workers[id].paused, true, 'reader events do not lift an independent pause');
    await f.supervisorCommand(`activate worker ${id}`);
  }
  const attention = await wake.promise;
  const reports = JSON.parse(attention.content.split('\n\n').at(-1));
  assert.deepEqual(reports[0].readerUpdates, [{ paneId: readers[0],
    status: scenario === 'replaced' ? 'session unavailable or replaced' : 'idle; check for a result' }]);
  assert.match(attention.content, new RegExp(report.stop));
  assert.match((await f.supervisor.dispose({ ...decision, action: 'resume' })).content[0].text, /Continuation delivered/);
  assert.equal(f.worker.messages.length, 1);
  assert.equal((await f.state()).repair[id].readers, undefined);
  assert.doesNotMatch((await f.supervisor.dispose({ ...decision, action: 'resume' })).content[0].text, /Continuation delivered/);
  assert.equal(f.worker.messages.length, 1);
});

test('P3 a busy Return confirms up front and waits for settlement without confirming again', { timeout: 5000 }, async t => {
  const f = await startFixture(t);
  await start(f);
  const before = (await f.state()).workers[f.workerId()].lastStartNonce;
  await waitForReturn(f);
  await f.workerStart(); // Repeated selection must not enqueue a second Return.
  assert.equal(f.worker.confirmations.filter(([title]) => title === 'Return worker to supervision?').length, 1);
  assert.equal((await f.state()).workers[f.workerId()].lastStartNonce, before);
  assert.equal((await f.observation()).hold, true);

  const joined = Promise.withResolvers();
  const notify = f.worker.ctx.ui.notify;
  f.worker.ctx.ui.notify = (message, level) => {
    notify(message, level);
    if (message.startsWith('Worker supervision started;')) joined.resolve();
  };
  f.worker.confirm(() => assert.fail('Return was already confirmed'));
  f.worker.assistant('A settled fixture turn.');
  f.worker.ctx.isIdle = () => true;
  await f.worker.emit('agent_settled', { aborted: false });
  await joined.promise;
  await f.worker.emit('ui_prompt_end');
  await setImmediate();
  assert.equal(f.worker.continuation.captureStartCancellation(f.worker.ctx), undefined);
  assert.equal(f.worker.confirmations.filter(([title]) => title === 'Return worker to supervision?').length, 1);
  const state = await f.state();
  assert.deepEqual(Object.keys(state.workers), [f.workerId()]);
  assert.notEqual(state.workers[f.workerId()].lastStartNonce, before);
  assert.equal((await f.observation()).hold, false);
  assert.deepEqual(f.worker.messages, []);
});

test('P3 a busy first Join confirms up front but does not enroll until settlement', { timeout: 5000 }, async t => {
  const f = await startFixture(t);
  await f.supervisorCommand('start');
  f.worker.ctx.isIdle = () => false;
  await f.workerStart();
  assert.deepEqual(f.worker.confirmations.map(([title]) => title), ['Start worker supervision?']);
  assert.deepEqual((await f.state()).workers, {});

  const joined = Promise.withResolvers();
  f.worker.ctx.ui.notify = message => {
    if (message.startsWith('Worker supervision started;')) joined.resolve();
  };
  f.worker.confirm(() => assert.fail('Join was already confirmed'));
  f.worker.ctx.isIdle = () => true;
  await f.worker.emit('agent_settled');
  await joined.promise;
  assert.deepEqual(Object.keys((await f.state()).workers), [f.workerId()]);
  assert.deepEqual(f.worker.messages, []);
});

for (const action of ['Join', 'Return']) {
  test(`P3 ${action} still proceeds when Pi settles before the user confirms`, { timeout: 5000 }, async t => {
    const f = await startFixture(t);
    if (action === 'Return') {
      await start(f);
      await f.worker.emit('agent_settled', { aborted: true });
    } else await f.supervisorCommand('start');
    const before = (await f.state()).workers[f.workerId()]?.lastStartNonce;
    const opened = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const joined = Promise.withResolvers();
    f.worker.ctx.ui.notify = message => {
      if (message.startsWith('Worker supervision started;')) joined.resolve();
    };
    f.worker.confirm(() => { opened.resolve(); return answer.promise; });
    f.worker.ctx.isIdle = () => false;
    await f.worker.emit('agent_start');
    const request = f.workerStart();
    await opened.promise;
    f.worker.assistant('A settled fixture turn.');
    f.worker.ctx.isIdle = () => true;
    await f.worker.emit('agent_settled');
    assert.equal((await f.state()).workers[f.workerId()]?.lastStartNonce, before);

    answer.resolve(true);
    await request;
    await joined.promise; // No more readiness events or user input.
    const { workers } = await f.state();
    assert.deepEqual(Object.keys(workers), [f.workerId()]);
    assert.notEqual(workers[f.workerId()].lastStartNonce, before);
    assert.equal(f.worker.confirmations.length, action === 'Return' ? 2 : 1);
  });
}

test('P3 a separate prompt after upfront Return confirmation cannot be cleared when the turn settles', async t => {
  const f = await startFixture(t);
  await start(f);
  const id = f.workerId();
  const binding = (await f.state()).workers[id];
  await waitForReturn(f);
  f.worker.confirm(false);
  assert.equal(await f.worker.ctx.ui.confirm('Unrelated fixture permission?', 'The human declined.'), false);
  await f.worker.emit('ui_prompt_end');
  f.worker.assistant('A settled fixture turn.');
  f.worker.ctx.isIdle = () => true;
  await f.worker.emit('agent_settled');
  await setImmediate();
  assert.equal(f.worker.continuation.captureStartCancellation(f.worker.ctx), undefined);
  assert.deepEqual((await f.state()).workers[id], binding);
  assert.equal((await f.observation()).holdReason, 'prompt');
  assert.deepEqual(f.worker.messages, []);
});

for (const end of ['cancel', 'replace', 'interrupt']) {
  test(`P3/P7 ${end} discards a confirmed pending Return without a new start`, async t => {
    const f = await startFixture(t);
    await start(f);
    const id = f.workerId();
    const before = (await f.state()).workers[id];
    await waitForReturn(f);
    const original = f.worker;
    const settle = async () => {
      original.ctx.isIdle = () => true;
      await original.emit('agent_settled', { aborted: false });
    };
    if (end === 'cancel') {
      original.select(async (_title, choices) => {
        assert.ok(choices.includes('Cancel pending Start/Return'));
        await settle(); // Pi becomes idle while the cancellation menu is open.
        await setImmediate();
        return 'Cancel pending Start/Return';
      });
      await original.command('continuation', '');
    } else if (end === 'replace') {
      await f.replaceWorker();
      await settle();
    } else {
      original.ctx.isIdle = () => true;
      await original.emit('agent_settled', { aborted: true });
    }
    await setImmediate();
    assert.equal(original.continuation.captureStartCancellation(original.ctx), undefined);
    assert.equal(original.confirmations.length, 2, 'initial join and upfront Return only');
    const state = await f.state();
    assert.deepEqual(Object.keys(state.workers), [id]);
    assert.deepEqual(state.workers[id], before);
  });
}

test('P7 a lost reply after a sent continuation is counted once without pausing or resending', async t => {
  let action, beforeResult, requests = 0;
  const f = await startFixture(t, {
    async sendWorkerAction(root, intent) {
      action = intent;
      beforeResult = await readJson(join(root, 'supervisor.json'));
      requests++;
      assert.deepEqual(await sendAction(root, intent), { accepted: true, id: intent.id });
      throw new Error('Synthetic lost IPC response after the real receiver sent');
    },
  });
  await start(f);
  const evidence = 'Stage one verified; stage two remains approved.';
  await turn(f, 'Work on the approved stages.', evidence);
  await disposition(f, 'resume', evidence);
  const id = f.workerId();
  const state = await f.state();
  assert.deepEqual(await readJson(join(f.root, `receipt-${action.id}.json`)), { id: action.id, status: 'sent' });
  assert.equal(state.inflight[id], undefined);
  assert.equal(state.workers[id].paused, false);
  assert.equal(state.resumed[id], action.stop);
  assert.equal(state.budgets[id].count, 1);
  await f.supervisor.emit('session_shutdown');
  beforeResult.routes.w.paused = true;
  await atomicJson(join(f.root, 'supervisor.json'), beforeResult);
  await f.supervisorCommand('start');
  const recovered = await f.state();
  assert.equal(recovered.inflight[id], undefined);
  assert.equal(recovered.resumed[id], action.stop);
  assert.deepEqual(recovered.budgets[id], state.budgets[id]);
  assert.equal(recovered.workers[id].paused, false);
  assert.equal(recovered.routes.w.paused, true);
  await disposition(f, 'resume', evidence);
  assert.equal(requests, 1);
  assert.equal(f.worker.messages.length, 1);
});

for (const independentPause of [false, true]) {
  test(`P7 late sent receipt after the ambiguity pause preserves only independent pauses (${independentPause})`, async t => {
    let action, receiptPath, sent, requests = 0;
    const f = await startFixture(t, {
      async sendWorkerAction(root, intent) {
        action = intent;
        requests++;
        assert.deepEqual(await sendAction(root, intent), { accepted: true, id: intent.id });
        receiptPath = join(root, `receipt-${intent.id}.json`);
        sent = await readJson(receiptPath);
        await rm(receiptPath); // Make the real receiver's result unavailable to this one read.
        throw new Error('Synthetic lost response while the sent receipt is not readable');
      },
    });
    await start(f);
    const evidence = 'Stage one verified; stage two remains approved.';
    await turn(f, 'Work on the approved stages.', evidence);
    assert.match((await disposition(f, 'resume', evidence)).content[0].text, /Ambiguous delivery/);
    const id = f.workerId();
    const ambiguous = await f.state();
    assert.equal(ambiguous.inflight[id].id, action.id);
    assert.equal(ambiguous.workers[id].paused, true);
    if (independentPause) await f.supervisorCommand(`pause worker ${id}`);
    await atomicJson(receiptPath, sent);
    await f.supervisor.emit('session_shutdown');
    await f.supervisorCommand('start');
    const recovered = await f.state();
    assert.equal(recovered.inflight[id], undefined);
    assert.equal(recovered.resumed[id], action.stop);
    assert.equal(recovered.budgets[id].count, 1);
    assert.equal(recovered.workers[id].paused, independentPause);
    await disposition(f, 'resume', evidence);
    assert.equal(requests, 1);
    assert.equal(f.worker.messages.length, 1);
  });
}

for (const receipt of ['missing', 'accepted', 'mismatched sent']) {
  test(`P7 ${receipt} receipt leaves the ordinary continuation held across restart`, { timeout: 5000 }, async t => {
    let action, requests = 0;
    const f = await startFixture(t, {
      async sendWorkerAction(root, intent) {
        action = intent;
        requests++;
        if (receipt !== 'missing') await atomicJson(join(root, `receipt-${intent.id}.json`),
          receipt === 'accepted' ? { id: intent.id, status: 'accepted' } : { id: f.worker.id, status: 'sent' });
        throw new Error('Synthetic lost response with no matching sent receipt');
      },
    });
    await start(f);
    const evidence = 'Stage one verified; stage two remains approved.';
    await turn(f, 'Work on the approved stages.', evidence);
    assert.match((await disposition(f, 'resume', evidence)).content[0].text, /Ambiguous delivery/);
    await f.supervisor.emit('session_shutdown');
    await f.supervisorCommand('start');
    const state = await f.state(), id = f.workerId();
    assert.equal(state.inflight[id].id, action.id);
    assert.equal(state.workers[id].paused, true);
    assert.equal(state.resumed[id], undefined);
    assert.equal(state.budgets[id], undefined);
    await disposition(f, 'resume', evidence);
    if (receipt === 'missing') {
      await waitForReturn(f);
      const refused = Promise.withResolvers();
      const notify = f.worker.ctx.ui.notify;
      f.worker.ctx.ui.notify = (message, level) => {
        notify(message, level);
        if (/delivery requires inspection/.test(message)) refused.resolve();
      };
      f.worker.assistant('A later settled turn does not resolve a lost receipt.');
      f.worker.ctx.isIdle = () => true;
      await f.worker.emit('agent_settled', { aborted: false });
      await refused.promise;
      const afterReturn = await f.state();
      assert.deepEqual(afterReturn.inflight[id], state.inflight[id]);
      assert.deepEqual(afterReturn.workers[id], state.workers[id]);
      assert.equal((await f.observation()).hold, true);
    }
    assert.equal(requests, 1);
    assert.deepEqual(f.worker.messages, []);
  });
}

test('blank start sends no task and the first ordinary task persists its journal before one-use continuation', { timeout: 10000 }, async t => {
  const f = await startFixture(t, { blank: true, lazyJournalDirectory: true });
  await assert.rejects(access(dirname(f.worker.file)), { code: 'ENOENT' });
  await start(f);
  await access(dirname(f.worker.file));
  await assert.rejects(access(f.worker.file), { code: 'ENOENT' });
  const state = await f.state(), binding = state.workers[f.workerId()];
  assert.equal(state.paused, false);
  assert.equal(state.acceptStarts, true);
  assert.equal(state.routes.w.paused, false);
  assert.equal(binding.paused, false);
  assert.equal(binding.pendingSession, f.worker.file);
  assert.equal(binding.paneId, 'w:p1');
  assert.equal(binding.sessionId, f.worker.id);
  const record = await readJson(join(f.root, `worker-${f.workerId()}.json`));
  assert.equal(record.managedInput, true);
  assert.equal(record.managedCheckpoint, true);
  assert.match(await readFile(binding.checkpoint, 'utf8'), /No task or result evidence yet/);
  assert.equal((await f.observation()).stop, null);
  assert.equal(f.worker.messages.length, 0);
  assert.equal(f.supervisor.confirmations.length, 1);
  assert.equal(f.worker.confirmations.length, 1);

  const evidence = 'First approved stage produced its artifact; the final approved stage remains.';
  await turn(f, 'Complete both approved stages.', evidence);
  await access(f.worker.file);
  assert.match((await disposition(f, 'resume', evidence)).content[0].text, /Continuation delivered/);
  assert.equal((await f.state()).workers[f.workerId()].pendingSession, undefined);
  assert.equal(f.worker.messages.length, 1);
  assert.match((await disposition(f, 'resume', evidence)).content[0].text, /already delivered/);
  assert.equal(f.worker.messages.length, 1);

  // Pending enrollment is one-way: a missing established journal is not blank.
  await rm(f.worker.file);
  assert.match((await disposition(f, 'resume', evidence)).content[0].text, /Paused/);
  assert.equal((await f.state()).workers[f.workerId()].paused, true);
  await f.workerStart();
  assert.equal((await f.state()).workers[f.workerId()].paused, true);
  assert.equal(f.worker.messages.length, 1);
});

test('the management Join action uses confirmed managed start', { timeout: 10000 }, async t => {
    const f = await startFixture(t, { blank: true });
    await f.supervisorCommand('start');
    f.worker.select((_title, choices) => {
      assert.ok(choices.includes('Join this session to supervision'));
      return 'Join this session to supervision';
    });
    f.worker.confirm(false);
    await f.worker.command('continuation', '');
    assert.equal(f.worker.confirmations[0][0], 'Start worker supervision?');
    assert.equal(f.workerId(), undefined);
    assert.deepEqual((await f.state()).workers, {});
    assert.equal((await readdir(f.root)).some(name => /^worker-.*\.json$/.test(name)), false);

    f.worker.confirm(true);
    await f.worker.command('continuation', '');
    const binding = (await f.state()).workers[f.workerId()];
    assert.ok(binding, JSON.stringify(f.worker.notifications));
    assert.equal(binding.sessionId, f.worker.id);
    assert.equal(binding.paused, false);
    const record = await readJson(join(f.root, `worker-${f.workerId()}.json`));
    assert.equal(record.managedCheckpoint, true);
    assert.notEqual(binding.checkpoint, f.root);
    assert.equal(f.worker.messages.length, 0);
    await assert.rejects(access(f.worker.file), { code: 'ENOENT' });
  });

for (const initialTask of [false, true]) test(`advanced registration rejects directory checkpoints before confirmation (initial task: ${initialTask})`,
  { timeout: 10000 }, async t => {
    const f = await startFixture(t);
    f.worker.select((title, choices) => {
      const action = title === 'Register this exact session paused'
        ? initialTask ? 'Send an initial task' : 'Observe only' : 'Register with an existing checkpoint';
      assert.ok(choices.includes(action));
      return action;
    });
    f.worker.answer(title => title.includes('checkpoint') ? f.root : 'Approved task');
    await f.worker.command('continuation', '');
    assert.equal(f.worker.confirmations.length, 0);
    assert.equal(f.workerId(), undefined);
    assert.equal((await readdir(f.root)).some(name => /^(worker|ready|observation)-/.test(name)), false);
    assert.ok(f.worker.notifications.some(([text]) => /checkpoint.*file/i.test(text)));
    assert.equal(f.worker.messages.length, 0);
  });

test('an existing conversation whose journal disappears during registration is not enrolled as blank', { timeout: 10000 }, async t => {
  const f = await startFixture(t);
  const append = f.worker.pi.appendEntry;
  f.worker.pi.appendEntry = (...args) => {
    append(...args);
    rmSync(f.worker.file);
  };
  await f.supervisorCommand('start');
  await f.workerStart();
  assert.deepEqual((await f.state()).workers, {});
  assert.equal((await f.observation()).hold, true);
  assert.equal(f.worker.messages.length, 0);
  assert.ok(f.supervisor.notifications.some(([text]) => text.includes('OWNERSHIP_FENCE')));
});

test('ordinary submitted tasks remain supervised and reach one-use native continuation', { timeout: 10000 }, async t => {
  const f = await startFixture(t);
  await start(f);
  const initialStop = (await f.observation()).stop;
  await turn(f, 'Also complete the approved follow-up.', 'A concrete follow-up artifact was produced; the final approved step remains.');
  const observation = await f.observation();
  assert.equal(observation.hold, false);
  assert.equal(observation.outcome, 'completed');
  assert.notEqual(observation.stop, initialStop);
  assert.equal((await f.state()).workers[f.workerId()].paused, false);
  const evidence = 'A concrete follow-up artifact was produced; the final approved step remains.';
  assert.match((await disposition(f, 'resume', evidence)).content[0].text, /Continuation delivered/);
  assert.equal(f.worker.messages.length, 1);
  assert.match((await disposition(f, 'resume', evidence)).content[0].text, /already delivered/);
  assert.equal(f.worker.messages.length, 1);
  const state = await f.state();
  assert.equal(state.resumed[f.workerId()], observation.stop);
  assert.equal(state.budgets[f.workerId()].count, 1);
});

test('an input consumed before agent startup never re-exposes the previous stop', { timeout: 10000 }, async t => {
  const f = await startFixture(t);
  await start(f);
  const previous = await f.observation();
  f.worker.raw('handled elsewhere');
  await f.worker.emit('input', { source: 'interactive', text: 'handled elsewhere' });
  const observation = await f.observation();
  assert.equal(observation.stop, null);
  assert.equal(observation.hold, false);
  const response = await f.supervisor.dispose({ workerId: f.workerId(), stop: previous.stop,
    action: 'resume', evidence: previous.finalReply });
  assert.doesNotMatch(response.content[0].text, /^Continuation delivered$/);
  assert.equal(f.worker.messages.length, 0);
  assert.deepEqual((await f.state()).resumed, {});
});

test('growing managed history and repeated start cannot reset the two-nudge bound without new result evidence',
  { timeout: 10000 }, async t => {
    const f = await startFixture(t);
    await start(f);
    const evidence = 'Stage one produced the artifact. Stage two remains approved and unfinished.';
    assert.match((await disposition(f, 'resume', evidence)).content[0].text, /Continuation delivered/);
    await f.workerStart(); // Same report is still delivered, not a new opportunity.
    assert.match((await disposition(f, 'resume', evidence)).content[0].text, /already delivered/);
    await turn(f, 'Keep the existing approved scope.', evidence);
    assert.match((await disposition(f, 'resume', evidence)).content[0].text, /Continuation delivered/);
    await turn(f, 'The scope is unchanged.', evidence);
    assert.match((await disposition(f, 'resume', evidence)).content[0].text, /Two nudges/);
    assert.equal((await f.state()).budgets[f.workerId()].count, 2);
    assert.equal((await f.state()).workers[f.workerId()].paused, true);
    assert.equal(f.worker.messages.length, 2);
  });

test('Escape is sticky across normal text; confirmed start reassesses the same fresh report without resetting history',
  { timeout: 10000 }, async t => {
    const f = await startFixture(t);
    await start(f);
    f.worker.raw('\u001b');
    await turn(f, 'Here is more task context.', 'The concrete artifact is complete; approved follow-up remains.');
    const held = await f.observation();
    assert.equal(held.hold, true);
    assert.equal(held.holdReason, 'interruption');
    assert.match((await disposition(f, 'resume', 'approved follow-up remains')).content[0].text, /Report held/);
    assert.match((await disposition(f, 'pause', 'approved follow-up remains')).content[0].text, /Worker paused/);
    const before = await f.state();
    await f.workerStart();
    const after = await f.observation();
    assert.equal(after.stop, held.stop);
    assert.equal(after.finalReply, held.finalReply);
    assert.equal(after.outcome, 'completed');
    assert.equal(after.hold, false);
    assert.deepEqual((await f.state()).budgets, before.budgets);
    assert.deepEqual((await f.state()).resumed, before.resumed);
    assert.equal(f.worker.messages.length, 0);
    assert.match((await disposition(f, 'resume', 'approved follow-up remains')).content[0].text, /Continuation delivered/);
  });

test('returning after an idle Escape parks the unchanged nonce, not a newly minted resumable stop',
  { timeout: 10000 }, async t => {
    const f = await startFixture(t);
    await start(f);
    const before = await f.observation();
    f.worker.raw('\u001b');
    // The start command itself is not an input event in native Pi.
    await f.workerStart();
    const after = await f.observation();
    assert.equal(after.stop, before.stop);
    assert.equal(after.hold, false);
    assert.equal(after.finalReply, before.finalReply);
    assert.equal(f.worker.messages.length, 0);
  });

test('a repeated confirmed join cannot lift later worker/route/global pauses or spend/reset budgets',
  { timeout: 10000 }, async t => {
    const f = await startFixture(t);
    await start(f);
    const id = f.workerId(), record = await readJson(join(f.root, `worker-${id}.json`));
    const request = { type: 'worker-start', workerId: id, ...record.start };
    await f.supervisorCommand(`pause worker ${id}`);
    const paused = await f.state();
    const response = await sendAction(f.root, request, 'supervisor');
    assert.equal(response.accepted, true);
    assert.equal(response.workerPaused, true);
    assert.deepEqual(await f.state(), paused);
    await f.supervisorCommand('pause route w');
    await f.supervisorCommand('pause global');
    await f.workerStart(); // A new explicit opt-in enables only this worker.
    const state = await f.state();
    assert.equal(state.workers[id].paused, false);
    assert.equal(state.routes.w.paused, true);
    assert.equal(state.paused, true);
    assert.deepEqual(state.budgets, paused.budgets);
    assert.deepEqual(state.resumed, paused.resumed);
  });

test('start does not answer an unresolved user decision or generate another worker turn', { timeout: 10000 }, async t => {
  const f = await startFixture(t);
  await start(f);
  const question = 'The user must choose RED or BLUE; no choice has been authorized.';
  await turn(f, 'Record the choice without selecting either option.', question);
  await disposition(f, 'pause', question);
  const before = await f.observation();
  f.worker.raw('/continuation\r');
  f.worker.select((_title, choices) => {
    assert.ok(choices.includes('Return this session to supervision'));
    return 'Return this session to supervision';
  });
  await f.worker.command('continuation', '');
  const after = await f.observation();
  assert.equal(after.stop, before.stop);
  assert.equal(after.finalReply, question);
  assert.equal(f.worker.messages.length, 0);
  assert.deepEqual((await f.state()).resumed, {});
  assert.match((await disposition(f, 'pause', question)).content[0].text, /Worker paused/);
  assert.equal((await f.state()).workers[f.workerId()].paused, true);
});

for (const reason of ['prompt', 'error', 'abort']) test(`${reason} holds are not cleared by normal submitted text`,
  { timeout: 10000 }, async t => {
    const f = await startFixture(t);
    await start(f);
    if (reason === 'prompt') await f.worker.ctx.ui.confirm('Actual unrelated user approval?', 'Choose explicitly.');
    if (reason === 'error') {
      await f.worker.emit('agent_start');
      f.worker.assistant('Provider request failed.', 'error');
      await f.worker.emit('agent_settled', { aborted: false });
    }
    if (reason === 'abort') await f.worker.emit('agent_settled', { aborted: true });
    await turn(f, 'Additional context, not a return-to-supervision command.', 'This task still has pending work.');
    assert.equal((await f.observation()).hold, true);
    assert.equal(f.worker.messages.length, 0);
    assert.match((await disposition(f, 'resume', 'pending work')).content[0].text, /Report held/);
  });

test('missing/cancelled/self/forged starts activate nothing and replacement is never followed', { timeout: 10000 }, async t => {
  const f = await startFixture(t);
  await f.workerStart();
  assert.equal(f.workerId(), undefined);
  await f.supervisorCommand('start');
  await f.supervisor.continuation.start(f.supervisor.ctx);
  assert.deepEqual((await f.state()).workers, {});
  f.worker.confirm(false);
  await f.workerStart();
  assert.equal(f.workerId(), undefined);
  assert.equal((await readdir(f.root)).some(name => name.startsWith('checkpoint-')), false);
  const before = await f.state();
  const response = await sendAction(f.root, { type: 'worker-start', workerId: f.worker.id,
    nonce: f.worker.id, ownerToken: before.ownerToken }, 'supervisor');
  assert.equal(response.accepted, false);
  assert.deepEqual(await f.state(), before);
  f.worker.confirm(true);
  await f.workerStart();
  const id = f.workerId();
  assert.equal((await f.state()).workers[id].terminalId, 'terminal');
  f.agents[0].terminal_id = 'replacement-terminal';
  await f.workerStart();
  assert.equal((await f.state()).workers[id].terminalId, 'terminal');
  assert.equal((await f.observation()).hold, true);
  assert.equal(f.worker.messages.length, 0);
});

test('start refuses an existing foreign or unknown native registration rather than enrolling a second owner',
  { timeout: 10000 }, async t => {
    const f = await startFixture(t);
    await f.supervisorCommand('start');
    f.worker.pi.appendEntry('pi-continuation-worker', { workerId: f.worker.id,
      sessionId: f.worker.id, stateRoot: join(f.root, 'another-profile') });
    await f.workerStart();
    assert.deepEqual((await f.state()).workers, {});
    assert.equal((await readdir(f.root)).some(name => name.startsWith('checkpoint-')), false);
    assert.equal(f.worker.messages.length, 0);
  });

test('managed checkpoint persistence failure fences the worker instead of exposing stale successful evidence',
  { timeout: 10000 }, async t => {
    const f = await startFixture(t);
    await start(f);
    const state = await f.state(), path = state.workers[f.workerId()].checkpoint;
    await rm(path);
    await mkdir(path);
    f.worker.raw('another task');
    await f.worker.emit('input', { source: 'interactive', text: 'another task' });
    const observation = await f.observation();
    assert.equal(observation.hold, true);
    assert.equal(observation.outcome, 'error');
    assert.equal(observation.stop, null);
    assert.equal(f.worker.messages.length, 0);
  });

test('managed checkpoint uses native edited/compacted projection, excludes private payloads and does not invent evidence', () => {
  const messages = [
    { role: 'system', content: 'excluded-system' },
    { role: 'compactionSummary', summary: 'Earlier approved obligations remain.' },
    { role: 'user', content: [{ type: 'text', text: 'User follow-up after compaction.' }, { type: 'image', data: 'excluded-image' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'excluded-thinking' }, { type: 'text', text: 'A concrete result.' }] },
    { role: 'toolResult', content: [{ type: 'text', text: 'excluded-tool' }] },
    { role: 'custom', customType: 'pi-continuation', content: 'excluded-resume-chatter' },
  ];
  const ctx = { sessionManager: { buildSessionProjection: () => ({ messages }),
    getBranch: () => assert.fail('Raw history must not override native context edits') } };
  const checkpoint = managedCheckpointText(ctx);
  assert.match(checkpoint, /Earlier approved obligations remain/);
  assert.match(checkpoint, /User follow-up after compaction/);
  assert.match(checkpoint, /A concrete result/);
  assert.match(checkpoint, /Image content omitted/);
  assert.doesNotMatch(checkpoint, /excluded-/);
  assert.equal(managedCheckpointText(ctx), checkpoint);
  assert.match(managedCheckpointText({ sessionManager: { buildSessionProjection: () => ({ messages: [] }) } }),
    /Await an actual user assignment/);
});
