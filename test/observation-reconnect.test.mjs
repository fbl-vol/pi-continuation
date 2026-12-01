import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { startFixture } from './fixtures/start-flow.mjs';
import { atomicJson, readJson } from '../src/store.mjs';
import { sendAction } from '../src/ipc.mjs';
import { checkpointHash } from '../src/policy.mjs';

async function until(read, predicate) {
  for (let i = 0; i < 80; i++) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(15);
  }
  assert.fail('Timed out waiting for the expected supervisor observation');
}

async function liveSupervisor(t, options) {
  const f = await startFixture(t, options);
  const liveOwner = { agent: 'pi', pane_id: 's:p1', terminal_id: 'owner-terminal', cwd: f.root,
    workspace_id: 's', tab_id: 's:t1', agent_status: 'idle',
    agent_session: { source: 'herdr:pi', agent: 'pi', kind: 'path', value: f.supervisor.file } };
  f.agents.push(liveOwner);
  let observation, fault, firstSnapshot;
  f.onRequest((request, socket) => {
    if (request.method === 'events.subscribe') {
      if (fault === 'handshake') return { type: 'not-an-acknowledgement' };
      if (fault === 'fresh snapshot') firstSnapshot = true;
      observation = socket;
    }
    if (request.method === 'session.snapshot' && (fault === 'snapshot' || firstSnapshot))
      throw new Error('Disposable snapshot unavailable');
    if (request.method.endsWith('.report_metadata') && fault === 'annotations')
      throw new Error('Disposable display unavailable');
  });
  await f.supervisor.emit('session_start');
  await f.supervisorCommand('start');
  await f.workerStart();
  const disconnect = async () => {
    assert.ok(observation);
    observation.destroy();
    await until(f.state, state => state.failure?.operation === 'observe Herdr');
  };
  return Object.assign(f, { liveOwner, disconnect, fault: value => { fault = value; firstSnapshot = false; },
    health: async () => {
      const state = await f.state();
      return (await sendAction(f.root, { type: 'reviewer-recovery-health', ownerToken: state.ownerToken,
        sessionId: state.supervisorSession }, 'supervisor')).healthy;
    } });
}

for (const pause of ['none', 'before', 'during']) {
  test(`D23 Start reconnects the same owner without lifting independent pauses (${pause})`, async t => {
    const f = await liveSupervisor(t);
    await f.supervisorCommand(`pause worker ${f.workerId()}`);
    await f.supervisorCommand('pause route w');
    if (pause === 'before') await f.supervisorCommand('pause global');
    const before = await f.state();
    const lockPath = join(f.root, 'supervisor.lock');
    const lock = await readJson(lockPath);
    await f.disconnect();
    if (pause === 'during') await f.supervisorCommand('pause global');

    f.supervisor.select('Start global supervision');
    await f.supervisor.command('continuation', '');
    const state = await f.state();
    assert.equal(state.paused, pause !== 'none');
    if (pause !== 'none') assert.equal(state.reason, 'Explicit global pause');
    assert.equal(state.failure, undefined);
    assert.equal(state.ownerToken, before.ownerToken);
    assert.equal(state.supervisorSession, before.supervisorSession);
    assert.deepEqual(await readJson(lockPath), lock);
    assert.deepEqual(state.workers, before.workers);
    assert.deepEqual(state.routes, before.routes);
    assert.deepEqual(state.inflight, before.inflight);
    assert.deepEqual(state.ownerWaits, before.ownerWaits);
    assert.match(f.supervisor.continuation.supervisor.observationStatus, /last incident: Herdr connection lost/);
    assert.equal(await f.health(), pause === 'none');
  });
}

for (const [fault, operation] of [['snapshot', 'read Herdr snapshot'], ['handshake', 'subscribe to Herdr'],
  ['fresh snapshot', 'read Herdr snapshot']]) {
  test(`D23 failed ${fault} attempt stays fenced and a later explicit Start can recover`, async t => {
    const f = await liveSupervisor(t);
    await f.disconnect();
    f.fault(fault);
    f.supervisor.select('Start global supervision');
    await f.supervisor.command('continuation', '');
    const failed = await f.state();
    assert.equal(failed.paused, true);
    assert.equal(failed.failure.operation, operation);
    assert.equal(await f.health(), false);
    assert.equal(f.supervisor.continuation.supervisor.observationUnavailable, true);

    f.fault(undefined);
    await f.supervisor.command('continuation', '');
    assert.equal(await f.health(), true);
    await f.disconnect();
    assert.equal(await f.health(), false);
    await f.supervisor.command('continuation', '');
    assert.equal(await f.health(), true);
  });
}

test('D23 reconnect does not retry or remove an ambiguous continuation', async t => {
  let sends = 0;
  const f = await liveSupervisor(t, { sendWorkerAction: async () => {
    sends++;
    throw new Error('Disposable lost acknowledgement');
  } });
  const id = f.workerId();
  const evidence = 'The first stage is done; the final approved stage remains.';
  await f.worker.emit('agent_start');
  f.worker.assistant(evidence);
  await f.worker.emit('agent_settled');
  const { stop } = await f.observation();
  const { checkpoint } = (await f.state()).workers[id];
  const result = await f.supervisor.dispose({ workerId: id, stop, action: 'resume', evidence,
    reportHash: checkpointHash(await readFile(checkpoint, 'utf8')) });
  assert.match(result.content[0].text, /Ambiguous delivery/);
  const before = await f.state();
  assert.ok(before.inflight[id]);
  await f.disconnect();
  await f.supervisorCommand('start');
  assert.equal(await f.health(), true);
  const after = await f.state();
  assert.deepEqual(after.inflight[id], before.inflight[id]);
  assert.equal(after.workers[id].paused, true);
  assert.equal(sends, 1);
  assert.deepEqual(f.worker.messages, []);
});

test('D23 a display-only error never requires observation repair', async t => {
  const f = await liveSupervisor(t);
  f.fault('annotations');
  await f.supervisorCommand(`pause worker ${f.workerId()}`); // Change the projected annotation, not just activity.
  await until(() => f.supervisor.notifications, notes => notes.some(([message]) => /publish display/.test(message)));
  assert.equal(await f.health(), true);
  const state = await f.state();
  assert.equal(state.paused, false);
  assert.equal(state.workers[f.workerId()].paused, true);
  assert.equal(f.supervisor.continuation.supervisor.observationStatus, undefined);
});

for (const changed of ['lock', 'native session']) {
  test(`D23 will not reconnect on a changed ${changed}`, async t => {
    const f = await liveSupervisor(t);
    await f.disconnect();
    const path = join(f.root, 'supervisor.lock');
    const lock = await readJson(path);
    if (changed === 'lock') {
      await atomicJson(path, { ...lock, sessionId: f.worker.id });
    } else f.liveOwner.agent_session.value = f.worker.file;
    try {
      await f.supervisorCommand('start');
      assert.equal(await f.health(), false);
      assert.equal((await f.state()).paused, true);
      assert.match(f.supervisor.notifications.at(-1)[0], /ownership or state could not be verified/);
    } finally { if (changed === 'lock') await atomicJson(path, lock); }
  });
}
