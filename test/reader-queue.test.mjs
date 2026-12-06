import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { atomicJson, readJson } from '../src/store.mjs';
import { findReusableReader, readerAvailableAfterDeparture, refillReader, rememberReaderQueueCompletion } from '../src/reader-queue.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'reader-queue-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const binding = paneId => {
    const sessionId = randomUUID();
    const sessionFile = join(root, `${sessionId}.jsonl`);
    return { paneId, terminalId: `terminal-${paneId}`, workspaceId: 'w1', tabId: 'w1:t1', cwd: root,
      sessionId, sessionFile, sessionKind: 'path', sessionValue: sessionFile };
  };
  const inbox = { ...binding('w1:p1'), id: randomUUID(), role: 'reader-inbox' };
  const worker = { ...binding('w1:p2'), workerId: randomUUID(), delegationId: randomUUID(),
    recipient: inbox, route: 'w1' };
  const agent = b => ({ agent: 'pi', pane_id: b.paneId, terminal_id: b.terminalId, workspace_id: b.workspaceId,
    tab_id: b.tabId, cwd: b.cwd, agent_status: 'done',
    agent_session: { agent: 'pi', source: 'herdr:pi', kind: b.sessionKind, value: b.sessionValue } });
  const live = { agents: [agent(inbox), agent(worker)] };
  const grantId = randomUUID();
  const state = { ownerToken: randomUUID(), inflight: {}, routes: { w1: { paused: false } }, dispositions: {}, notices: {} };
  const model = 'fixture/luna';
  const tasks = ['Review the next record.', 'Review one final record.'].map(text => ({ id: randomUUID(), text }));
  await atomicJson(join(root, `spawn-${worker.delegationId}.json`), {
    status: 'dispatched', role: 'read-only', workerId: worker.workerId, child: worker, grantId, model,
  });
  await atomicJson(join(root, `delegation-${grantId}.json`), { id: grantId, ownerToken: state.ownerToken,
    readerInboxId: inbox.id, parent: inbox, chatReader: { launches: [{ key: 'initial' }] }, readerQueue: { model, tasks } });
  async function complete(status = 'sent') {
    const stop = randomUUID();
    const id = randomUUID();
    state.notices[id] = { workerId: worker.workerId, recipient: inbox, stop, kind: 'completion', status };
    await atomicJson(join(root, `observation-${worker.workerId}.json`), { outcome: 'completed', stop, hold: false,
      session: { id: worker.sessionId, file: worker.sessionFile }, finalReply: 'Synthetic result ready.', version: 1 });
  }
  const receipt = id => atomicJson(join(root, `receipt-${id}.json`), { id, status: 'sent' });
  const run = send => refillReader(root, state, worker, live, () => true, send);
  state.workers = { [worker.workerId]: worker };
  const reusable = (requester = inbox, requested = model) => findReusableReader(root, state, live, requester, requested);
  const available = () => readerAvailableAfterDeparture(root, state, worker, live);
  return { root, live, tasks, complete, receipt, run, reusable, available, worker, inbox, state, grantId };
}

test('one delivered result frees one slot in the same reader, not the entire queue', async t => {
  const s = await fixture(t);
  const sent = [];
  const send = async (_root, intent) => {
    sent.push(intent.id);
    await s.receipt(intent.id);
    return { accepted: true, id: intent.id };
  };
  await s.complete('pending');
  await s.run(send);
  assert.deepEqual(sent, []);
  await s.complete();
  await s.run(send);
  await s.run(send);
  assert.deepEqual(sent, [s.tasks[0].id]);
  await s.complete();
  await s.run(send);
  assert.deepEqual(sent, s.tasks.map(task => task.id));
});

