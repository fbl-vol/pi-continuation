import { join } from 'node:path';
import { isId } from './contracts.mjs';
import { clearDeadOwnerEndpoint } from './ipc.mjs';
import { atomicJson, readJson, release } from './store.mjs';

export const supervisorLockPath = root => join(root, 'supervisor.lock');

const held = () => new Error('Supervisor lock is live or its owner could not be proved dead. No lock was replaced.');

async function tryClaim(path, owner) {
  try { await atomicJson(path, owner, { exclusive: true }); return true; }
  catch (error) { if (error.code === 'EEXIST') return false; throw error; }
}

async function readClaim(path) {
  let claim;
  try { claim = await readJson(path); }
  catch (error) { if (error instanceof SyntaxError || error.code === 'ENOENT') throw held(); throw error; }
  if (!isId(claim?.token) || !Number.isInteger(claim.pid) || claim.pid <= 0 || claim.pid > 0x7fffffff)
    throw held();
  return claim;
}

function processAbsent(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

const recoveryPath = (root, token) => join(root, `supervisor-recovery-${token}.json`);
const finishedPath = (root, token) => join(root, `supervisor-recovery-ended-${token}.json`);

async function recoveryFinished(root, token) {
  try { return (await readJson(finishedPath(root, token))).token === token; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function claimRecovery(root, previous, owner) {
  if (!processAbsent(previous.pid)) throw held();
  // Keep election records immutable: removing one could let a delayed contender
  // follow a detached branch while somebody else is clearing the same socket.
  for (let current = previous; ; ) {
    const path = recoveryPath(root, current.token);
    if (await tryClaim(path, owner)) return;
    current = await readClaim(path);
    if (!processAbsent(current.pid) && !await recoveryFinished(root, current.token)) throw held();
  }
}

export async function claimSupervisor(root, owner, { recover = false } = {}) {
  const path = supervisorLockPath(root);
  if (await tryClaim(path, owner)) return;
  if (!recover) throw held();

  const previous = await readClaim(path);
  await claimRecovery(root, previous, owner);
  // The initial read could have raced a graceful exit. Check again under the
  // recovery claim, and clear the endpoint before allowing any fresh claimant.
  try {
    if ((await readClaim(path)).token !== previous.token || !await clearDeadOwnerEndpoint(root, previous.token))
      throw held();
    await release(path, previous.token);
  } catch (error) {
    // A later start can take over this attempt even if this Pi stays open.
    await atomicJson(finishedPath(root, owner.token), { token: owner.token });
    throw error;
  }
  if (!await tryClaim(path, owner)) throw held();
}
