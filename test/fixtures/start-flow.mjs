import assert from 'node:assert/strict';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindContinuation } from '../../src/ordinary.mjs';
import { endpoint } from '../../src/herdr.mjs';
import { readJson } from '../../src/store.mjs';

export async function startFixture(t, { blank = false, lazyJournalDirectory = false,
  sessionManagerFactory, startOwnerServer, retainedSend, sendWorkerAction } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'continuation-start-')));
  const socketPath = process.platform === 'win32' ? `test-${randomUUID()}` : join(root, 'herdr.sock');
  const sockets = new Set();
  const agents = [];
  let handleRequest;
  const natives = [];
  const herdr = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.once('data', async data => {
      const request = JSON.parse(data.toString());
      try {
        const result = await handleRequest?.(request, socket) ?? (request.method === 'events.subscribe' ?
          { type: 'subscription_started' } : request.method.endsWith('.report_metadata') ? { type: 'ok' } :
            { type: 'session_snapshot', snapshot: { protocol: 22, agents,
              workspaces: [...new Set(agents.map(a => a.workspace_id))].map(workspace_id =>
                ({ workspace_id, label: `Workspace ${workspace_id}` })) } });
        socket.write(JSON.stringify({ id: request.id, result }) + '\n');
      } catch (error) {
        if (['pane_not_found', 'agent_pane_busy'].includes(error.code))
          socket.end(JSON.stringify({ id: request.id, error: { code: error.code } }) + '\n');
        else socket.destroy();
      }
    });
  });
  function native(paneId, options = {}) {
    const manager = sessionManagerFactory?.(root);
    const id = manager?.getSessionId() ?? randomUUID();
    const journalDirectory = lazyJournalDirectory ? join(root, 'sessions') : root;
    const file = manager?.getSessionFile() ?? join(journalDirectory, `${id}.jsonl`);
    const handlers = new Map(), commands = new Map(), tools = new Map(), input = new Set();
    const entries = [], messages = [], notifications = [], confirmations = [];
    let leaf = 'initial', confirm = true, selection, answer;
    const ctx = { mode: 'tui', cwd: root, isIdle: () => true,
      sessionManager: manager ?? { getSessionId: () => id, getSessionFile: () => file,
        getLeafId: () => leaf, getBranch: () => entries, getEntries: () => entries,
        buildSessionProjection: () => ({ messages: entries.filter(e => e.type === 'message').map(e => e.message),
          entries: entries.map(sourceEntry => ({ sourceEntry, messages: sourceEntry.type === 'message' ? [sourceEntry.message] : [] })) }) },
      ui: { confirm: async (...args) => { confirmations.push(args); return typeof confirm === 'function' ? confirm(...args) : confirm; },
        select: async (...args) => typeof selection === 'function' ? selection(...args) : selection,
        input: async (...args) => typeof answer === 'function' ? answer(...args) : answer,
        editor: async () => undefined,
        custom: async () => undefined, onTerminalInput: fn => { input.add(fn); return () => input.delete(fn); },
        notify: (...args) => notifications.push(args) } };
    const append = entry => {
      if (manager) return entry.type === 'custom' ?
        manager.appendCustomEntry(entry.customType, entry.data) : manager.appendMessage(entry.message);
      leaf = randomUUID();
      entries.push({ id: leaf, ...entry });
      // Like native Pi, setup/custom entries do not create a blank journal.
      if (entries.some(e => e.type === 'message' && ['user', 'assistant'].includes(e.message.role)))
        writeFileSync(file, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    };
    const persistReportMail = message => {
      const { customType, content, display, details } = message;
      if (manager) manager.appendCustomMessageEntry(customType, content, display, details);
      else append({ type: 'custom_message', customType, content, display, details });
    };
    const pi = { on: (name, fn) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
      registerCommand: (name, command) => commands.set(name, command.handler),
      registerTool: tool => tools.set(tool.name, tool.execute),
      appendEntry: (customType, data) => append({ type: 'custom', customType, data }),
      sendMessage: (message, options) => {
        messages.push([message, options]);
        if (ctx.isIdle() && message.customType === 'pi-continuation-report-mail') persistReportMail(message);
      },
      sendUserMessage: message => {
        if (!options.allowTask) assert.fail('Start enrollment must not send another task');
        options.onTask?.(message);
        if (options.suppressRun) return;
        append({ type: 'message', message: { role: 'user', content: message } });
        void Promise.resolve().then(async () => {
          for (const fn of handlers.get('before_agent_start') ?? []) await fn({ messageType: 'user', prompt: message }, ctx);
          for (const fn of handlers.get('agent_start') ?? []) await fn({}, ctx);
        });
      } };
    const continuation = bindContinuation(pi, { root, socketPath, paneId, ...options });
    const result = { pi, ctx, id, file, continuation, persistReportMail,
      get entries() { return manager?.getEntries() ?? entries; },
      messages, notifications, confirmations,
      confirm: value => { confirm = value; },
      select: value => { selection = value; },
      answer: value => { answer = value; },
      raw: data => { for (const fn of input) fn(data); },
      user: text => append({ type: 'message', message: { role: 'user', content: text } }),
      assistant: (text, stopReason = 'stop') => append({ type: 'message',
        message: { role: 'assistant', stopReason, content: [{ type: 'text', text }] } }),
      command: (name, argument) => commands.get(name)(argument, ctx),
      tool: (name, args = {}) => tools.get(name)('call', args, undefined, undefined, ctx),
      emit: async (name, event = {}) => { for (const fn of handlers.get(name) ?? []) await fn(event, ctx); },
      dispose: args => tools.get('continuation_disposition')('call', args, undefined, undefined, ctx),
      spawn: (args, signal) => tools.get('continuation_spawn')('spawn-call', args, signal, undefined, ctx),
      wait: args => tools.get('continuation_owner_wait')('wait-call', args, undefined, undefined, ctx) };
    natives.push(result);
    return result;
  }
  let worker = native('w:p1');
  const supervisor = native('s:p1', { startOwnerServer, retainedSend, sendWorkerAction });
  agents.push({ agent: 'pi', pane_id: 'w:p1', terminal_id: 'terminal', cwd: root,
    workspace_id: 'w', tab_id: 'w:t1', agent_status: 'idle', completion_seq: 1, state_change_seq: 1,
    agent_session: { source: 'herdr:pi', agent: 'pi', kind: 'path', value: worker.file } });
  const prior = process.env.HERDR_ENV;
  process.env.HERDR_ENV = '1';
  t.after(async () => {
    for (const native of natives) await native.emit('session_shutdown');
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => herdr.close(resolve));
    if (prior === undefined) delete process.env.HERDR_ENV; else process.env.HERDR_ENV = prior;
    await rm(root, { recursive: true, force: true });
  });
  await new Promise(resolve => herdr.listen(endpoint(socketPath), resolve));
  if (!blank) {
    worker.user('Complete both approved stages, documenting concrete results before whole-task completion.');
    worker.assistant('Stage one produced the artifact. Stage two remains approved and unfinished.');
  }
  await worker.emit('session_start');
  supervisor.ctx.isIdle = () => false; // No fake model wake; tests choose dispositions explicitly.
  const supervisorCommand = argument => supervisor.continuation.supervisor.command(argument, supervisor.ctx);
  const workerStart = () => worker.continuation.start(worker.ctx);
  const state = () => readJson(join(root, 'supervisor.json'));
  const workerId = () => worker.entries.find(e => e.customType === 'pi-continuation-worker')?.data.workerId;
  const observation = () => readJson(join(root, `observation-${workerId()}.json`));
  const replaceWorker = async () => {
    await worker.emit('session_shutdown');
    worker = native('w:p1');
    agents[0].agent_session.value = worker.file;
    await worker.emit('session_start');
    return worker;
  };
  return { root, agents, get worker() { return worker; }, supervisor, supervisorCommand,
    workerStart, state, workerId, observation, replaceWorker, native, socketPath,
    onRequest: handler => { handleRequest = handler; } };
}