test('a supervised requester must still be the exact unheld worker when a reader refills', async t => {
  const s = await fixture(t);
  const id = randomUUID();
  const requester = { ...s.inbox, workerId: id, route: 'w1', paused: true };
  s.state.workers[id] = requester;
  const path = join(s.root, `delegation-${s.grantId}.json`);
  await atomicJson(path, { ...await readJson(path), requesterWorkerId: id });
  await s.complete();
  const report = { outcome: 'unknown', stop: null, version: 1,
    session: { id: requester.sessionId, file: requester.sessionFile } };
  const observe = hold => atomicJson(join(s.root, `observation-${id}.json`), { ...report, hold });
  await observe(false);
  await s.run(() => assert.fail('an independently paused requester must not refill'));
  requester.paused = false;
  await observe(true);
  await s.run(() => assert.fail('a locally held requester must not refill'));
  await observe(false);
  s.state.workers[id] = { ...requester, terminalId: 'replacement' };
  await s.run(() => assert.fail('an altered requester must not refill'));
  s.state.workers[id] = requester;
  const sent = [];
  await s.run(async (_root, intent) => {
    sent.push(intent.id);
    await s.receipt(intent.id);
    return { accepted: true, id: intent.id };
  });
  assert.deepEqual(sent, [s.tasks[0].id]);
});

test('an uncertain send is not replayed or skipped on a later check', async t => {
  const s = await fixture(t);
  await s.complete();
  await assert.rejects(s.run(async () => { throw new Error('lost reply'); }), /lost reply/);
  await s.run(() => assert.fail('must not resend the first task'));
  await s.complete();
  await s.run(() => assert.fail('must not skip an uncertain task'));
});

test('reuse waits for the last result and does not adopt paused or unrelated readers', async t => {
  const s = await fixture(t);
  const send = async (_root, intent) => {
    await s.receipt(intent.id);
    return { accepted: true, id: intent.id };
  };
  await s.complete();
  assert.equal(await s.reusable(), undefined);
  await s.run(send);
  await s.complete();
  await s.run(send);
  assert.equal(await s.reusable(), undefined); // Receipt exists, but this stop was already spent.
  await s.complete();
  assert.equal((await s.reusable()).workerId, s.worker.workerId);
  assert.equal(await s.reusable({ ...s.inbox, sessionId: randomUUID() }), undefined);
  assert.equal(await s.reusable(s.inbox, 'fixture/sol'), undefined);
  const previous = Object.values(s.state.notices)[0];
  previous.status = 'uncertain';
  assert.equal(await s.reusable(), undefined);
  previous.status = 'sent';
  s.worker.paused = true;
  assert.equal(await s.reusable(), undefined);
});

test('spare capacity needs positive requester departure and finished delivery', async t => {
  const s = await fixture(t);
  const send = async (_root, intent) => {
    await s.receipt(intent.id);
    return { accepted: true, id: intent.id };
  };
  await s.complete();
  await s.run(send);
  await s.complete();
  await s.run(send);
  await s.complete();
  const [requester, reader] = s.live.agents;
  s.live.agents = [reader];
  assert.equal(await s.available(), false); // Incomplete snapshot.
  s.live.panes = [requester, reader];
  assert.equal(await s.available(), false); // Agent metadata missing, pane still exists.
  s.live.panes = [reader];
  const relocated = { ...requester, pane_id: 'w1:p9', terminal_id: 'relocated' };
  s.live.agents = [reader, relocated];
  assert.equal(await s.available(), false); // Same saved session still exists elsewhere.
  s.live.agents = [reader];
  assert.equal(await s.available(), true);
  assert.equal(await rememberReaderQueueCompletion(s.root, s.state, s.worker, s.live), true);
  const predecessor = { token: s.state.ownerToken, sessionId: randomUUID() };
  s.worker.readerAvailable = { ownerToken: predecessor.token };
  s.state.predecessorSupervisor = predecessor;
  s.state.ownerToken = randomUUID();
  assert.equal(await s.available(), false); // A successor token alone does not prove a graceful release.
  await atomicJson(join(s.root, `supervisor-ended-${predecessor.token}.json`), predecessor);
  assert.equal(await s.available(), true);
  s.worker.paused = true;
  assert.equal(await s.available(), false);
});

test('a pane with a replacement session cannot receive the next task', async t => {
  const s = await fixture(t);
  await s.complete();
  s.live.agents[1].agent_session.value += '-replacement';
  await s.run(() => assert.fail('must never follow a replacement pane occupant'));
});
