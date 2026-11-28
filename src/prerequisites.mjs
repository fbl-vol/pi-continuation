import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { readJson } from './store.mjs';

export const prerequisitePath = (root, workerId) => join(root, `prerequisite-${workerId}.json`);

export function validPrerequisiteFiles(files) {
  return Array.isArray(files) && files.length > 0 && files.length <= 6 && new Set(files).size === files.length &&
    files.every(file => typeof file === 'string' && file === file.trim() && Buffer.byteLength(file) <= 240 &&
      !/[\x00-\x1f\x7f\\:]/.test(file) && file.split('/').every(part => part && part !== '.' && part !== '..' && part !== '.git'));
}

export async function readPrerequisite(root, worker) {
  if (worker.role || worker.delegationId) return;
  let record;
  try { record = await readJson(prerequisitePath(root, worker.workerId)); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (record?.workerId !== worker.workerId || record.sessionId !== worker.sessionId ||
      record.sessionFile !== worker.sessionFile || record.cwd !== worker.cwd ||
      !validPrerequisiteFiles(record.files) || typeof record.stop !== 'string' ||
      !['waiting', 'supplied'].includes(record.status)) throw new Error('Invalid prerequisite wait; inspect the exact worker');
  return record;
}

export async function inputFilePresent(cwd, file) {
  const base = await realpath(cwd);
  try {
    const path = await realpath(join(base, file));
    const within = relative(base, path);
    if (!within || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within) ||
        within.split(sep).includes('.git') || !(await stat(path)).isFile()) return false;
    await access(path, constants.R_OK);
    return true;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) return false;
    throw error;
  }
}

export function namesPrerequisite(text, files) {
  return typeof text === 'string' && files.some(file => {
    const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[\\s'\"\x60(])${escaped}(?=$|[\\s'\"\x60),.!?])`, 'u').test(text);
  });
}
