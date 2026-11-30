import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownerAlive, ownerServer, workerEndpoint } from '../src/ipc.mjs';
import { atomicJson, readJson } from '../src/store.mjs';
import { claimSupervisor, supervisorLockPath } from '../src/supervisor-lock.mjs';

const owner = () => ({ token: randomUUID(), pid: process.pid, sessionId: randomUUID() });
const blocked = /owner could not be proved dead/;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pc-lock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function startOldOwner(root) {
  const original = owner();
  const script = `
    import { ownerServer } from ${JSON.stringify(new URL('../src/ipc.mjs', import.meta.url).href)};
    import { claim } from ${JSON.stringify(new URL('../src/store.mjs', import.meta.url).href)};
    import { join } from 'node:path';
    const [root, json] = process.argv.slice(1);
    const owner = { ...JSON.parse(json), pid: process.pid };
    await claim(join(root, 'supervisor.lock'), owner);
    await ownerServer(root, owner.token);
    process.send(owner);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script, root, JSON.stringify(original)],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  const crash = async () => { child.kill('SIGKILL'); await exited; };
  try {
    const lock = await Promise.race([once(child, 'message').then(([message]) => message),
      exited.then(([code, signal]) => assert.fail(`Fixture owner exited before startup: ${code ?? signal}`))]);
    return { lock, crash };
  } catch (error) { await crash(); throw error; }
}

test('a live supervisor is untouched; exactly one explicit start replaces its crashed process', async t => {
  const root = await fixture(t);
  const { lock, crash } = await startOldOwner(root);
  try {
    await assert.rejects(claimSupervisor(root, owner(), { recover: true }), blocked);
    assert.deepEqual(await readJson(supervisorLockPath(root)), lock);
    assert.equal(await ownerAlive(root, lock.token), true);
  } finally { await crash(); }

  await assert.rejects(claimSupervisor(root, owner()), blocked, 'bootstrap must not replace an unresolved lock');
  const replacements = [owner(), owner()];
  const attempts = await Promise.allSettled(replacements.map(next => claimSupervisor(root, next, { recover: true })));
  assert.equal(attempts.filter(({ status }) => status === 'fulfilled').length, 1);
  const winner = replacements[attempts.findIndex(({ status }) => status === 'fulfilled')];
  assert.deepEqual(await readJson(supervisorLockPath(root)), winner);
  const close = await ownerServer(root, winner.token);
  try { assert.equal(await ownerAlive(root, winner.token), true); }
  finally { await close(); }
});

test('a stale claim does not authorize deleting a listening endpoint, even after a reaper crash', async t => {
  const root = await fixture(t);
  const { lock, crash } = await startOldOwner(root);
  await crash();
  await atomicJson(join(root, `supervisor-recovery-${lock.token}.json`), { ...owner(), pid: lock.pid });
  // Clear the old path to stand up a new, unrelated listener behind the stale lock.
  if (process.platform !== 'win32') await rm(workerEndpoint(root, 'supervisor'));
  const listener = owner();
  const close = await ownerServer(root, listener.token);
  try {
    await assert.rejects(claimSupervisor(root, owner(), { recover: true }), blocked);
    assert.deepEqual(await readJson(supervisorLockPath(root)), lock);
    assert.equal(await ownerAlive(root, listener.token), true);
  } finally { await close(); }
  const retry = owner();
  await claimSupervisor(root, retry, { recover: true });
  assert.deepEqual(await readJson(supervisorLockPath(root)), retry);
});
