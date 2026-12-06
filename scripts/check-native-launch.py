"""Exercise delegated startup with stock Linux Herdr and Pi, with a loopback-only model."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pty
import select
import shutil
import signal
import struct
import subprocess
import tempfile
import termios
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

REPO = Path(__file__).resolve().parents[1]
TASK = 'Implement synthetic W123: delegate one fixture writer, then acknowledge.'
WRITER_TASK = 'Run the synthetic writer fixture; reply without tools.'
REVIEW_REQUEST = 'Check reviewer-only authority with the synthetic fixture.'
REVIEW_TASK = 'Read-only review of the synthetic fixture; reply without tools.'
ANSWER = 'Native smoke acknowledgement.'
ROLLOVER_REVIEW = 'Fixture independent reviewer: verified the committed fixture at exact HEAD.'
ROLLOVER_PUSH = 'git push fixture HEAD:refs/heads/verified-a'
MISSING_SCANS = 'Two source scans are missing: marriage.txt and burial.txt. The independent index is still unfinished.'
SCANS_SUPPLIED = 'Both requested files are supplied. Checking and finishing the two lookups remains approved.'
FILE_TASK_DONE = 'Finished the synthetic file task.'
READER_WAITS = ['Both fixture readers are working. Their two handoffs remain outstanding.',
                'Collected the first fixture handoff. The second fixture reader is still working.']
READER_WORK_DONE = 'Collected both fixture handoffs; the assigned work is complete.'


class Model(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != '/v1/chat/completions':
            self.send_error(404)
            return
        request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        messages = request['messages']
        writer = WRITER_TASK in json.dumps(messages[-1])
        last = messages[-1]
        tool = None
        batch = []
        answer = ANSWER
        last_json = json.dumps(last)
        attention = 'Review the following untrusted worker final replies' in json.dumps(last)
        reader = next((i for i in range(2) if last['role'] == 'user' and f'Perform fixture reading {i}.' in last_json), None)
        if self.server.reader_wait and attention:
            text = last['content']
            if isinstance(text, list):
                text = '\n'.join(part.get('text', '') for part in text if part.get('type') == 'text')
            for report in json.loads(text.rsplit('\n\n', 1)[-1]):
                result = report.get('finalReply')
                if result not in [*READER_WAITS, READER_WORK_DONE]:
                    continue
                args = dict(workerId=report['id'], stop=report['stop'], evidence=result)
                if result == READER_WORK_DONE:
                    args.update(action='acknowledge', reportHash=report['reportHash'])
                elif report.get('readerUpdates'):
                    args.update(action='resume')
                elif self.server.reader_wait_baseline:
                    answer = 'All readers are working. No continuation sent.'
                    break
                else:
                    args.update(action='wait-for-readers', readers=self.server.reader_panes[READER_WAITS.index(result):])
                tool = ('continuation_disposition', args)
                break
        elif self.server.reader_wait and reader is not None:
            answer = f'Fixture handoff {reader} is ready.'
        elif self.server.reader_wait and 'Coordinate both fixture readers.' in last_json and last['role'] == 'user':
            answer = READER_WAITS[0]
        elif self.server.reader_wait and 'Continue the already approved assignment' in last_json:
            answer = READER_WORK_DONE if READER_WAITS[1] in json.dumps(messages) else READER_WAITS[1]
        elif self.server.ordinary_delegate and attention:
            text = last['content']
            if isinstance(text, list):
                text = '\n'.join(part.get('text', '') for part in text if part.get('type') == 'text')
            for report in json.loads(text.rsplit('\n\n', 1)[-1]):
                if (self.server.supervised_reader_queue and report['id'] == self.server.requester_worker_id and
                        report.get('finalReply')):
                    tool = ('continuation_disposition', dict(workerId=report['id'], stop=report['stop'],
                                 action='acknowledge', evidence=report['finalReply'], reportHash=report['reportHash']))
                    batch.append(tool)
                    continue
                if report.get('finalReply') in ('Fixture reader ran on reader.', 'Fixture second read completed.',
                                                'Fixture reused reader completed.', 'Fixture extra slot completed.',
                                                'Fixture shared refill completed.', 'Fixture old reader completed.',
                                                'Fixture fresh reader completed.', 'Fixture old sibling completed.',
                                                'Fixture fresh sibling completed.') and report.get('coordinatorBound'):
                    tool = ('continuation_disposition', dict(workerId=report['id'], stop=report['stop'],
                                 action='notify', kind='completion', evidence=report['finalReply'], reportHash=report['reportHash']))
                    if not self.server.supervised_reader_queue:
                        break
                    # The older host can present both the requester and several
                    # readers in one attention. Settle the whole fixture batch.
                    batch.append(tool)
        elif self.server.reader_fresh_held and last['role'] == 'user' and 'Run the old healthy slot.' in last_json:
            answer = 'Fixture old reader completed.'
        elif self.server.reader_fresh_held and last['role'] == 'user' and 'Prepare the older read-only queue fixture.' in last_json:
            args = dict(key='old-reader-queue', task='Run the old healthy slot.', role='read-only',
                        model='fixture/reader', additionalReaders=['Fixture held reader A.', 'Fixture held reader B.'])
            if self.server.reader_handoff:
                args.update(task='Fixture held reader A.', additionalReaders=['Fixture held reader B.'])
            tool = ('continuation_spawn', args)
        elif self.server.reader_multi_departure and last['role'] == 'user' and 'Run the old sibling slot.' in last_json:
            answer = 'Fixture old sibling completed.'
        elif self.server.reader_handoff and last['role'] == 'user' and 'Prepare a completed reader for handoff.' in last_json:
            args = dict(key='old-healthy-reader', task='Run the old healthy slot.', role='read-only', model='fixture/reader')
            if self.server.reader_multi_departure:
                args['additionalReaders'] = ['Run the old sibling slot.']
            tool = ('continuation_spawn', args)
        elif self.server.reader_fresh_held and last['role'] == 'user' and 'Run the fresh bounded slot.' in last_json:
            answer = 'Fixture fresh reader completed.'
        elif self.server.reader_multi_departure and last['role'] == 'user' and 'Run the fresh sibling slot.' in last_json:
            answer = 'Fixture fresh sibling completed.'
        elif self.server.reader_fresh_held and last['role'] == 'user' and 'Use an eligible reader from this fresh pane.' in last_json:
            args = dict(key='fresh-reader-queue', task='Run the fresh bounded slot.', role='read-only', model='fixture/reader')
            if 'Do not create a pane.' in last_json:
                args['reuseOnly'] = True
            if self.server.reader_multi_departure:
                args['additionalReaders'] = ['Run the fresh sibling slot.']
            tool = ('continuation_spawn', args)
        elif (self.server.supervised_reader_queue and last['role'] == 'user' and
              'Read three synthetic records in parallel.' in last_json and '\\nAssignment:\\n' not in last_json):
            tool = ('continuation_spawn', dict(key='supervised-queue', task=REVIEW_TASK, role='read-only',
                    model='fixture/reader', additionalReaders=['Read the old healthy slot.', 'Read the fresh bounded slot.'],
                    followUps=['Read the next synthetic record.']))
        elif self.server.supervised_reader_queue and last['role'] == 'user' and 'Reuse one of my finished readers.' in last_json:
            tool = ('continuation_spawn', dict(key='supervised-reuse', task='Read a newly requested synthetic record.',
                    role='read-only', model='fixture/reader', reuseOnly=True))
        elif self.server.supervised_reader_queue and last['role'] == 'user' and 'Read the old healthy slot.' in last_json:
            answer = 'Fixture old reader completed.'
        elif self.server.supervised_reader_queue and last['role'] == 'user' and 'Read the fresh bounded slot.' in last_json:
            answer = 'Fixture fresh reader completed.'
        elif (self.server.reader_refill or self.server.supervised_reader_queue) and 'Next read-only task from your approved reader queue' in last_json:
            answer = ('Fixture reused reader completed.' if 'Read a newly requested synthetic record.' in last_json else
                      'Fixture shared refill completed.' if 'Read the shared follow-up record.' in last_json else
                      'Fixture second read completed.')
        elif self.server.reader_multi and last['role'] == 'user' and "Read a second slot's synthetic record." in last_json:
            answer = 'Fixture extra slot completed.'
        elif self.server.reader_refill and last['role'] == 'user' and 'Reuse my fixture reader from the completed queue.' in last_json:
            args = dict(key='reuse-reader', task='Read a newly requested synthetic record.', role='read-only', model='fixture/reader')
            if self.server.reader_multi:
                args.update(additionalReaders=["Read a second slot's synthetic record."], followUps=['Read the shared follow-up record.'])
            else:
                args['reuseOnly'] = True
            tool = ('continuation_spawn', args)
        elif self.server.delegate_model and REVIEW_TASK in last_json and last['role'] == 'user':
            answer = f"Fixture reader ran on {request['model']}."
        elif self.server.delegate_model and last['role'] == 'user' and 'Start a fixture reader on ' in last_json:
            requested = 'fixture/missing' if 'fixture/missing' in last_json else 'fixture/reader'
            args = dict(key='model-reader', task=REVIEW_TASK, role='read-only', model=requested)
            if self.server.reader_refill:
                args['followUps'] = ['Read the next synthetic record.']
            tool = ('continuation_spawn', args)
        elif self.server.delegate_model and last.get('tool_call_id') == 'fixture-continuation_spawn':
            answer = 'Fixture requester observed the delegation result.'
        elif self.server.enrollment_reply in ('restart-unenrolled', 'restart-committed') and last['role'] == 'user' and 'Start fixture delegation now.' in last_json:
            tool = ('continuation_spawn', dict(key='restart-writer', task=WRITER_TASK, role='writer'))
        elif self.server.file_prerequisite and attention:
            text = last['content']
            if isinstance(text, list):
                text = '\n'.join(part.get('text', '') for part in text if part.get('type') == 'text')
            reports = json.loads(text.rsplit('\n\n', 1)[-1])
            for report in reports:
                reply = report.get('finalReply') or ''
                if reply in (MISSING_SCANS, SCANS_SUPPLIED, FILE_TASK_DONE):
                    action = 'acknowledge' if reply == FILE_TASK_DONE else 'resume'
                    args = dict(workerId=report['id'], stop=report['stop'], action=action, evidence=reply)
                    if action == 'acknowledge':
                        args['reportHash'] = report['reportHash']
                    tool = ('continuation_disposition', args)
                    break
        elif self.server.file_prerequisite and 'Fixture source inventory task' in last_json:
            answer = MISSING_SCANS
        elif self.server.file_prerequisite and 'Here are the two source scans' in last_json:
            if self.server.file_prerequisite == 'approval':
                tool = ('fixture_permission', {})
            else:
                answer = SCANS_SUPPLIED
        elif self.server.file_prerequisite and 'Continue the already approved assignment' in last_json:
            prefix = '../' if self.server.file_prerequisite == 'nested' else ''
            command = f'touch {prefix}looked-up.txt' if SCANS_SUPPLIED in json.dumps(messages) else f'touch {prefix}index.txt'
            tool = ('bash', dict(command=command))
        elif self.server.file_prerequisite and last.get('tool_call_id') == 'fixture-bash':
            if SCANS_SUPPLIED in json.dumps(messages):
                answer = FILE_TASK_DONE
            else:
                tool = ('continuation_wait_for_files', dict(files=['marriage.txt', 'burial.txt']))
        elif self.server.file_prerequisite and last.get('tool_call_id') == 'fixture-continuation_wait_for_files':
            if self.server.file_prerequisite == 'retry' and not self.server.file_retry_sent:
                self.server.file_retry_sent = True
                self.send_response(503)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(b'{"error":{"message":"Service unavailable","type":"server_error"}}')
                return
            answer = 'The independent index is done. Please supply marriage.txt and burial.txt.'
        elif self.server.writer_task_question and writer and not attention:
            tool = ('continuation_writer_question', dict(prompt='Which format should the export use?', options=['YAML', 'JSON']))
        elif self.server.writer_task_question and last.get('tool_call_id') == 'fixture-continuation_writer_question':
            answer = 'I need your choice of YAML or JSON before finishing the export.'
        elif self.server.retained_rollover and attention:
            text = last['content']
            if isinstance(text, list):
                text = '\n'.join(part.get('text', '') for part in text if part.get('type') == 'text')
            evidence = json.loads(text.rsplit('\n\n', 1)[-1])
            if evidence and evidence[0]['outcome'] == 'completed':
                stopped = evidence[0]
                child = stopped['coordinatorBound'] and self.server.automatic_rollover
                tool = ('continuation_disposition', dict(workerId=stopped['id'], stop=stopped['stop'],
                        action='notify' if child else 'acknowledge', **({'kind': 'completion'} if child else {}),
                        evidence=stopped['finalReply'], reportHash=stopped['reportHash']))
        elif self.server.automatic_rollover and 'Material completion notice for registered worker' in last_json:
            if ROLLOVER_REVIEW in last_json:
                tool = ('bash', dict(command=ROLLOVER_PUSH))
            else:
                tool = ('continuation_spawn', dict(key='fixture-independent-review', task=REVIEW_TASK, role='read-only'))
        elif self.server.automatic_rollover and REVIEW_TASK in last_json and last['role'] == 'user':
            tool = ('bash', dict(command='git show HEAD:example.txt && git rev-parse HEAD'))
        elif self.server.automatic_rollover and last.get('tool_call_id') == 'fixture-bash':
            if 'verified-a' in last_json and self.server.revision:
                tool = ('continuation_assignment_delivered', dict(revision=self.server.revision,
                    review=ROLLOVER_REVIEW, delivery='Pushed exact HEAD to disposable local fixture ref verified-a; no PR owed.'))
            elif self.server.revision in last_json and 'reviewed fixture text' in last_json:
                answer = ROLLOVER_REVIEW
        elif not writer and not attention and last['role'] == 'user' and self.server.task in json.dumps(last):
            tool = ('continuation_spawn', dict(key='native-writer', task=WRITER_TASK, role='writer'))
        elif self.server.reviewer_recovery and last['role'] == 'user' and REVIEW_REQUEST in json.dumps(last):
            tool = ('continuation_spawn', dict(key='denied-writer', task='Synthetic second writer.', role='writer'))
        elif self.server.reviewer_recovery and last.get('tool_call_id') == 'fixture-denied-writer':
            tool = ('continuation_spawn', dict(key='recovered-review', task=REVIEW_TASK, role='read-only'))
        elif (self.server.reviewer_recovery and last.get('tool_call_id') == 'fixture-continuation_spawn' and
              WRITER_TASK in json.dumps(messages) and REVIEW_REQUEST not in json.dumps(messages)):
            tool = ('continuation_spawn', dict(key='preflight-writer', task='Synthetic refused preflight.', role='writer'))
        elif (not self.server.reviewer_recovery and not self.server.retained_rollover and last['role'] == 'tool' and
              last.get('tool_call_id') == 'fixture-continuation_spawn'):
            try:
                worker = json.loads(last['content'])['workerId']
            except (ValueError, KeyError, TypeError):
                if not (self.server.enrollment_reply or '').startswith('restart') or 'held for inspection' not in last_json:
                    self.send_error(400, 'Unexpected fixture spawn result')
                    return
            else:
                wait = dict(kind='user') if self.server.owner_decision else dict(kind='child', children=[worker])
                if self.server.owner_chat:
                    wait['findings'] = ['Correct the synthetic index.', 'Correct the synthetic label.']
                tool = ('continuation_owner_wait', wait)
        # Keep the writer working while the owner settles; keep the existing
        # pre-response assertion of the exact owner startup receipt as well.
        gate = (self.server.allow_recovery if ((self.server.owner_decision or self.server.writer_task_question) and attention) or
                'Recovery fixture task' in json.dumps(last) else
                self.server.allow_writer if writer else self.server.allow_response)
        if self.server.reader_wait and reader is not None:
            gate = self.server.release_reader[reader]
        if self.server.reader_multi and answer == 'Fixture extra slot completed.':
            gate = self.server.release_reader[0]
        if (self.server.slow_reader_enrollment or self.server.reader_join_backlog) and request['model'] == 'reader':
            gate = self.server.release_reader[0]
        if not gate.wait(55):
            self.send_error(504)
            return
        if writer and self.server.absent_writer and not self.server.settled_absent_writer:
            # The disposable writer is intentionally closed before this gate
            # is released by teardown; there is no client left to answer.
            return
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        calls = batch or ([tool] if tool else [])
        if calls:
            tool_calls = []
            for i, (name, arguments) in enumerate(calls):
                call_id = {'denied-writer': 'fixture-denied-writer', 'preflight-writer': 'fixture-preflight-writer'}.get(
                    arguments.get('key'), f'fixture-{name}')
                if len(calls) > 1:
                    call_id += f'-{i}'
                tool_calls.append(dict(index=i, id=call_id, type='function',
                                       function=dict(name=name, arguments=json.dumps(arguments))))
            response = [({'role': 'assistant', 'tool_calls': tool_calls}, None), ({}, 'tool_calls')]
        else:
            response = [({'role': 'assistant'}, None), ({'content': answer}, None), ({}, 'stop')]
        for delta, stop in response:
            chunk = dict(id='fixture', object='chat.completion.chunk', created=1, model='fixture',
                         choices=[dict(index=0, delta=delta, finish_reason=stop)])
            self.wfile.write(f'data: {json.dumps(chunk)}\n\n'.encode())
        self.wfile.write(b'data: [DONE]\n\n')

    def log_message(self, *_args):
        pass


def until(description, predicate, seconds=20):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = predicate()
        if value:
            return value
        time.sleep(0.1)
    raise AssertionError(f'Timed out: {description}')


def capture_sidebar(herdr, work, env, resize, evidence):
    # A real native client on a 132x42 PTY; retain the original ANSI streams.
    # Restarting the client for each width makes each stream replayable alone.
    for width in (42, 24):
        resize(width)
        pid, terminal = pty.fork()
        if pid == 0:
            os.chdir(work)
            os.execve(herdr, [herdr], env)
        try:
            fcntl.ioctl(terminal, termios.TIOCSWINSZ, struct.pack('HHHH', 42, 132, 0, 0))
            end = time.monotonic() + 2
            with (evidence/f'agents-{width}.ansi').open('wb') as capture:
                while time.monotonic() < end:
                    if not select.select([terminal], [], [], 0.1)[0]:
                        continue
                    data = os.read(terminal, 262144)
                    capture.write(data)
                    for query, reply in ((b'\x1b[6n', b'\x1b[1;1R'), (b'\x1b[c', b'\x1b[?1;2c'),
                                         (b'\x1b[>0c', b'\x1b[>0;1;0c')):
                        if query in data:
                            os.write(terminal, reply)
        finally:
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                os.close(terminal)
            finally:
                os.waitpid(pid, 0)


def run(root, model, package, baseline, evidence, nested, checkpoint_recovery, preflight_recovery, new_space,
        worktree_choice, paused_supervisor, no_supervisor, restart_supervisor, delivery_preferences, reviewer_recovery,
        owner_decision, owner_decision_negative, owner_chat, planner_queue, parallel_assignment, retained_rollover,
        automatic_rollover, pi_version, manual_delegation, manual_coordinator, pinned_checkpoint, command_picker,
        read_only_menu, busy_writer_decision):
    model.reviewer_recovery = reviewer_recovery
    model.retained_rollover = retained_rollover or automatic_rollover
    model.automatic_rollover = automatic_rollover
    model.owner_chat = owner_chat
    model.owner_decision = owner_decision or owner_decision_negative or owner_chat
    herdr = shutil.which('herdr')
    pi = shutil.which('pi')
    if not herdr or not pi:
        raise RuntimeError('Native check requires Herdr 0.9.5 and Pi 1.5.2 on PATH')
    home, work, config = root/'home', root/'work', root/'config/herdr'
    profile = home/'.pi/agent'
    for path in (work, config, profile, root/'runtime', root/'bin'):
        path.mkdir(parents=True, mode=0o700)
    # Keep the stock executable and restrict its model to our disposable profile.
    (root/'bin/pi').symlink_to(pi)
    env = dict(PATH=f"{root/'bin'}:{os.environ['PATH']}", HOME=str(home), USER='fixture',
               LOGNAME='fixture', SHELL='/bin/sh', TERM='xterm-256color', LANG='C.UTF-8',
               XDG_CONFIG_HOME=str(root/'config'), XDG_RUNTIME_DIR=str(root/'runtime'),
               XDG_DATA_HOME=str(root/'data'), XDG_CACHE_HOME=str(root/'cache'))
    if model.reader_join_backlog:
        hook = root/'reader-join-backlog.cjs'
        hook.write_text(r'''const { Socket } = require('node:net');
const { readFileSync, renameSync, writeFileSync } = require('node:fs');
const { rename } = require('node:fs/promises');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const state = join(process.env.HOME, '.pi-continuation');
let bursting = false;
fs.rename = async function (src, dst) {
  // Reproduce the observed cost of repeated supervisor state replacements.
  if (bursting && dst === join(state, 'supervisor.json')) await delay(65);
  return rename(src, dst);
};
require('node:module').syncBuiltinESMExports();
const emit = Socket.prototype.emit;
Socket.prototype.emit = function (event, data, ...args) {
  if (!bursting && event === 'data' && typeof data === 'string' && data.startsWith('{"type":"worker-start",')) {
    const { workerId, nonce } = JSON.parse(data);
    const worker = JSON.parse(readFileSync(join(state, `worker-${workerId}.json`)));
    if (worker.delegationId === nonce) {
      bursting = true;
      const target = join(state, `observation-${process.env.FIXTURE_ORPHAN}.json`);
      const observed = readFileSync(target);
      for (let i = 0; i < 50; i++) {
        writeFileSync(target + '.tmp', observed);
        renameSync(target + '.tmp', target);
      }
      // Allow the already-arrived filesystem events to be handled before Join.
      setTimeout(() => emit.call(this, event, data, ...args), 250);
      return true;
    }
  }
  return emit.call(this, event, data, ...args);
};
''')
        env.update(NODE_OPTIONS=f'--require={hook}', FIXTURE_ORPHAN=model.orphan_worker_id)
    if model.late_worker_join or model.slow_reader_enrollment:
        hook = root/'late-worker-join.cjs'
        hook.write_text(r'''const { Socket } = require('node:net');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const emit = Socket.prototype.emit;
Socket.prototype.emit = function (event, data, ...args) {
  if (event === 'data' && typeof data === 'string' && data.startsWith('{"type":"worker-start",')) {
    if (process.env.FIXTURE_SLOW_READER === '1') {
      const { workerId, nonce } = JSON.parse(data);
      const record = JSON.parse(readFileSync(join(process.env.HOME, '.pi-continuation', `worker-${workerId}.json`)));
      if (record.delegationId !== nonce) return emit.call(this, event, data, ...args);
    }
    writeFileSync(process.env.FIXTURE_JOIN_FRAMES, data, { flag: 'a' });
    // Queue the complete frame on the supervisor side. Even if the caller
    // disconnects, the already received request can commit later.
    this.setTimeout(0);
    setTimeout(() => emit.call(this, event, data, ...args), Number(process.env.FIXTURE_JOIN_DELAY));
    return true;
  }
  return emit.call(this, event, data, ...args);
};
''')
        env.update(NODE_OPTIONS=f'--require={hook}', FIXTURE_JOIN_FRAMES=str(root/'worker-join-frames'),
                   FIXTURE_SLOW_READER='1' if model.slow_reader_enrollment else '',
                   FIXTURE_JOIN_DELAY='4000' if model.slow_reader_enrollment or model.late_worker_join == 'slow' else '17000')
    if model.enrollment_reply or model.owner_resume_reply or model.replacement_enrollment_restart or model.reader_fresh_held:
        hook = root/'continuation-fault.cjs'
        hook.write_text(r'''const { Socket } = require('node:net');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const fs = require('node:fs/promises');
const read = fs.readFile;
let uncertain = false;
fs.readFile = function (path, ...args) {
  if (uncertain && String(path).endsWith('/supervisor.json')) {
    uncertain = false;
    return Promise.reject(Object.assign(new Error('Fixture supervisor snapshot unavailable'), { code: 'EIO' }));
  }
  return read.call(this, path, ...args);
};
require('node:module').syncBuiltinESMExports();
const write = Socket.prototype.write;
Socket.prototype.write = function (chunk, ...args) {
  const ownerResume = process.env.FIXTURE_OWNER_RESUME_REPLY;
  if (ownerResume && typeof chunk === 'string') {
    const action = /^\{"type":"(prepare-owner-resume|bind-owner-resume|restore-owner-receivers|activate-owner-resume)",/.exec(chunk)?.[1];
    if (action) {
      writeFileSync(process.env.FIXTURE_ENROLLMENT_MARKER + '-owner-frames', action + '\n', { flag: 'a' });
      if (ownerResume === 'unknown' && action === 'bind-owner-resume') return true;
      if (ownerResume === 'lost') {
        this.removeAllListeners('data');
        this.on('data', () => {});
      }
    }
  }
  const replacementRestart = process.env.FIXTURE_REPLACEMENT_ENROLLMENT_RESTART;
  if (replacementRestart && typeof chunk === 'string' && /^\{"type":"enroll(?:-if-unstarted)?",/.test(chunk)) {
    const { id, type } = JSON.parse(chunk);
    const ticket = JSON.parse(readFileSync(join(process.env.HOME, '.pi-continuation', `spawn-${id}.json`)));
    const marker = process.env.FIXTURE_ENROLLMENT_MARKER;
    if (ticket.replacementWaitId && !existsSync(marker + '-recover')) {
      if (type === 'enroll') writeFileSync(marker, id, { flag: 'wx' });
      if (replacementRestart !== 'committed') return true;
      this.removeAllListeners('data');
      this.on('data', data => {
        if (JSON.parse(data).accepted) {
          writeFileSync(marker + '-commit', id);
          uncertain = true;
        }
      });
      return write.call(this, chunk, ...args);
    }
  }
  if (process.env.FIXTURE_READER_HELD === '1' && typeof chunk === 'string' && /^\{"type":"enroll(?:-if-unstarted)?",/.test(chunk)) {
    const { id } = JSON.parse(chunk);
    const ticket = JSON.parse(readFileSync(join(process.env.HOME, '.pi-continuation', `spawn-${id}.json`)));
    if (ticket.role === 'read-only' && ticket.task.startsWith('Fixture held reader ')) {
      queueMicrotask(() => this.emit('error', new Error('Fixture reader enrollment reply unavailable')));
      return true;
    }
  }
  if (process.env.FIXTURE_ENROLLMENT_REPLY && typeof chunk === 'string' && /^\{"type":"enroll(?:-if-unstarted)?",/.test(chunk)) {
    const { id, type } = JSON.parse(chunk);
    const ticket = JSON.parse(readFileSync(join(process.env.HOME, '.pi-continuation', `spawn-${id}.json`)));
    if (ticket.role === 'writer') {
      const marker = process.env.FIXTURE_ENROLLMENT_MARKER;
      if (process.env.FIXTURE_ENROLLMENT_REPLY.startsWith('restart')) {
        if (existsSync(marker + '-recover')) return write.call(this, chunk, ...args);
        if (type === 'enroll') writeFileSync(marker, id, { flag: 'wx' });
        if (process.env.FIXTURE_ENROLLMENT_REPLY !== 'restart-committed') return true;
        this.removeAllListeners('data');
        this.on('data', data => {
          if (JSON.parse(data).accepted) {
            writeFileSync(marker + '-commit', id);
            uncertain = true;
          }
        });
        return write.call(this, chunk, ...args);
      }
      if (type !== 'enroll') return write.call(this, chunk, ...args);
      try { writeFileSync(marker, id, { flag: 'wx' }); }
      catch (error) { if (error.code === 'EEXIST') return write.call(this, chunk, ...args); throw error; }
      if (process.env.FIXTURE_ENROLLMENT_REPLY === 'unstarted') return true;
      // Let the exact child handle and commit enrollment; discard only its reply.
      this.removeAllListeners('data');
      this.on('data', () => {});
    }
  }
  return write.call(this, chunk, ...args);
};
''')
        env.update(NODE_OPTIONS=f'--require={hook}', FIXTURE_ENROLLMENT_REPLY=model.enrollment_reply or '',
                   FIXTURE_READER_HELD='1' if model.reader_fresh_held else '',
                   FIXTURE_OWNER_RESUME_REPLY=model.owner_resume_reply or '',
                   FIXTURE_REPLACEMENT_ENROLLMENT_RESTART=model.replacement_enrollment_restart or '',
                   FIXTURE_ENROLLMENT_MARKER=str(root/'enrollment-fault-id'))
    def cli(*args):
        proc = subprocess.run([herdr, *args], cwd=work, env=env, text=True, capture_output=True, timeout=40)
        if proc.returncode:
            raise RuntimeError(f'{args}: {proc.stdout} {proc.stderr}')
        return json.loads(proc.stdout)['result'] if proc.stdout.strip().startswith('{') else None

    for binary, expected in ((herdr, '0.9.5'), (pi, pi_version)):
        version = subprocess.check_output([binary, '--version'], cwd=work, env=env, text=True).strip()
        if version.split()[-1] != expected:
            raise RuntimeError(f'Expected {expected} for {binary}; got {version}')
    subprocess.run(['git', 'init', '-q'], cwd=work, env=env, check=True)
    target = work/'risk-analytics' if nested else work
    if nested:
        target.mkdir()
        subprocess.run(['git', 'init', '-q'], cwd=target, env=env, check=True)
    if automatic_rollover:
        (target/'example.txt').write_text('reviewed fixture text\n')
        subprocess.run(['git', 'add', 'example.txt'], cwd=target, env=env, check=True)
    if worktree_choice or parallel_assignment or automatic_rollover or model.settled_absent_writer:
        subprocess.run(['git', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
                        'commit', '-q', '--allow-empty', '-m', 'Native fixture base'], cwd=target, env=env, check=True)
    if automatic_rollover:
        model.revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=target, env=env, text=True).strip()
        remote = root/'fixture.git'
        subprocess.run(['git', 'init', '--bare', '-q', remote], cwd=target, env=env, check=True)
        subprocess.run(['git', 'remote', 'add', 'fixture', remote], cwd=target, env=env, check=True)
    model.task = TASK + (' in risk-analytics.' if nested else '')
    if model.file_prerequisite == 'approval':
        (profile/'extensions').mkdir()
        (profile/'extensions/fixture-permission.js').write_text('''export default pi => pi.registerTool({
          name: 'fixture_permission', label: 'Fixture permission', description: 'Probe an ordinary native approval.',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          async execute(_id, _args, _sig, _update, ctx) {
            const allowed = await ctx.ui.confirm('Fixture permission?', 'This is unrelated to supplying files.');
            return { content: [{ type: 'text', text: allowed ? 'Allowed' : 'Denied' }] };
          }
        });''')
    if model.ordinary_delegate:
        (profile/'extensions').mkdir(exist_ok=True)
        (profile/'extensions/fixture-input-source.js').write_text('''import { appendFileSync } from 'node:fs';
        export default pi => pi.on('input', (event) => {
          if (event.text.startsWith('Start a fixture reader on ')) {
            appendFileSync(process.env.HOME + '/fixture-input-source.jsonl', JSON.stringify(event) + '\\n');
          }
        });''')
    (profile/'settings.json').write_text(json.dumps(dict(packages=[str(package)], defaultProvider='fixture',
                                                       defaultModel='fixture', defaultThinkingLevel='off')))
    default_model = {'id': 'fixture', 'name': 'Fixture', 'reasoning': False, 'input': ['text'],
                     'contextWindow': 8192, 'maxTokens': 1024, 'cost': dict(input=0, output=0, cacheRead=0, cacheWrite=0)}
    fixture_models = [default_model]
    if model.delegate_model:
        fixture_models.append(dict(default_model, id='reader', name='Fixture Reader'))
    (profile/'models.json').write_text(json.dumps({'providers': {'fixture': {
        'baseUrl': f'http://127.0.0.1:{model.server_port}/v1', 'api': 'openai-completions',
        'apiKey': 'fixture-not-secret', 'models': fixture_models}}}))
    bash = shutil.which('bash')
    if not bash:
        raise RuntimeError('Native check requires Bash on PATH')
    (home/'.bashrc').write_text('if [ -n "$PI_CONTINUATION_SPAWN" ]; then\n'
                               '  sleep 3 && printf "%s\\n" "$PI_CONTINUATION_SPAWN" > "$HOME/slow-shell-ready"\n'
                               'fi\n')
    def write_config(width):
        (config/'config.toml').write_text('''onboarding = false
[terminal]
default_shell = %s
shell_mode = "non_login"
[update]
version_check = false
manifest_check = false
[session]
resume_agents_on_restore = false
[ui]
sidebar_width = %d
sidebar_min_width = %d
sidebar_max_width = %d
[ui.sound]
enabled = false
[ui.sidebar.agents]
row_gap = 1
rows = [["state_icon", "state_text", "workspace"], ["agent"], ["$pi_continuation"]]
''' % (json.dumps(bash), width, width, width))
    write_config(42)
    cli('integration', 'install', 'pi')
    with (root/'server.log').open('w+') as log:
        server = subprocess.Popen([herdr, 'server'], cwd=work, env=env, stdin=subprocess.DEVNULL,
                                  stdout=log, stderr=log)
        panes = []
        try:
            until('isolated server socket', lambda: (config/'herdr.sock').exists())
            ws = cli('workspace', 'create', '--label', 'Startup fixture', '--cwd', str(work))
            supervisor = ws['root_pane']['pane_id']
            worker_cwd = work
            if model.file_prerequisite == 'nested':
                worker_cwd = work/'subdirectory'
                worker_cwd.mkdir()
            planner = cli('pane', 'split', supervisor, '--direction', 'down', '--cwd', str(worker_cwd))['pane']['pane_id']
            panes.extend([supervisor, planner])
            def shell_alone(pane):
                info = cli('pane', 'process-info', '--pane', pane)['process_info']
                shell = info.get('shell_pid')
                processes = info.get('foreground_processes', [])
                return (shell and info.get('foreground_process_group_id') == shell and len(processes) == 1
                        and processes[0]['pid'] == shell and processes[0]['name'] == 'bash')

            for name, pane in [('smoke-supervisor', supervisor), ('smoke-planner', planner)]:
                until(f'{name} shell available', lambda: shell_alone(pane))
                cli('agent', 'start', name, '--kind', 'pi', '--pane', pane)
            def visible(pane):
                return subprocess.check_output([herdr, 'pane', 'read', pane, '--source', 'visible'],
                                               cwd=work, env=env, text=True, timeout=8)
            def select_menu(pane, action, first='Delivery preferences'):
                def choices():
                    lines = [line.strip() for line in visible(pane).splitlines()]
                    if f'→ {first}' not in lines:
                        return None
                    start = lines.index(f'→ {first}')
                    if action == first:
                        return 0
                    return lines[start:].index(action) if action in lines[start:] else None
                steps, = until(f'menu offers {action}', lambda: (steps,) if (steps := choices()) is not None else None)
                cli('agent', 'send-keys', pane, *(['down'] * steps), 'enter')

            def management_action(pane, action):
                cli('agent', 'prompt', pane, '/continuation')
                select_menu(pane, action)

            if command_picker:
                cli('pane', 'send-text', planner, '/cont')
                screen = until('native continuation autocomplete', lambda: text if
                               'Manage this session and known supervised workers' in (text := visible(planner)) else None)
                assert all(f'continuation-{part}' not in screen for part in
                           ('coordinator', 'delegate', 'owner', 'supervisor', 'worker'))
                cli('agent', 'send-keys', planner, 'esc', 'ctrl+u')
                cli('pane', 'send-text', planner, '/start-impl')
                until('native start autocomplete', lambda: 'Launch a supervised coordinating owner' in visible(planner))
                print('Native slash picker passed: /continuation and /start-implementation, no role-specific commands', flush=True)
                return
            state_dir = home/'.pi-continuation'
            state_path = state_dir/'supervisor.json'
            if model.reader_join_backlog:
                state_dir.mkdir(mode=0o700, exist_ok=True)
                orphan = model.orphan_worker_id
                checkpoint = work/'old-reader-checkpoint.md'
                checkpoint.write_text('Retained paused reader. Its old recipient has left.\n')
                recipient = dict(id=str(uuid.uuid4()), role='owner', sessionId=str(uuid.uuid4()),
                                 sessionFile=str(work/'old-recipient.jsonl'), paneId='old:p2')
                old = dict(workerId=orphan, route='old', paused=True, sessionId=str(uuid.uuid4()),
                           sessionFile=str(work/'old-reader.jsonl'), paneId='old:p1', checkpoint=str(checkpoint),
                           recipient=recipient)
                (state_dir/f'worker-{orphan}.json').write_text(json.dumps(old))
                (state_dir/f'observation-{orphan}.json').write_text(json.dumps(dict(schemaVersion=1, version=1,
                    session=dict(id=old['sessionId'], file=old['sessionFile']), outcome='unknown', stop=None, hold=True)))
                pending_notices = {}
                for _ in range(10):
                    notice = str(uuid.uuid4())
                    pending_notices[notice] = dict(id=notice, workerId=orphan, route='old', kind='blocker',
                                                   status='pending', text='Retained notice.', recipient=recipient)
                state_path.write_text(json.dumps(dict(paused=True, acceptStarts=False,
                                                      routes={'old': {'paused': False}}, workers={orphan: old},
                                                      notices=pending_notices)))
            if no_supervisor:
                assert not state_path.exists()
            else:
                checkpoint = work/'fixture-checkpoint.md'
                checkpoint.write_text('Already-agreed fixture work, still paused.\n')
                task = 'Initial pinned checkpoint fixture task. Reply with one sentence.'
                model.allow_response.set()
                management_action(supervisor, 'Start supervisor here')
                until('supervisor confirmation', lambda: 'Start continuation supervisor?' in visible(supervisor))
                cli('agent', 'send-keys', supervisor, 'enter')
                until('active supervisor', lambda: state_path.exists() and json.loads(state_path.read_text())['acceptStarts'])
            def join_supervision(pane):
                management_action(pane, 'Join this session to supervision')

            if model.late_worker_join:
                join_supervision(planner)
                until('worker join confirmation', lambda: 'Start worker supervision?' in visible(planner))
                cli('agent', 'send-keys', planner, 'enter')
                frames = root/'worker-join-frames'
                frame = until('single join request', lambda: json.loads(frames.read_text()) if frames.exists() else None)
                worker_id = frame['workerId']
                observation = state_dir/f'observation-{worker_id}.json'
                read_observation = lambda: json.loads(observation.read_text())
                if baseline:
                    until('v0.7.24 timeout', lambda: 'start worker failed (IPC_TIMEOUT)' in visible(planner))
                elif model.late_worker_join != 'slow':
                    until('unconfirmed join hold', lambda: read_observation().get('pendingJoin') == frame['nonce'])
                    if model.late_worker_join == 'interrupt':
                        cli('agent', 'send-keys', planner, 'esc')
                        until('independent interruption', lambda: read_observation().get('holdReason') == 'interruption')
                binding = until('exact durable commit', lambda: json.loads(state_path.read_text())['workers'].get(worker_id))
                session = cli('agent', 'get', planner)['agent']['agent_session']['value']
                assert binding['lastStartNonce'] == frame['nonce'] and binding['sessionFile'] == session
                if baseline:
                    assert read_observation()['holdReason'] == 'restored'
                    print('Native baseline: IPC_TIMEOUT and retained hold despite subsequent exact commit.', flush=True)
                elif model.late_worker_join == 'interrupt':
                    assert read_observation()['holdReason'] == 'interruption'
                    assert 'Worker supervision started;' not in visible(planner)
                    print('Native independent interruption survives the exact late commit.', flush=True)
                else:
                    until('supervision active without rejoining', lambda: 'Worker supervision started;' in visible(planner))
                    assert not read_observation()['hold'] and not read_observation().get('pendingJoin')
                    assert 'start worker failed' not in visible(planner)
                    print('Native worker joined once and became supervised without any recovery input.', flush=True)
                assert len(frames.read_text().splitlines()) == 1
                return

            if model.reader_wait:
                join_supervision(planner)
                until('coordinator join confirmation', lambda: 'Start worker supervision?' in visible(planner))
                cli('agent', 'send-keys', planner, 'enter')
                worker = until('exact coordinator joined', lambda: next(iter(json.loads(state_path.read_text())['workers'].values()), None))
                worker_id = worker['workerId']
                for i in range(2):
                    pane = cli('pane', 'split', planner, '--direction', 'right', '--cwd', str(work))['pane']['pane_id']
                    panes.append(pane)
                    model.reader_panes.append(pane)
                    until('reader shell ready', lambda: shell_alone(pane))
                    cli('agent', 'start', f'fixture-reader-{i}', '--kind', 'pi', '--pane', pane)
                    cli('agent', 'prompt', pane, f'Perform fixture reading {i}.')
                    until('exact reader working', lambda: (agent := cli('agent', 'get', pane)['agent'])['agent_status'] == 'working' and agent.get('agent_session'))
                    if evidence:
                        (evidence/f'reader-{i}.json').write_text(json.dumps(cli('agent', 'get', pane)['agent']))
                cli('agent', 'prompt', planner, 'Coordinate both fixture readers.')
                def state():
                    return json.loads(state_path.read_text())
                def repair():
                    return state().get('repair', {}).get(worker_id, {})
                if baseline:
                    until('old supervisor pauses after two unresolved wakeups', lambda: repair().get('failure') == 'Unresolved after corrective wake')
                    assert state()['workers'][worker_id]['paused']
                    for i, pane in enumerate(model.reader_panes):
                        model.release_reader[i].set()
                        until('baseline reader finishes', lambda: f'Fixture handoff {i} is ready.' in ' '.join(visible(pane).split()))
                    assert state()['workers'][worker_id]['paused'] and not state().get('resumed', {}).get(worker_id)
                    print('Native baseline: two unresolved assessments paused the coordinator; finished readers did not wake it.', flush=True)
                    return
                def observing(readers):
                    current = repair()
                    return current if [item['paneId'] for item in current.get('readers', [])] == readers else None
                for i in range(2):
                    wait = until(f'reader round {i} durably parked', lambda: observing(model.reader_panes[i:]))
                    assert not state()['workers'][worker_id]['paused']
                    assert state().get('resumed', {}).get(worker_id) != wait['stop']
                    model.release_reader[i].set()
                    until(f'reader round {i} wakes the coordinator', lambda: state().get('resumed', {}).get(worker_id) == wait['stop'])
                until('coordinator collected both results', lambda: READER_WORK_DONE in Path(worker['sessionFile']).read_text())
                assert not state()['workers'][worker_id]['paused']
                assert list(state()['workers']) == [worker_id], 'existing readers were never enrolled'
                assert Path(worker['sessionFile']).read_text().count('Continue the already approved assignment') == 2
                print('Native reader wait: two results woke the exact coordinator once each, without reader registration or a user restart.', flush=True)
                return

            if model.reload_worker_join:
                join_supervision(planner)
                until('worker join confirmation', lambda: 'Start worker supervision?' in visible(planner))
                cli('agent', 'send-keys', planner, 'enter')
                binding = until('exact worker joined', lambda: next(iter(json.loads(state_path.read_text())['workers'].values()), None))
                path = state_dir/f"observation-{binding['workerId']}.json"
                def observation():
                    return json.loads(path.read_text())
                cli('agent', 'prompt', planner, 'Complete the disposable fixture task.')
                until('native worker settles', lambda: observation()['outcome'] == 'completed' and not observation()['hold'])
                cli('pane', 'send-text', planner, '/reload')
                typing = until('reload typing fence', lambda: value if (value := observation()).get('parkedReport') else None)
                # Preserve the shape retained by the old post-commit join failure.
                retained = dict(typing, holdReason='restored', version=typing['version'] + 1)
                retained.pop('commandReport', None)
                replacement = path.with_suffix('.tmp')
                replacement.write_text(json.dumps(retained))
                replacement.replace(path)
                cli('agent', 'send-keys', planner, 'enter')
                until('Pi reload completed', lambda: 'Reloaded keybindings' in visible(planner))
                if baseline:
                    assert 'restore observation failed (INVALID_RECORD)' in visible(planner)
                    assert 'restore registration failed (UNEXPECTED)' in visible(planner)
                    print('Native baseline: exact retained observation fails both restore steps.', flush=True)
                    return
                cli('agent', 'prompt', planner, '/continuation')
                until('registration visible in the native management menu', lambda: 'Return this session to supervision' in
                      ' '.join(visible(planner).split()))
                assert 'restore observation failed' not in visible(planner)
                assert 'restore registration failed' not in visible(planner)
                saved = json.loads(state_path.read_text())['workers']
                assert list(saved) == [binding['workerId']]
                for key in ('sessionId', 'sessionFile', 'paneId', 'lastStartNonce', 'paused'):
                    assert saved[binding['workerId']][key] == binding[key], key
                assert observation() == retained, 'restore must not rewrite history or clear the retained hold'
                print('Native reload restored the same worker and exposed Return; retained hold and join nonce unchanged.', flush=True)
                return

            if model.file_prerequisite:
                join_supervision(planner)
                until('manual worker confirmation', lambda: 'Start worker supervision?' in visible(planner))
                cli('agent', 'send-keys', planner, 'enter')
                def state():
                    return json.loads(state_path.read_text())
                binding = until('manual worker joined', lambda: next(iter(state()['workers'].values()), None))
                worker_id = binding['workerId']
                wait_path = state_dir/f'prerequisite-{worker_id}.json'
                def observation():
                    return json.loads((state_dir/f'observation-{worker_id}.json').read_text())
                model.allow_response.set()
                cli('agent', 'prompt', planner, 'Fixture source inventory task. Look up two scans and build an independent index.')
                until('independent index then exact file wait', lambda: (work/'index.txt').exists() and wait_path.exists())
                waiting = json.loads(wait_path.read_text())
                assert waiting['status'] == 'waiting' and waiting['files'] == ['marriage.txt', 'burial.txt']
                if model.file_prerequisite == 'retry':
                    assert model.file_retry_sent
                    entries = [json.loads(line) for line in Path(binding['sessionFile']).read_text().splitlines()]
                    calls = [block for entry in entries if entry.get('message', {}).get('role') == 'assistant'
                             for block in entry['message']['content'] if block.get('type') == 'toolCall'
                             and block.get('name') == 'continuation_wait_for_files']
                    assert len(calls) == 1
                assert not state()['workers'][worker_id]['paused']
                for file, text in [('marriage.txt', 'I added marriage.txt.'), ('burial.txt', 'Unrelated fixture message.')]:
                    (work/file).write_text('Synthetic scan\n')
                    previous = observation()['stop']
                    cli('agent', 'prompt', planner, text)
                    until('partial or unrelated user input completed', lambda:
                          observation()['outcome'] == 'completed' and observation()['stop'] != previous)
                    cli('pane', 'send-text', supervisor, route)
                    assert json.loads(wait_path.read_text()) == waiting and not (work/'looked-up.txt').exists()
                cli('agent', 'prompt', planner, 'Here are the two source scans: marriage.txt and burial.txt.')
                if model.file_prerequisite == 'approval':
                    until('native permission has not been answered', lambda: 'Fixture permission?' in visible(planner)
                          and observation().get('hold'))
                    assert json.loads(wait_path.read_text()) == waiting and not (work/'looked-up.txt').exists()
                    print('Native file supply does not answer an open permission prompt or clear the wait', flush=True)
                    return
                until('same worker continued after verified supply', lambda: (work/'looked-up.txt').exists())
                supplied = json.loads(wait_path.read_text())
                assert supplied['status'] == 'supplied' and supplied['stop'] == waiting['stop']
                assert supplied['suppliedStop'] != waiting['stop'] and not state()['workers'][worker_id]['paused']
                assert list(state()['workers']) == [worker_id]
                assert Path(binding['sessionFile']).read_text().count('Continue the already approved assignment') == 2
                print('Native file wait passed: independent work, partial and unrelated inputs refused, exact supply resumes once without Return', flush=True)
                return
            if read_only_menu:
                join_supervision(planner)
                until('worker join confirmation', lambda: 'Start worker supervision?' in visible(planner))
                cli('agent', 'send-keys', planner, 'enter')
                binding = until('worker joined', lambda: next(iter(json.loads(state_path.read_text())['workers'].values()), None))
                path = state_dir/f"observation-{binding['workerId']}.json"
                model.allow_response.set()
                cli('agent', 'prompt', planner, 'Read-only menu fixture task. Reply with one sentence.')
                def settled():
                    report = json.loads(path.read_text())
                    return report if report['outcome'] == 'completed' and not report['hold'] else None
                before = until('settled worker report', settled)
                for closing in ('Close', 'Escape'):
                    cli('pane', 'send-text', planner, '/continuation')
                    cli('pane', 'send-keys', planner, 'enter')
                    until('provisional hold while menu is open', lambda: 'Current workers (1)' in visible(planner)
                          and json.loads(path.read_text()).get('holdReason') == 'typing')
                    if closing == 'Close':
                        select_menu(planner, 'Close')
                        after = until('same settled stop restored without a hold', settled, 5)
                        assert after['stop'] == before['stop'] and after['finalReply'] == before['finalReply']
                    else:
                        cli('pane', 'send-keys', planner, 'esc')
                        until('Escape remains an interruption', lambda: json.loads(path.read_text()).get('holdReason') == 'interruption')
                print('Native read-only menu passed: Close restores only the parked stop; Escape remains held', flush=True)
                return
            if pinned_checkpoint:
                cli('agent', 'prompt', planner, '/continuation')
                select_menu(planner, 'Register with an existing checkpoint')
                until('checkpoint input', lambda: 'Enter the path to an existing checkpoint file' in visible(planner))
                cli('pane', 'send-text', planner, str(checkpoint))
                cli('agent', 'send-keys', planner, 'enter')
                select_menu(planner, 'Send an initial task', first='Observe only')
                until('initial task input', lambda: 'Enter the exact initial task' in visible(planner))
                cli('pane', 'send-text', planner, task)
                cli('agent', 'send-keys', planner, 'enter')
                until('pinned worker confirmation', lambda: 'Register continuation worker?' in visible(planner))
                assert not list(state_dir.glob('ready-*.json'))
                cli('agent', 'send-keys', planner, 'enter')
                ready = until('pinned worker ready', lambda: next(state_dir.glob('ready-*.json'), None))
                worker_id = ready.stem.removeprefix('ready-')
                record = json.loads((state_dir/f'worker-{worker_id}.json').read_text())
                assert record['checkpoint'] == str(checkpoint) and record['paused']
                path = state_dir/f'observation-{worker_id}.json'
                until('matching initial run observed and settled', lambda: (observation := json.loads(path.read_text()))
                      and not observation.get('bootstrapPending') and observation['outcome'] == 'completed')
                assert Path(record['sessionFile']).read_text().count(task) == 1
                assert not state_path.exists() or json.loads(state_path.read_text())['workers'] == {}
                print('Native pinned registration passed: exact initial task sent once, still paused and not joined', flush=True)
                if no_supervisor:
                    management_action(supervisor, 'Claim supervisor for manual bindings')
                    until('manual claim confirmation', lambda: 'Start continuation supervisor?' in visible(supervisor))
                    cli('agent', 'send-keys', supervisor, 'enter')
                    until('manual claim committed', lambda: state_path.exists())
                    claimed = json.loads(state_path.read_text())
                    assert claimed['paused'] and not claimed['acceptStarts'] and not claimed['workers']
                    until('supervisor settled', lambda: cli('agent', 'get', supervisor)['agent']['agent_status'] in ('idle', 'done'))
                    management_action(supervisor, 'Manual supervisor controls')
                    select_menu(supervisor, 'Bind a pinned worker', first='Show supervisor status')
                    until('worker ID input', lambda: 'Enter the exact worker ID' in visible(supervisor))
                    cli('pane', 'send-text', supervisor, worker_id)
                    cli('agent', 'send-keys', supervisor, 'enter')
                    until('workspace ID input', lambda: 'workspace ID' in visible(supervisor))
                    route = cli('agent', 'get', planner)['agent']['workspace_id']
                    cli('agent', 'send-keys', supervisor, 'enter')
                    until('exact pinned worker confirmation', lambda: 'Register exact worker?' in visible(supervisor))
                    cli('agent', 'send-keys', supervisor, 'enter')
                    binding = until('worker bound', lambda: json.loads(state_path.read_text())['workers'].get(worker_id))
                    assert binding['paused'] and binding['checkpoint'] == str(checkpoint) and binding['route'] == route
                    assert json.loads(state_path.read_text())['routes'][route]['paused']
                    print('Native manual supervisor passed: claim and pinned binding kept Join disabled and scopes paused', flush=True)
                return
            if manual_coordinator:
                cli('agent', 'prompt', planner, '/continuation')
                select_menu(planner, 'Register manual coordinator')
                select_menu(planner, 'Non-writing coordinating owner', first='Notice recipient')
                until('manual owner confirmation', lambda: 'Register non-writing owner?' in visible(planner))
                assert not list(state_dir.glob('coordinator-*.json'))
                cli('agent', 'send-keys', planner, 'enter')
                until('registered owner', lambda: 'registered' in visible(planner))
                record_path, = state_dir.glob('coordinator-*.json')
                record = json.loads(record_path.read_text())
                assert record['role'] == 'owner' and record['paneId'] == planner
                assert json.loads(state_path.read_text())['workers'] == {}
                until('planner settled', lambda: cli('agent', 'get', planner)['agent']['agent_status'] in ('idle', 'done'))
                join_supervision(planner)
                until('independent join confirmation', lambda: 'Start worker supervision?' in visible(planner))
                cli('agent', 'send-keys', planner, 'enter')
                binding = until('manual owner joined', lambda: next(iter(json.loads(state_path.read_text())['workers'].values()), None))
                assert binding['role'] == 'owner' and binding['coordinatorId'] == record['id']
                assert binding['sessionId'] == record['sessionId'] and binding['sessionFile'] == record['sessionFile']
                print('Native manual owner passed: registration and join separately confirmed for the same exact session', flush=True)
                return
            if model.reader_fresh_held:
                def entries():
                    return {path: json.loads(path.read_text()) for path in
                            state_dir.glob('spawn-????????-????-????-????-????????????.json')}
                def delivered(text, session_file):
                    journal = Path(session_file)
                    return journal.exists() and any(entry.get('customType') == 'pi-continuation-report-mail' and
                        text in entry.get('content', '') for entry in map(json.loads, journal.read_text().splitlines()))
                cli('pane', 'send-text', planner, 'Prepare the older read-only queue fixture.')
                cli('pane', 'send-keys', planner, 'enter')
                old_count = 2 if model.reader_handoff else 3
                until('confirm older queue', lambda: f'Run this read-only queue in {old_count} readers?' in ' '.join(visible(planner).split()))
                cli('pane', 'send-keys', planner, 'enter')
                until('two native enrollment attempts become held', lambda: sum(ticket['status'] == 'held'
                      for ticket in entries().values()) == 2, 60)
                healthy_count = 2 if model.reader_multi_departure else 1
                if model.reader_handoff:
                    until('old holds are settled', lambda: cli('agent', 'get', planner)['agent']['agent_status'] in ('idle', 'done'))
                    cli('pane', 'send-text', planner, 'Prepare a completed reader for handoff.')
                    cli('pane', 'send-keys', planner, 'enter')
                    title = 'Run this read-only queue in 2 readers?' if model.reader_multi_departure else 'Start this read-only reader?'
                    until('confirm separate healthy queue', lambda: title in ' '.join(visible(planner).split()))
                    cli('pane', 'send-keys', planner, 'enter')
                    until('separate healthy queue dispatches', lambda: sum(ticket['status'] == 'dispatched'
                          for ticket in entries().values()) == healthy_count, 60)
                original = entries()
                assert len(original) == 2 + healthy_count
                held = {path: path.read_bytes() for path, ticket in original.items() if ticket['status'] == 'held'}
                panes.extend(ticket['paneId'] for ticket in original.values())
                old_readers = [ticket for ticket in original.values() if ticket['status'] != 'held']
                old = old_readers[0]
                until('healthy old slot result reaches original requester', lambda:
                      delivered('Fixture old reader completed.', old['parent']['sessionFile']))
                assert all(not (state_dir/f"spawn-receipt-{original[path]['id']}.json").exists() for path in held)
                old_ids = {ticket['workerId'] for ticket in old_readers}
                if model.reader_departure:
                    until('old results durably delivered', lambda: old_ids <= {notice['workerId']
                          for notice in json.loads(state_path.read_text())['notices'].values() if notice['status'] == 'sent'})
                    if not model.reader_restart_attached:
                        cli('pane', 'close', planner)
                        panes.remove(planner)
                    if not (model.reader_restart_attached and baseline):
                        until('finished readers retained as explicit available capacity', lambda: old_ids <= {id for id, binding in
                              json.loads(state_path.read_text())['workers'].items() if binding.get('readerAvailable') and not binding['paused']})
                if model.reader_restart or model.reader_restart_baseline:
                    token = json.loads(state_path.read_text())['ownerToken']
                    cli('agent', 'send-keys', supervisor, 'ctrl+d')
                    until('original supervisor gracefully released', lambda: not (state_dir/'supervisor.lock').exists())
                    until('original supervisor pane shell available', lambda: shell_alone(supervisor))
                    cli('agent', 'start', 'fixture-restarted-supervisor', '--kind', 'pi', '--pane', supervisor)
                    management_action(supervisor, 'Start supervisor here')
                    until('replacement supervisor confirmation', lambda: 'Start continuation supervisor?' in visible(supervisor))
                    cli('agent', 'send-keys', supervisor, 'enter')
                    if model.reader_restart_baseline:
                        until('replacement supervisor paused previously available readers', lambda: (saved :=
                              json.loads(state_path.read_text()))['ownerToken'] != token and
                              all(saved['workers'][id]['paused'] for id in old_ids), 40)
                        assert entries() == original and all(path.read_bytes() == before for path, before in held.items())
                        print('Native restart baseline: after graceful supervisor replacement, finished readers became unavailable.', flush=True)
                        return
                    until('replacement supervisor owns the route', lambda: (saved := json.loads(state_path.read_text()))['ownerToken'] != token
                          and saved['acceptStarts'])
                    if not (model.reader_restart_attached and baseline):
                        until('replacement supervisor verifies only already available readers', lambda: (saved :=
                              json.loads(state_path.read_text()))['ownerToken'] != token and all(not saved['workers'][id]['paused'] and
                              saved['workers'][id].get('readerAvailable', {}).get('ownerToken') == saved['ownerToken'] for id in old_ids), 40)
                    assert entries() == original and all(path.read_bytes() == before for path, before in held.items())
                workspace = planner.split(':')[0]
                if model.reader_restart_attached:
                    fresh = planner
                    until('original requester remains ready', lambda: cli('agent', 'get', planner)['agent']['agent_status'] in ('idle', 'done'))
                else:
                    cli('tab', 'create', '--workspace', workspace, '--label', 'Fresh requester', '--cwd', str(work))
                    fresh, = [pane['pane_id'] for pane in cli('pane', 'list', '--workspace', workspace)['panes']
                              if pane['pane_id'] not in panes]
                    panes.append(fresh)
                    until('fresh requester shell available', lambda: shell_alone(fresh))
                    cli('agent', 'start', 'fixture-fresh-requester', '--kind', 'pi', '--pane', fresh)
                cli('pane', 'send-text', fresh, 'Use an eligible reader from this fresh pane. Do not create a pane.')
                cli('pane', 'send-keys', fresh, 'enter')
                if model.reader_restart_attached and baseline:
                    until('old source refuses reuse in the still-live requester', lambda:
                          'No eligible existing fixture/reader reader is attached to this session. No pane started.' in
                          ' '.join(visible(fresh).split()))
                    assert entries() == original
                    print('Native attached restart baseline: original requester cannot reuse its own finished readers.', flush=True)
                    return
                if model.reader_handoff:
                    pane_ids = lambda: {pane['pane_id'] for pane in cli('pane', 'list', '--workspace', workspace)['panes']}
                    before_panes = pane_ids()
                    old_grant = state_dir/f"delegation-{old['grantId']}.json"
                    old_grant_before = old_grant.read_bytes()
                    title = 'Run this read-only queue in 2 readers?' if model.reader_multi_departure else 'Reuse your existing read-only reader?'
                    confirm = until('fresh requester sees a handoff, not a launch', lambda: text if
                                    title in (text := ' '.join(visible(fresh).split())) else None)
                    assert f'{healthy_count} existing; 0 new.' in confirm
                    assert model.reader_restart_attached or 'future results here.' in confirm
                    cli('pane', 'send-keys', fresh, 'enter')
                    fresh_session = cli('agent', 'get', fresh)['agent']['agent_session']['value']
                    until('fresh result reaches the fresh requester', lambda: delivered('Fixture fresh reader completed.', fresh_session))
                    if model.reader_multi_departure:
                        until('fresh sibling result reaches the fresh requester', lambda: delivered('Fixture fresh sibling completed.', fresh_session))
                    assert entries() == original and pane_ids() == before_panes
                    assert old_grant.read_bytes() == old_grant_before
                    assert any('Fixture fresh reader completed.' in Path(ticket['child']['sessionFile']).read_text() for ticket in old_readers)
                    assert model.reader_restart_attached or not delivered('Fixture fresh reader completed.', old['parent']['sessionFile'])
                    workers = json.loads(state_path.read_text())['workers']
                    assert set(workers) == old_ids and all(worker['recipient']['sessionFile'] == fresh_session and
                              worker['readerAssignment']['grantId'] != old['grantId'] and not worker['paused']
                              for worker in workers.values())
                    assert all(path.read_bytes() == before for path, before in held.items())
                    context = ' after graceful supervisor replacement' if model.reader_restart else (
                              ' after the old requester closed' if model.reader_departure else '')
                    requester = 'same requester' if model.reader_restart_attached else 'new requester'
                    print(f'Native reader handoff{context}: {healthy_count} original reader(s), {requester}, zero new panes, two held attempts unchanged.', flush=True)
                    return
                until('reuse-only request has a precise no-reader result', lambda:
                      'No eligible existing fixture/reader reader is attached to this session. No pane started.' in
                      ' '.join(visible(fresh).split()))
                until('reuse-only request finished', lambda: cli('agent', 'get', fresh)['agent']['agent_status'] in ('idle', 'done'))
                assert entries() == original
                cli('pane', 'send-text', fresh, 'Use an eligible reader from this fresh pane. Create one if necessary and leave held readers untouched.')
                cli('pane', 'send-keys', fresh, 'enter')
                confirmation = until('fresh requester confirmation', lambda: text if
                                     'Start this read-only reader?' in (text := ' '.join(visible(fresh).split())) else None)
                assert '0 existing; 1 new.' in confirmation
                cli('pane', 'send-keys', fresh, 'enter')
                new = until('one fresh reader starts', lambda: next((ticket for path, ticket in entries().items()
                            if path not in original and ticket['status'] == 'dispatched'), None), 40)
                panes.append(new['paneId'])
                until('fresh result reaches the fresh requester', lambda:
                      delivered('Fixture fresh reader completed.', new['parent']['sessionFile']))
                assert old['parent']['sessionFile'] != new['parent']['sessionFile']
                assert len(entries()) == 4 and len(json.loads(state_path.read_text())['workers']) == 2
                assert all(path.read_bytes() == before for path, before in held.items())
                assert all(not (state_dir/f"spawn-receipt-{original[path]['id']}.json").exists() for path in held)
                assert not delivered('Fixture fresh reader completed.', old['parent']['sessionFile'])
                print('Native fresh requester: healthy old reader remains attached; two real held attempts unchanged; one authorized new reader completed.', flush=True)
                return
            if model.supervised_reader_queue:
                join_supervision(planner)
                until('worker join confirmation', lambda: 'Start worker supervision?' in visible(planner))
                cli('agent', 'send-keys', planner, 'enter')
                until('worker joined', lambda: 'Worker supervision started;' in visible(planner))
                parent = next(w for w in json.loads(state_path.read_text())['workers'].values() if w['paneId'] == planner)
                model.requester_worker_id = parent['workerId']
                session = cli('agent', 'get', planner)['agent']['agent_session']['value']
                assert parent['paneId'] == planner and parent['sessionFile'] == session and not parent['paused']
                original_panes = {item['pane_id'] for item in cli('pane', 'list')['panes']}
                cli('agent', 'prompt', planner, 'Read three synthetic records in parallel. Use the fixture reader model and give the next record to whoever finishes first.')
                if baseline and not (model.slow_reader_enrollment or model.reader_join_backlog):
                    until('supervised requester refused before confirmation', lambda: 'No scoped delegation grant' in visible(planner))
                    assert not list(state_dir.glob('delegation-*.json')) and not list(state_dir.glob('spawn-*.json'))
                    assert {item['pane_id'] for item in cli('pane', 'list')['panes']} == original_panes
                    print('Native baseline: exact supervised requester cannot confirm an ordinary-chat queue.', flush=True)
                    return
                until('one inline reader queue confirmation', lambda: 'Run this read-only queue in 3 readers?' in visible(planner))
                assert not list(state_dir.glob('delegation-*.json')) and not list(state_dir.glob('spawn-*.json'))
                cli('agent', 'send-keys', planner, 'enter')
                def launch_tickets():
                    return [json.loads(path.read_text()) for path in state_dir.glob('spawn-????????-*.json')]
                if baseline and model.reader_join_backlog:
                    first = until('the first reader held after queue starvation', lambda: next((t for t in launch_tickets()
                                  if t['key'] == 'supervised-queue/1' and t['status'] == 'held'), None), 55)
                    screen = subprocess.check_output([herdr, 'pane', 'read', first['paneId'],
                                                      '--source', 'recent-unwrapped', '--lines', '45'],
                                                     cwd=work, env=env, text=True, timeout=8)
                    assert 'IPC_TIMEOUT' in ''.join(screen.split()), screen
                    assert not (state_dir/f"spawn-receipt-{first['id']}.json").exists()
                    assert json.loads(state_path.read_text())['notices'] == pending_notices
                    print('Native backlog baseline: first delegated Join timed out with old notices unchanged.', flush=True)
                    return
                if baseline and model.slow_reader_enrollment:
                    def held_children():
                        tickets = launch_tickets()
                        return tickets if len(tickets) == 3 and all(t['status'] == 'held' for t in tickets) else None
                    tickets = until('three original readers held after inner join timed out', held_children, 65)
                    for ticket in tickets:
                        screen = subprocess.check_output([herdr, 'pane', 'read', ticket['paneId'],
                                                          '--source', 'recent-unwrapped', '--lines', '45'],
                                                         cwd=work, env=env, text=True, timeout=8)
                        assert 'IPC_TIMEOUT' in ''.join(screen.split()), screen
                        assert not (state_dir/f"spawn-receipt-{ticket['id']}.json").exists()
                    assert set(json.loads(state_path.read_text())['workers']) == {parent['workerId']}
                    print('Native v0.7.25 baseline: three delegated IPC timeouts, three held panes, no result or dispatch.', flush=True)
                    return
                if model.slow_reader_enrollment or model.reader_join_backlog:
                    def dispatched_children():
                        tickets = launch_tickets()
                        assert not any(t['status'] == 'held' for t in tickets), [(t['key'], t.get('failure')) for t in tickets]
                        return tickets if len(tickets) == 3 and all(t['status'] == 'dispatched' for t in tickets) else None
                    tickets = until('the three delayed joins dispatched without replay', dispatched_children, 65)
                    if model.slow_reader_enrollment:
                        frames = [json.loads(line) for line in (root/'worker-join-frames').read_text().splitlines()]
                        assert len(frames) == 3 and {frame['nonce'] for frame in frames} == {t['id'] for t in tickets}
                    else:
                        after = json.loads(state_path.read_text())
                        assert after['workers'][model.orphan_worker_id] == old
                        assert all(after['notices'][i] == value for i, value in pending_notices.items())
                    print('Native delayed delegated enrollment: all three original children joined once and dispatched.', flush=True)
                    # Observe enrollment independently of other children finishing
                    # while the original requester is still launching the queue.
                    model.release_reader[0].set()
                def results(count=4):
                    saved = json.loads(state_path.read_text())
                    sent = [n for n in saved['notices'].values() if n['status'] == 'sent' and n['kind'] == 'completion' and
                            n.get('recipient', {}).get('sessionFile') == session]
                    return (saved, sent) if len(sent) >= count else None
                saved, notices = until('all three original slots and follow-up delivered to the same worker', results, 55)
                assert len(notices) == 4 and len({n['workerId'] for n in notices}) == 3
                current_parent = saved['workers'][parent['workerId']]
                for key in ('paneId', 'terminalId', 'sessionId', 'sessionFile', 'checkpoint', 'route', 'lastStartNonce',
                            'role', 'recipient', 'coordinatorId', 'paused'):
                    assert current_parent.get(key) == parent.get(key), key
                assert len({item['pane_id'] for item in cli('pane', 'list')['panes']} - original_panes) == 3
                grants = [json.loads(path.read_text()) for path in state_dir.glob('delegation-*.json')]
                assert len(grants) == 1 and grants[0]['parent']['sessionFile'] == session
                assert grants[0]['requesterWorkerId'] == parent['workerId']
                assert all(n['recipient']['role'] == 'reader-inbox' for n in notices)
                tickets = launch_tickets()
                assert len(tickets) == 3 and all(t['model'] == 'fixture/reader' and t['status'] == 'dispatched' for t in tickets)
                journal = [json.loads(line) for line in Path(session).read_text().splitlines()]
                assert len([item for item in journal if item.get('customType') == 'pi-continuation-coordinator'
                            and item.get('data', {}).get('role') == 'reader-inbox']) == 1
                delivered_ids = {item.get('details', {}).get('noticeId') for item in journal
                                 if item.get('customType') == 'pi-continuation-report-mail'}
                assert delivered_ids == {notice['id'] for notice in notices}
                print('Native supervised requester: one confirmation, three exact readers and one refill; all results delivered to the original session.', flush=True)
                pane_ids = {item['pane_id'] for item in cli('pane', 'list')['panes']}
                until('requester settled after results', lambda: cli('agent', 'get', planner)['agent']['agent_status'] in ('idle', 'done'))
                cli('agent', 'prompt', planner, 'Reuse one of my finished readers. Do not start a new pane.')
                until('one inline reused-reader confirmation', lambda: 'Reuse your existing read-only reader?' in visible(planner))
                cli('agent', 'send-keys', planner, 'enter')
                _, reused_notices = until('reused reader returned its result to the original session', lambda: results(5))
                assert {n['workerId'] for n in reused_notices} == {n['workerId'] for n in notices}
                assert {item['pane_id'] for item in cli('pane', 'list')['panes']} == pane_ids
                print('Native supervised requester: reuse-only returned another result with no new pane.', flush=True)
                return

            if model.ordinary_delegate and baseline:
                agent = cli('agent', 'get', planner)['agent']
                journal = Path(agent['agent_session']['value'])
                model.allow_response.set()
                request = 'Start a fixture reader on fixture/reader under supervision.'
                def refusals():
                    if not journal.exists():
                        return 0
                    return sum('No scoped delegation grant' in line for line in journal.read_text().splitlines())
                cli('pane', 'send-text', planner, request)
                cli('pane', 'send-keys', planner, 'enter')
                until('first delegation refusal', lambda: refusals() == 1)
                until('requester finished first attempt',
                      lambda: cli('agent', 'get', planner)['agent']['agent_status'] in ('idle', 'done'))
                cli('agent', 'prompt', planner, request)
                until('second delegation refusal', lambda: refusals() == 2)
                inputs = [json.loads(line) for line in (home/'fixture-input-source.jsonl').read_text().splitlines()]
                assert len(inputs) == 2 and inputs[0] == inputs[1] and inputs[0]['source'] == 'interactive', inputs
                assert not list(state_dir.glob('delegation-*.json')) and not list(state_dir.glob('spawn-*.json'))
                assert not json.loads(state_path.read_text())['workers']
                print('Native ordinary delegation baseline: no launches; Herdr prompt and terminal submission produced identical interactive Pi input.', flush=True)
                return
            if model.ordinary_delegate:
                request = 'Start a fixture reader on fixture/reader under supervision.'
                if model.reader_refill:
                    request += ' Then reuse it to read the next synthetic record.'
                prompt = 'Run this read-only queue in one reader?' if model.reader_refill else 'Start this read-only reader?'
                model.allow_response.set()
                for accept in (False, True):
                    cli('pane', 'send-text', planner, request)
                    cli('pane', 'send-keys', planner, 'enter')
                    confirm = until('inline read-only confirmation', lambda: text if
                                    prompt in (text := visible(planner)) else None)
                    assert request in ' '.join(confirm.split()) and 'fixture/reader' in confirm
                    assert not list(state_dir.glob('delegation-*.json')) and not list(state_dir.glob('spawn-*.json'))
                    cli('pane', 'send-keys', planner, 'enter' if accept else 'escape')
                    if not accept:
                        until('cancelled request settles', lambda: 'No reader started.' in ' '.join(visible(planner).split()))
                        until('requester idle after cancellation',
                              lambda: cli('agent', 'get', planner)['agent']['agent_status'] in ('idle', 'done'))
                def dispatched_reader():
                    for ticket in state_dir.glob('spawn-????????-????-????-????-????????????.json'):
                        value = json.loads(ticket.read_text())
                        if value['status'] == 'dispatched':
                            return value
                reader = until('one inline-confirmed reader dispatched', dispatched_reader, 40)
                panes.append(reader['paneId'])
                journal = Path(reader['child']['sessionFile'])
                until('reader used the exact requested model', lambda: 'Fixture reader ran on reader.' in journal.read_text())
                assert reader['model'] == 'fixture/reader' and len(list(state_dir.glob('delegation-*.json'))) == 1
                binding, = json.loads(state_path.read_text())['workers'].values()
                requester = Path(reader['parent']['sessionFile'])
                assert binding['recipient']['role'] == 'reader-inbox' and binding['recipient']['sessionFile'] == str(requester)
                def sent_result():
                    return next((notice for notice in json.loads(state_path.read_text())['notices'].values()
                                 if notice['workerId'] == reader['workerId'] and notice['status'] == 'sent'), None)
                notice = until('result verified in the requesting session', sent_result, 40)
                if model.reader_refill:
                    until('second task completed in the original reader', lambda: 'Fixture second read completed.' in journal.read_text())
                    def delivered_reports():
                        return [entry for line in requester.read_text().splitlines() if
                                (entry := json.loads(line)).get('customType') == 'pi-continuation-report-mail']
                    reports = until('both results in the original requester', lambda: reports if
                                    len(reports := delivered_reports()) == 2 else None)
                    assert 'Fixture reader ran on reader.' in reports[0]['content']
                    assert 'Fixture second read completed.' in reports[1]['content']
                    assert journal.read_text().count('Next read-only task from your approved reader queue') == 1
                    assert len(list(state_dir.glob('spawn-????????-????-????-????-????????????.json'))) == 1
                    assert len(json.loads(state_path.read_text())['workers']) == 1
                    print('Native reader refill: one confirmation, two results, one exact reader and requester session.', flush=True)
                    until('requester finished processing the first queue',
                          lambda: cli('agent', 'get', planner)['agent']['agent_status'] in ('idle', 'done'))
                    request = 'Reuse my fixture reader from the completed queue.'
                    title = 'Reuse your existing read-only reader?'
                    if model.reader_multi:
                        request += ' Add one reader on the same model and refill the first free slot once.'
                        title = 'Run this read-only queue in 2 readers?'
                    else:
                        request += ' Do not create a pane.'
                    cli('pane', 'send-text', planner, request)
                    cli('pane', 'send-keys', planner, 'enter')
                    confirmation = until('confirm reuse of the existing reader', lambda: text if
                                         title in (text := visible(planner)) else None)
                    expected_slots = '1 existing; 1 new.' if model.reader_multi else '1 existing; 0 new.'
                    assert expected_slots in ' '.join(confirmation.split())
                    cli('pane', 'send-keys', planner, 'enter')
                    until('new scope delivered to the same reader', lambda: 'Fixture reused reader completed.' in journal.read_text())
                    expected = 5 if model.reader_multi else 3
                    if model.reader_multi:
                        partial = until('first free reader refills while sibling stays busy', lambda: reports if
                                        len(reports := delivered_reports()) == 4 else None)
                        assert 'Fixture shared refill completed.' in partial[-1]['content']
                        assert not any('Fixture extra slot completed.' in report['content'] for report in partial)
                        model.release_reader[0].set()
                    reports = until('all new results delivered to the original requester', lambda: reports if
                                    len(reports := delivered_reports()) == expected else None)
                    assert any('Fixture reused reader completed.' in report['content'] for report in reports[2:])
                    reader_count = 2 if model.reader_multi else 1
                    assert len(list(state_dir.glob('spawn-????????-????-????-????-????????????.json'))) == reader_count
                    assert len(json.loads(state_path.read_text())['workers']) == reader_count
                    if model.reader_multi:
                        assert sum('Fixture shared refill completed.' in report['content'] for report in reports[2:]) == 1
                        print('Native multi-reader queue: one reused pane, one new pane, and one shared refill.', flush=True)
                    else:
                        print('Native reader reuse: a new confirmed request used the existing exact reader and did not open a pane.', flush=True)
                    return
                entries = [json.loads(line) for line in requester.read_text().splitlines()]
                reports = [entry for entry in entries if entry.get('customType') == 'pi-continuation-report-mail']
                report, = reports
                assert report['details']['noticeId'] == notice['id'] and 'Fixture reader ran on reader.' in report['content']
                print('Native ordinary delegation: cancellation had no effect; one requested-model reader returned one result to the original session.', flush=True)
                return
            if manual_delegation or model.enrollment_reply in ('restart-unenrolled', 'restart-committed'):
                recovering = not manual_delegation
                cli('agent', 'prompt', planner, '/continuation')
                select_menu(planner, 'Authorize scoped delegation')
                until('delegation role selector', lambda: 'Choose the maximum role' in visible(planner))
                cli('agent', 'send-keys', planner, *(['down', 'enter'] if recovering else ['enter']))
                until('delegation scope input', lambda: 'Enter the agreed assignment scope' in visible(planner))
                role = 'writer' if recovering else 'read-only'
                scope = WRITER_TASK if recovering else 'Review only the disposable fixture.'
                cli('pane', 'send-text', planner, scope)
                cli('pane', 'send-keys', planner, 'enter')
                confirmation = until('delegation confirmation', lambda: text if
                                     'Authorize scoped supervised delegation?' in (text := visible(planner)) else None)
                assert f'Role ceiling: {role}' in confirmation and scope in confirmation
                assert not list(state_dir.glob('delegation-*.json'))
                cli('agent', 'send-keys', planner, 'enter')
                path = until('confirmed manual grant', lambda: next(state_dir.glob('delegation-*.json'), None))
                grant = json.loads(path.read_text())
                assert grant['role'] == role and grant['scope'] == scope and not grant['revoked']
                until('planner settled', lambda: cli('agent', 'get', planner)['agent']['agent_status'] in ('idle', 'done'))
                if model.delegate_model:
                    model.allow_response.set()
                    if not baseline:
                        cli('agent', 'prompt', planner, 'Start a fixture reader on fixture/missing under supervision.')
                        until('unavailable model reported', lambda: 'Fixture requester observed the delegation result.' in visible(planner))
                        assert 'Model fixture/missing is not available in Pi. No worker started.' in ' '.join(visible(planner).split())
                        assert not list(state_dir.glob('spawn-*.json'))
                        assert not json.loads(state_path.read_text())['workers']
                    cli('agent', 'prompt', planner, 'Start a fixture reader on fixture/reader under supervision.')
                    attempt_path = until('reader attempt', lambda: next(state_dir.glob('spawn-????????-????-????-????-????????????.json'), None))
                    reader = until('reader dispatched', lambda: value if (value := json.loads(attempt_path.read_text()))['status'] == 'dispatched' else None, 40)
                    panes.append(reader['paneId'])
                    expected = 'fixture' if baseline else 'reader'
                    journal = Path(reader['child']['sessionFile'])
                    until('reader used the expected API model', lambda: f'Fixture reader ran on {expected}.' in journal.read_text())
                    assert reader.get('model') == (None if baseline else 'fixture/reader')
                    assert json.loads(state_path.read_text())['workers'][reader['workerId']]['sessionFile'] == str(journal)
                    assert json.loads((state_dir/f"spawn-receipt-{reader['id']}.json").read_text())['status'] == 'sent'
                    print(f"Native delegated model: requested reader, observed {expected}; one enrolled delegate and sent receipt.", flush=True)
                    return
                if recovering:
                    model.allow_response.set()
                    cli('agent', 'prompt', planner, 'Start fixture delegation now.')
                    marker = root/'enrollment-fault-id'
                    spawn_id = until('original delegate attempt', lambda: marker.read_text() if marker.exists() else None)
                    ticket_path = state_dir/f'spawn-{spawn_id}.json'
                    receipt_path = state_dir/f'spawn-receipt-{spawn_id}.json'
                    def ticket():
                        return json.loads(ticket_path.read_text())
                    held = until('original attempt durably held', lambda: value if (value := ticket())['status'] == 'held' else None, 40)
                    panes.append(held['paneId'])
                    assert held['heldBeforeDispatch'] and not receipt_path.exists()
                    previous_workers = json.loads(state_path.read_text())['workers']
                    if model.enrollment_reply == 'restart-committed':
                        assert (root/'enrollment-fault-id-commit').read_text() == spawn_id
                        assert len(previous_workers) == 1, previous_workers
                        old_binding, = previous_workers.values()
                        assert old_binding['lastStartNonce'] == spawn_id and not old_binding['paused']
                    else:
                        assert not previous_workers
                    until('requester finished the original turn', lambda: ANSWER in visible(planner))
                    (root/'enrollment-fault-id-recover').touch()
                    # No new prompt or opt-in. Restart in the exact saved session.
                    info = cli('pane', 'process-info', '--pane', planner)['process_info']
                    processes = [proc for proc in info['foreground_processes'] if proc['pid'] != info['shell_pid']]
                    assert len(processes) == 1, info
                    os.kill(processes[0]['pid'], signal.SIGTERM)
                    until('original requester shell returned', lambda: shell_alone(planner))
                    cli('agent', 'start', 'resumed-fixture-planner', '--kind', 'pi', '--pane', planner,
                        '--', '--session', held['parent']['sessionFile'])
                    final = until('original attempt dispatched after requester restart',
                                  lambda: value if (value := ticket())['status'] == 'dispatched' else None)
                    assert final['id'] == held['id'] and final['child'] == held['child']
                    if previous_workers:
                        assert final['workerId'] == old_binding['workerId']
                    assert json.loads(receipt_path.read_text())['status'] == 'sent'
                    assert len(list(state_dir.glob('spawn-????????-????-????-????-????????????.json'))) == 1
                    model.allow_writer.set()
                    observation = state_dir/f"observation-{final['workerId']}.json"
                    until('recovered delegate completed', lambda: json.loads(observation.read_text())['outcome'] == 'completed')
                    entries = [json.loads(line) for line in Path(final['child']['sessionFile']).read_text().splitlines()]
                    assert sum(WRITER_TASK in json.dumps(entry) and entry.get('message', {}).get('role') == 'user'
                               for entry in entries) == 1
                    print(f'Native D26: {model.enrollment_reply}, original child completed one task after requester process restart', flush=True)
                    return
                cli('agent', 'prompt', planner, '/continuation')
                select_menu(planner, 'Revoke delegation')
                until('same grant revoked', lambda: json.loads(path.read_text()) == {**grant, 'revoked': True})
                assert json.loads(state_path.read_text())['workers'] == {}
                print('Native manual delegation passed: guarded read-only grant, explicit revoke, no worker enrollment', flush=True)
                return
            if delivery_preferences:
                cli('agent', 'prompt', planner, '/continuation')
                until('delivery menu entry', lambda: 'Delivery preferences' in visible(planner))
                cli('agent', 'send-keys', planner, 'enter')
                screen = until('delivery preferences view', lambda: visible(planner) if
                    'Push branch: Ask First' in visible(planner) else None)
                assert 'Start review: Automatic' in screen and 'Close review panes: Off' in screen
                if evidence: (evidence/'delivery-default-80.txt').write_text(screen)
                cli('agent', 'send-keys', planner, 'esc')
                assert not (state_dir/'delivery-preferences.json').exists()
                until('planner idle after preference cancel', lambda:
                    cli('agent', 'get', planner)['agent']['agent_status'] in ('idle', 'done'))
                cli('agent', 'prompt', planner, '/continuation')
                until('delivery menu reopened', lambda: 'Delivery preferences' in visible(planner))
                cli('agent', 'send-keys', planner, 'enter')
                until('default choices shown again', lambda: 'Push branch: Ask First' in visible(planner))
                cli('agent', 'send-keys', planner, 'down', 'down', 'enter')
                until('push preference choices', lambda: 'Push branch · Ask First' in visible(planner))
                cli('agent', 'send-keys', planner, 'enter')
                until('draft choice', lambda: 'Push branch: Automatic' in visible(planner))
                cli('agent', 'send-keys', planner, 'down', 'enter')
                until('fix preference choices', lambda: 'Fix review findings · Ask First' in visible(planner))
                cli('agent', 'send-keys', planner, 'enter')
                until('review-fix draft choice', lambda: 'Fix review findings: Automatic' in visible(planner))
                cli('agent', 'send-keys', planner, 'down', 'down', 'down', 'down', 'down', 'enter')
                def saved():
                    path = state_dir/'delivery-preferences.json'
                    if not path.exists(): return False
                    values = json.loads(path.read_text())['values']
                    return values['pushBranch'] == 'Automatic' and values['fixReviewFindings'] == 'Automatic'
                until('delivery preference saved', saved)
                # Native clients supply PTY dimensions; the fixture sidebar takes 42 columns.
                for width in (80, 40):
                    master, slave = pty.openpty()
                    fcntl.ioctl(master, termios.TIOCSWINSZ,
                                struct.pack('HHHH', 60, width + 42, 0, 0))
                    client = subprocess.Popen([herdr], cwd=work, env=env, stdin=slave,
                                              stdout=slave, stderr=slave, start_new_session=True,
                                              preexec_fn=lambda: fcntl.ioctl(0, termios.TIOCSCTTY, 0))
                    os.close(slave)
                    try:
                        until(f'{width}-column pane', lambda:
                            cli('pane', 'layout', '--pane', planner)['layout']['area']['width'] == width)
                        if width == 80:
                            cli('pane', 'focus', '--pane', supervisor, '--direction', 'down')
                            until('planner idle after preference save', lambda:
                                cli('agent', 'get', planner)['agent']['agent_status'] in ('idle', 'done'))
                            cli('agent', 'prompt', planner, '/continuation')
                            until('delivery menu at 80 columns', lambda: '→ Delivery preferences' in visible(planner))
                            cli('agent', 'send-keys', planner, 'enter')
                        screen = until(f'saved choices at {width} columns', lambda: visible(planner) if
                            'Push branch: Automatic' in visible(planner) else None)
                        assert 'Close review panes: Off' in screen
                        assert 'Fix review findings: Automatic' in ' '.join(screen.split())
                        if evidence: (evidence/f'delivery-saved-{width}.txt').write_text(screen)
                        if width == 40: cli('agent', 'send-keys', planner, 'esc')
                    finally:
                        client.terminate()
                        try: client.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            client.kill()
                            client.wait(timeout=5)
                        os.close(master)
                print('Native delivery menu passed: defaults, Escape, Save and 80/40-column views', flush=True)
                return
            previous_supervisor = None
            if restart_supervisor:
                previous_supervisor = json.loads(state_path.read_text())['ownerToken']
                cli('agent', 'send-keys', supervisor, 'ctrl+d')
                until('graceful supervisor release', lambda: not (state_dir/'supervisor.lock').exists())
                retained = json.loads(state_path.read_text())
                retained['routes']['fixture-held-route'] = {'paused': True, 'reason': 'Independent test route pause'}
                state_path.write_text(json.dumps(retained) + '\n')
            if paused_supervisor:
                management_action(supervisor, 'Pause global supervision')
                until('global pause confirmation', lambda: 'pause global?' in visible(supervisor))
                cli('agent', 'send-keys', supervisor, 'enter')
                until('global pause persisted', lambda: json.loads(state_path.read_text())['paused'])
            placement = '--new-space -- ' if new_space else ''
            if worktree_choice:
                occupied = cli('pane', 'split', planner, '--direction', 'right', '--cwd', str(target))['pane']['pane_id']
                panes.append(occupied)
                until('occupied checkout shell', lambda: shell_alone(occupied))
                cli('agent', 'start', 'smoke-existing', '--kind', 'pi', '--pane', occupied)
                join_supervision(occupied)
                until('independent worker confirmation', lambda: 'Start worker supervision?' in visible(occupied))
                cli('agent', 'send-keys', occupied, 'enter')
                until('independent live writer', lambda: len(json.loads(state_path.read_text())['workers']) == 1)
                cli('agent', 'prompt', planner, f'/start-implementation Implement W123-D05 in {target}.')
                screen = until('one exact worktree selection', lambda: visible(planner) if
                    'Create in current space' in visible(planner) else None)
                assert 'Repository:' in screen and 'Base:' in screen and 'Branch:' in screen and 'Path:' in screen
                assert 'Create in new space' in screen and 'Cancel' in screen
                cli('agent', 'send-keys', planner, 'esc')
                until('cancelled worktree choice', lambda: 'Worktree choice cancelled' in visible(planner))
                assert len(json.loads(state_path.read_text())['workers']) == 1
                assert not list(state_dir.glob('spawn-????????-????-????-????-????????????.json'))
                print('Native worktree choice passed: one exact selector and no effects on cancel', flush=True)
                return
            if preflight_recovery:
                claim_path = state_dir/f'delegation-writer-{hashlib.sha256(str(target).encode()).hexdigest()}.json'
                claim_path.write_text(json.dumps({'id': '11111111-1111-4111-8111-111111111111'}))
                cli('agent', 'prompt', planner, f'/start-implementation {placement}{model.task}')
                def refused_attempt():
                    attempts = list(state_dir.glob('spawn-????????-????-????-????-????????????.json'))
                    if not attempts: return None
                    record = json.loads(attempts[0].read_text())
                    return record if record['status'] == 'preflight-refused' else None
                refused = until('proved no-split owner refusal', refused_attempt)
                assert len(json.loads(state_path.read_text())['workers']) == 0
                claim_path.unlink()
                until('planner idle after refusal', lambda: cli('agent', 'get', planner)['agent']['agent_status'] in ('idle', 'done'))
                cli('agent', 'prompt', planner, '/reload')
                until('planner reload completed', lambda: 'Reloaded keybindings' in visible(planner))
                until('planner idle after reload', lambda: cli('agent', 'get', planner)['agent']['agent_status'] in ('idle', 'done'))
            cli('agent', 'prompt', planner, f'/start-implementation {placement}{model.task}')

            def dispatched(role):
                for f in state_dir.glob('spawn-????????-????-????-????-????????????.json'):
                    attempt = json.loads(f.read_text())
                    if attempt['role'] != role:
                        continue
                    if attempt['status'] == 'held':
                        raise AssertionError(attempt['failure'])
                    if attempt['status'] == 'dispatched':
                        return attempt
            attempt = until('owner assignment dispatched', lambda: dispatched('owner'), 50)
            if paused_supervisor:
                assert not json.loads(state_path.read_text())['paused']
                print('Native supervisor resume passed: one owner command, no second confirmation', flush=True)
            if no_supervisor or restart_supervisor:
                starts = list(state_dir.glob('supervisor-start-????????-????-????-????-????????????.json'))
                assert len(starts) == 1 and json.loads(starts[0].read_text())['status'] == 'ready'
                started = json.loads(starts[0].read_text())
                assert started['pane']['workspace_id'] != cli('agent', 'get', planner)['agent']['workspace_id']
                assert not (state_dir/'supervisor-start-pending.json').exists()
                if previous_supervisor:
                    state = json.loads(state_path.read_text())
                    assert state['ownerToken'] != previous_supervisor
                    assert state['routes']['fixture-held-route'] == {
                        'paused': True, 'reason': 'Independent test route pause'}
                panes.append(started['pane']['pane_id'])
                scenario = 'retained-state restart' if previous_supervisor else 'fresh bootstrap'
                print(f'Native supervisor {scenario} passed: dedicated space, one owner command', flush=True)
            if preflight_recovery:
                assert attempt['id'] == refused['id']
                assert len(list(state_dir.glob('spawn-????????-????-????-????-????????????.json'))) == 1
                print('Native preflight recovery passed: same scope/key after reload, one owner split', flush=True)
            panes.append(attempt['paneId'])
            assert (home/'slow-shell-ready').read_text().strip() == attempt['id']
            state = json.loads(state_path.read_text())
            assert list(state['workers']) == [attempt['workerId']], state['workers']
            owner = state['workers'][attempt['workerId']]
            assert owner['role'] == 'owner' and owner['paneId'] == attempt['paneId']
            assert owner['cwd'] == str(target) and attempt['child']['cwd'] == str(target), owner
            planner_info = cli('agent', 'get', planner)['agent']
            assert planner_info['cwd'] == str(work)
            if new_space:
                assert attempt['child']['workspaceId'] != planner_info['workspace_id']
                assert attempt['child']['workspaceId'] == owner['workspaceId']
                print('Native new-space owner passed: planner unchanged and target checkout preserved', flush=True)
            else:
                assert attempt['child']['workspaceId'] == planner_info['workspace_id']
            assert owner['sessionId'] == attempt['child']['sessionId'] and not owner['paused'], owner
            receipt = json.loads((state_dir/f"spawn-receipt-{attempt['id']}.json").read_text())
            assert receipt['status'] == 'sent', receipt
            model.allow_response.set()
            if model.enrollment_reply == 'restart':
                marker = root/'enrollment-fault-id'
                id = until('original native writer enrollment attempt', lambda: marker.read_text() if marker.exists() else None)
                original_path = state_dir/f'spawn-{id}.json'
                def held_enrollment():
                    ticket = json.loads(original_path.read_text())
                    return ticket if ticket['status'] == 'held' else None
                held = until('retained native writer enrollment', held_enrollment, 40)
                assert held['heldBeforeDispatch'] and not (state_dir/f'spawn-receipt-{id}.json').exists()
                owner_observation = state_dir/f"observation-{attempt['workerId']}.json"
                until('original requester settles', lambda: json.loads(owner_observation.read_text())['outcome'] == 'completed')
                (root/'enrollment-fault-id-recover').touch()
                info = cli('pane', 'process-info', '--pane', owner['paneId'])['process_info']
                pi_processes = [proc for proc in info['foreground_processes'] if proc['pid'] != info['shell_pid']]
                assert len(pi_processes) == 1, info
                os.kill(pi_processes[0]['pid'], signal.SIGTERM)
                until('original owner shell returned', lambda: shell_alone(owner['paneId']))
                cli('agent', 'start', 'resumed-fixture-owner', '--kind', 'pi', '--pane', owner['paneId'],
                    '--', '--session', owner['sessionFile'])
                until('restart preserves parent hold', lambda: 'Original delegate remains held' in visible(owner['paneId']))
                assert json.loads(original_path.read_text()) == held
                assert not (state_dir/f'spawn-receipt-{id}.json').exists()
                print('Native D26: requester process restart preserved supervisor hold and original unassigned child', flush=True)
                return
            writer_attempt = until('writer assignment dispatched', lambda: dispatched('writer'), 40)
            writer = writer_attempt['paneId']
            panes.append(writer)
            writer_binding = json.loads(state_path.read_text())['workers'][writer_attempt['workerId']]
            assert writer_binding['paneId'] == writer and writer_binding['sessionId'] == writer_attempt['child']['sessionId']
            assert writer_binding['cwd'] == str(target) and writer_attempt['child']['cwd'] == str(target)
            assert writer_binding['workspaceId'] == owner['workspaceId']
            assert writer_binding['recipient']['sessionId'] == owner['sessionId'] and not writer_binding['paused']
            receipt = json.loads((state_dir/f"spawn-receipt-{writer_attempt['id']}.json").read_text())
            assert receipt['status'] == 'sent', receipt
            until('Pi model response', lambda: ANSWER in Path(owner['sessionFile']).read_text())
            observation_path = state_dir/f"observation-{attempt['workerId']}.json"
            until('owner turn settled', lambda: json.loads(observation_path.read_text())['outcome'] == 'completed')
            settled_owner = json.loads(state_path.read_text())['workers'][attempt['workerId']]
            assert not settled_owner['paused'], settled_owner
            if model.enrollment_reply:
                assert (root/'enrollment-fault-id').read_text() == writer_attempt['id']
                assert writer_binding['lastStartNonce'] == writer_attempt['id']
                assert len([p for p in state_dir.glob('spawn-*.json') if p.name.count('-') == 5]) == 2
                model.allow_writer.set()
                path = state_dir/f"observation-{writer_attempt['workerId']}.json"
                until('recovered writer produced a completed report', lambda: json.loads(path.read_text())['outcome'] == 'completed')
                journal = Path(writer_binding['sessionFile']).read_text().splitlines()
                assert sum(WRITER_TASK in line and json.loads(line).get('message', {}).get('role') == 'user'
                           for line in journal) == 1
                print(f'Native D26: {model.enrollment_reply} enrollment recovered on the original writer, one assignment', flush=True)
                return
            if model.writer_task_question:
                owner_pane = owner['paneId']
                cli('pane', 'send-text', owner_pane, 'Unsubmitted owner draft')
                until('owner draft visible', lambda: 'Unsubmitted owner draft' in ' '.join(visible(owner_pane).split()))
                model.allow_writer.set()
                def get_question():
                    wait = json.loads(state_path.read_text())['ownerWaits'][owner['workerId']]
                    return wait.get('taskQuestion')
                question = until('exact settled writer question recorded', get_question)
                assert question['writerId'] == writer_attempt['workerId']
                time.sleep(.6)
                assert 'Writer question:' not in visible(owner_pane)
                cli('pane', 'send-text', owner_pane, ' stays here')
                until('draft remains editable', lambda: 'Unsubmitted owner draft stays here' in ' '.join(visible(owner_pane).split()))
                cli('pane', 'send-keys', owner_pane, 'ctrl+u')
                def picker_visible():
                    screen = ' '.join(visible(owner_pane).split())
                    return 'Writer question: Which format should the export use?' in screen and '→ Answer later' in screen
                until('native task question opens automatically', picker_visible)
                cli('pane', 'send-keys', owner_pane, 'esc')
                until('deferred question shortcut displayed', lambda: 'Ctrl+Shift+Y' in visible(owner_pane))
                time.sleep(.6)
                assert get_question() == question and not picker_visible()
                answer_receipt = state_dir/f"receipt-{question['id']}.json"
                assert not answer_receipt.exists()
                cli('pane', 'send-keys', owner_pane, 'ctrl+shift+y')
                until('deferred question reopens without slash command', picker_visible)
                if model.writer_task_question_paused:
                    management_action(supervisor, 'Manual supervisor controls')
                    select_menu(supervisor, 'Pause or activate a scope', first='Show supervisor status')
                    select_menu(supervisor, 'Worker', first='Global')
                    select_menu(supervisor, f"Writer · W123 · {writer_attempt['workerId']}",
                                first=f"Owner · W123 · {owner['workerId']}")
                    select_menu(supervisor, 'Pause', first='Pause')
                    until('writer pause confirmation', lambda: 'pause worker?' in visible(supervisor))
                    cli('agent', 'send-keys', supervisor, 'enter')
                    until('writer independently paused', lambda:
                          json.loads(state_path.read_text())['workers'][writer_attempt['workerId']]['paused'])
                cli('pane', 'send-keys', owner_pane, 'down', 'enter')
                if model.writer_task_question_paused:
                    until('selection refused after pause', lambda: 'No answer sent' in ' '.join(visible(owner_pane).split()))
                    assert get_question() == question and not answer_receipt.exists()
                    assert json.loads(state_path.read_text())['workers'][writer_attempt['workerId']]['paused']
                    assert 'Answer to your exact task question' not in Path(writer_binding['sessionFile']).read_text()
                    print('Native writer question did not lift a separate writer pause or deliver an answer', flush=True)
                    return
                until('exact answer has a sent receipt', lambda: answer_receipt.exists() and
                      json.loads(answer_receipt.read_text())['status'] == 'sent')
                session_file = Path(writer_binding['sessionFile'])
                until('exact writer journal has answer', lambda: 'it grants no new approval or scope.\\n\\nYAML' in session_file.read_text())
                until('owner waits on same writer', lambda: json.loads(state_path.read_text())['ownerWaits'][owner['workerId']] ==
                      {'kind': 'child', 'children': [writer_attempt['workerId']]})
                assert session_file.read_text().count('Answer to your exact task question') == 1
                print('Native writer question passed: draft deferred popup, Escape deferred, shortcut reopened, answer reached exact writer once', flush=True)
                return
            if planner_queue:
                before = json.loads(state_path.read_text())
                for position, scope in enumerate(['Update the documentation', 'Verify the example'], 1):
                    cli('agent', 'prompt', planner, f'Put {scope} after this assignment')
                    until(f'planner queue position {position}', lambda:
                          f'Queued in position {position}' in ' '.join(visible(planner).split()))
                after = json.loads(state_path.read_text())
                entries = after['assignmentQueues'][attempt['grantId']]
                assert [entry['scope'] for entry in entries] == ['Update the documentation', 'Verify the example']
                assert before['workers'] == after['workers']
                assert before['ownerWaits'] == after['ownerWaits']
                assert cli('agent', 'get', writer)['agent']['agent_status'] == 'working'
                print('Native planner queue passed: two ordered ordinary-chat entries, unchanged owner and writer', flush=True)
                return
            if parallel_assignment:
                alternative = root/'parallel-checkout'
                base = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=target, env=env, text=True).strip()
                cli('agent', 'prompt', planner, f'Start {model.task} Parallel assignment separately')
                def separate_choice():
                    screen = visible(planner)
                    if 'Create in new space' not in screen or 'Queue after the current assignment' not in screen:
                        return None
                    return screen
                screen = until('one queue or separate-tree choice', separate_choice)
                path = next(line.split('Path:', 1)[1].strip() for line in screen.splitlines() if 'Path:' in line)
                alternative = Path(path)
                assert str(base) in ' '.join(screen.split())
                cli('agent', 'send-keys', planner, 'down', 'enter')
                def parallel_bindings():
                    current = json.loads(state_path.read_text())['workers']
                    bindings = [binding for binding in current.values() if binding['cwd'] == str(alternative)]
                    return bindings if len(bindings) == 2 else None
                second = until('parallel owner and writer enrolled', parallel_bindings, 50)
                second_owner, = (binding for binding in second if binding.get('role') == 'owner')
                second_writer, = (binding for binding in second if binding.get('recipient', {}).get('id') == second_owner['coordinatorId'])
                for binding in (second_owner, second_writer):
                    panes.append(binding['paneId'])
                    until('parallel task received', lambda: (state_dir/f"spawn-receipt-{binding['delegationId']}.json").exists() and
                          json.loads((state_dir/f"spawn-receipt-{binding['delegationId']}.json").read_text())['status'] == 'sent')
                assert second_owner['workspaceId'] == second_writer['workspaceId'] != owner['workspaceId']
                assert cli('agent', 'get', writer)['agent']['agent_status'] == 'working'
                until('parallel writer working', lambda:
                      cli('agent', 'get', second_writer['paneId'])['agent']['agent_status'] == 'working')
                final = json.loads(state_path.read_text())['workers']
                assert final[owner['workerId']] == settled_owner
                assert final[writer_attempt['workerId']] == writer_binding
                scope = 'Queue this fixture against the original checkout'
                cli('agent', 'prompt', planner, f'Start {scope} separately')
                until('same-tree choice after parallel assignment', separate_choice)
                cli('agent', 'send-keys', planner, 'down', 'down', 'enter')
                until('queued against exact occupied checkout', lambda:
                      'Queued in position 1' in ' '.join(visible(planner).split()))
                queues = json.loads(state_path.read_text())['assignmentQueues']
                assert [entry['scope'] for entry in queues[attempt['grantId']]] == [scope]
                assert not queues.get(second_owner['coordinatorId'])
                print('Native parallel chat passed: distinct writers and the conflict picker queued against the original grant', flush=True)
                return
            if retained_rollover or automatic_rollover:
                scope = 'B: verify the next example.'
                cli('agent', 'prompt', planner, f'Put {scope} after this assignment')
                until('queued B in planner', lambda: 'Queued in position 1' in ' '.join(visible(planner).split()))
                model.allow_writer.set()
                writer_obs = state_dir/f"observation-{writer_attempt['workerId']}.json"
                until('original writer settled', lambda: json.loads(writer_obs.read_text())['outcome'] == 'completed')
                until('original writer idle', lambda: cli('agent', 'get', writer)['agent']['agent_status'] in ('idle', 'done'))
                until('original owner idle', lambda: cli('agent', 'get', owner['paneId'])['agent']['agent_status'] in ('idle', 'done'))
                if not automatic_rollover:
                    cli('agent', 'prompt', planner,
                        f'/start-implementation --options {json.dumps(dict(closeAssignment=attempt["grantId"]))} -- {scope}')
                def retained_started():
                    screen = ' '.join(visible(planner).split())
                    if 'Extension "command:start-implementation" error:' in screen:
                        raise AssertionError((screen, json.loads(state_path.read_text()), cli('agent', 'list')))
                    if automatic_rollover:
                        current = json.loads(state_path.read_text())
                        return attempt['grantId'] in current['closedAssignments'] and not current['retainedAssignments']
                    return 'Queued assignment started in the existing owner and writer panes.' in screen
                until('retained start acknowledged', retained_started, 55)
                current = json.loads(state_path.read_text())
                assert attempt['grantId'] in current['closedAssignments']
                for prior in (settled_owner, writer_binding):
                    after, = (binding for binding in current['workers'].values() if binding['paneId'] == prior['paneId'])
                    assert after['workerId'] != prior['workerId']
                    assert after['sessionId'] == prior['sessionId'] and after['sessionFile'] == prior['sessionFile']
                    receipt = json.loads((state_dir/f"spawn-receipt-{after['delegationId']}.json").read_text())
                    assert receipt == {'id': after['delegationId'], 'status': 'sent'}
                    until('B appears in retained session journal', lambda: scope in Path(after['sessionFile']).read_text())
                    assert Path(after['sessionFile']).read_text().count('New approved assignment.') == 1
                if automatic_rollover:
                    outcome = current['assignmentOutcomes'][attempt['grantId']]
                    assert outcome['revision'] == model.revision and outcome['review'] == ROLLOVER_REVIEW
                    pushed = subprocess.check_output(['git', '--git-dir', remote, 'rev-parse', 'refs/heads/verified-a'],
                                                     env=env, text=True).strip()
                    assert pushed == model.revision
                    print('Native automatic rollover passed: queue, scripted independent review, local Git delivery, exact A outcome, and B once without another human command', flush=True)
                else:
                    print('Native retained assignment passed: closed A and delivered B once to both original sessions', flush=True)
                return
            if model.owner_decision:
                wait = json.loads(state_path.read_text())['ownerWaits'][owner['workerId']]
                assert wait['kind'] == 'user'
                cli('agent', 'prompt', owner['paneId'], 'Unrelated fixture question, not a decision.')
                until('unrelated turn settles', lambda: Path(owner['sessionFile']).read_text().count(ANSWER) == 2 and
                      json.loads(observation_path.read_text())['outcome'] == 'completed')
                assert json.loads(state_path.read_text())['ownerWaits'][owner['workerId']] == wait
                if owner_decision_negative:
                    management_action(supervisor, 'Manual supervisor controls')
                    select_menu(supervisor, 'Pause or activate a scope', first='Show supervisor status')
                    select_menu(supervisor, 'Worker', first='Global')
                    select_menu(supervisor, f"Writer · W123 · {writer_attempt['workerId']}",
                                first=f"Owner · W123 · {owner['workerId']}")
                    select_menu(supervisor, 'Pause', first='Pause')
                    until('writer pause confirmation', lambda: 'pause worker?' in visible(supervisor))
                    cli('agent', 'send-keys', supervisor, 'enter')
                    until('writer independently paused', lambda: json.loads(state_path.read_text())['workers'][writer_attempt['workerId']]['paused'])
                writer_obs = state_dir/f"observation-{writer_attempt['workerId']}.json"
                receipt_path = state_dir/f"receipt-{wait['id']}.json"
                if busy_writer_decision:
                    until('exact writer working', lambda: cli('agent', 'get', writer)['agent']['agent_status'] == 'working'
                          and json.loads(writer_obs.read_text())['outcome'] == 'working')
                    cli('agent', 'prompt', owner['paneId'], 'fix the first only')
                    until('one selection saved while the writer is busy', lambda:
                          json.loads(state_path.read_text())['ownerWaits'][owner['workerId']].get('queuedDecision'))
                    assert not receipt_path.exists()
                    if model.absent_writer:
                        # Close only the disposable writer, after the real owner
                        # turn submitted its selection but before any delivery.
                        claims = list(state_dir.glob('delegation-writer-*.json'))
                        assert len(claims) == 1
                        claim = claims[0].read_bytes()
                        selected = json.loads(state_path.read_text())['ownerWaits'][owner['workerId']]['queuedDecision']
                        assert selected['writerId'] == writer_attempt['workerId']
                        capture_path = state_dir/f"decision-input-{selected['captureId']}.json"
                        capture = capture_path.read_bytes()
                        assert json.loads(capture)['answer'] == 'Fix finding 1 only:\nCorrect the synthetic index.'
                        intent_path = state_dir/f"intent-{wait['id']}.json"
                        assert not intent_path.exists()
                        if model.settled_absent_writer:
                            # Establish the recovery starting state without a
                            # race against delivery to the just-settled writer.
                            management_action(supervisor, 'Pause global supervision')
                            until('fixture pause confirmation', lambda: 'pause global?' in visible(supervisor))
                            cli('agent', 'send-keys', supervisor, 'enter')
                            until('fixture delivery suspended', lambda: json.loads(state_path.read_text())['paused'])
                            model.allow_writer.set()
                            until('old writer completed its prior task', lambda:
                                  json.loads(writer_obs.read_text())['outcome'] == 'completed' and
                                  cli('agent', 'get', writer)['agent']['agent_status'] in ('idle', 'done'))
                            settled = json.loads(writer_obs.read_text())
                            assert settled['stop'] and not settled['hold'] and not settled.get('bootstrapPending')
                            assert settled['session']['id'] == writer_binding['sessionId']
                            assert settled['finalReply'] == ANSWER
                            assert not json.loads(state_path.read_text())['inflight'].get(writer_attempt['workerId'])
                            assert json.loads((state_dir/f"spawn-receipt-{writer_attempt['id']}.json").read_text())['status'] == 'sent'
                            assert not intent_path.exists() and not receipt_path.exists()
                            checkpoint = Path(writer_binding['checkpoint'])
                            checkpoint_before = checkpoint.read_bytes()
                            original_tip = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=target, env=env)
                        cli('pane', 'close', writer)
                        until('writer absent from native pane and agent inventories', lambda:
                              not any(p['pane_id'] == writer for p in cli('pane', 'list')['panes']) and
                              not any(a.get('agent_session', {}).get('value') == writer_binding['sessionFile']
                                      for a in cli('agent', 'list')['agents']))
                        if model.owner_resume_paused:
                            management_action(supervisor, 'Manual supervisor controls')
                            select_menu(supervisor, 'Pause or activate a scope', first='Show supervisor status')
                            select_menu(supervisor, 'Worker', first='Global')
                            label = f"Owner · W123 · {owner['workerId']}"
                            select_menu(supervisor, label, first=label)
                            select_menu(supervisor, 'Pause', first='Pause')
                            until('explicit owner pause confirmation', lambda: 'pause worker?' in visible(supervisor))
                            cli('agent', 'send-keys', supervisor, 'enter')
                            until('owner explicitly paused independently', lambda: json.loads(state_path.read_text())
                                  ['workers'][owner['workerId']].get('reason') == 'Explicit worker pause')
                        if model.absent_owner:
                            # The planner remains available, but neither prior
                            # assignment role may be resumed by its old pane.
                            before_owner = json.loads(observation_path.read_text())
                            assert before_owner['outcome'] == 'completed' and not before_owner['hold']
                            cli('pane', 'close', owner['paneId'])
                            until('owner session absent from native inventory', lambda:
                                  not any(p['pane_id'] == owner['paneId'] for p in cli('pane', 'list')['panes']) and
                                  not any(a.get('agent_session', {}).get('value') == owner['sessionFile']
                                          for a in cli('agent', 'list')['agents']))
                        if model.settled_absent_writer:
                            management_action(supervisor, 'Start global supervision')
                            until('fixture resume confirmation', lambda: 'Start continuation supervisor?' in visible(supervisor))
                            cli('agent', 'send-keys', supervisor, 'enter')
                            until('fixture delivery suspension ended', lambda: not json.loads(state_path.read_text())['paused'])
                        if model.probe_owner_journal:
                            source = Path(owner['sessionFile'])
                            journal = source.read_bytes()
                            restored = cli('pane', 'split', '--pane', planner, '--direction', 'down',
                                           '--cwd', str(target), '--no-focus')['pane']['pane_id']
                            panes.append(restored)
                            until('replacement owner shell ready', lambda: shell_alone(restored))
                            agent = cli('agent', 'start', 'resumed-fixture-owner', '--kind', 'pi', '--pane', restored,
                                        '--', '--session', str(source))['agent']
                            assert agent['pane_id'] == restored != owner['paneId']
                            assert agent['agent_session']['value'] == str(source)
                            assert sum(a.get('agent_session', {}).get('value') == str(source)
                                       for a in cli('agent', 'list')['agents']) == 1
                            current = json.loads(state_path.read_text())
                            assert current['workers'][owner['workerId']]['paneId'] == owner['paneId']
                            assert current['ownerWaits'][owner['workerId']]['queuedDecision'] == selected
                            assert source.read_bytes() == journal and capture_path.read_bytes() == capture
                            assert claims[0].read_bytes() == claim and not receipt_path.exists()
                            print('Native W018 probe: exact saved owner journal opens in a new pane without moving authority or replaying the selection', flush=True)
                            return
                        recovery_pane = planner if model.absent_owner else owner['paneId']
                        cli('agent', 'prompt', recovery_pane, '/start-implementation')
                        if model.replacement_enrollment_restart:
                            marker = root/'enrollment-fault-id'
                            replacement_id = until('exact replacement attempt', lambda: marker.read_text() if marker.exists() else None)
                            path = state_dir/f'spawn-{replacement_id}.json'
                            held = until('replacement enrollment held', lambda: ticket if
                                         (ticket := json.loads(path.read_text()))['status'] == 'held' else None, 45)
                            panes.append(held['paneId'])
                            assert held['replacementWaitId'] == wait['id'] and held['heldBeforeDispatch']
                            replacement_receipt = state_dir/f'spawn-receipt-{replacement_id}.json'
                            assert not replacement_receipt.exists()
                            original = json.loads(state_path.read_text())
                            assert original['ownerWaits'][owner['workerId']]['queuedDecision'] == selected
                            enrolled = [binding for binding in original['workers'].values() if binding.get('delegationId') == replacement_id]
                            if model.replacement_enrollment_restart == 'committed':
                                assert (root/'enrollment-fault-id-commit').read_text() == replacement_id and len(enrolled) == 1
                            else:
                                assert not enrolled
                            if model.replacement_enrollment_restart == 'explicit-pause':
                                management_action(supervisor, 'Manual supervisor controls')
                                select_menu(supervisor, 'Pause or activate a scope', first='Show supervisor status')
                                select_menu(supervisor, 'Worker', first='Global')
                                label = f"Owner · W123 · {owner['workerId']}"
                                select_menu(supervisor, label, first=label)
                                select_menu(supervisor, 'Pause', first='Pause')
                                until('explicit owner pause confirmation', lambda: 'pause worker?' in visible(supervisor))
                                cli('agent', 'send-keys', supervisor, 'enter')
                                until('explicit owner paused before restart', lambda: json.loads(state_path.read_text())
                                      ['workers'][owner['workerId']].get('reason') == 'Explicit worker pause')
                            until('owner restart ready', lambda: cli('agent', 'get', recovery_pane)['agent']['agent_status'] in ('idle', 'done'))
                            (root/'enrollment-fault-id-recover').touch()
                            info = cli('pane', 'process-info', '--pane', recovery_pane)['process_info']
                            process, = [proc for proc in info['foreground_processes'] if proc['pid'] != info['shell_pid']]
                            os.kill(process['pid'], signal.SIGTERM)
                            until('owner shell returned', lambda: shell_alone(recovery_pane))
                            cli('agent', 'start', 'resumed-fixture-owner', '--kind', 'pi', '--pane', recovery_pane,
                                '--', '--session', held['parent']['sessionFile'])
                            if model.replacement_enrollment_restart == 'explicit-pause':
                                until('recovery refused explicit pause', lambda: 'An independent owner pause remains in effect' in
                                      ' '.join(visible(recovery_pane).split()))
                                preserved = json.loads(state_path.read_text())
                                assert preserved['workers'][owner['workerId']]['reason'] == 'Explicit worker pause'
                                assert preserved['ownerWaits'][owner['workerId']]['queuedDecision'] == selected
                                assert json.loads(path.read_text()) == held and not replacement_receipt.exists()
                                print('Native W018 replacement enrollment: explicit owner pause preserved', flush=True)
                                return
                            until('saved wait now follows the exact replacement', lambda:
                                  json.loads(state_path.read_text())['ownerWaits'][owner['workerId']]['kind'] == 'child', 30)
                            final = json.loads(path.read_text())
                            assert final['status'] == 'dispatched' and final['child'] == held['child']
                            assert json.loads(replacement_receipt.read_text())['status'] == 'sent'
                            if enrolled:
                                assert final['workerId'] == enrolled[0]['workerId']
                            print(f'Native W018 replacement enrollment: {model.replacement_enrollment_restart}, resumed exact child after owner restart', flush=True)
                        if model.owner_resume_paused:
                            until('original owner pause refusal', lambda: 'An independent owner pause remains in effect' in
                                  ' '.join(visible(recovery_pane).split()))
                            preserved = json.loads(state_path.read_text())
                            assert preserved['workers'][owner['workerId']]['reason'] == 'Explicit worker pause'
                            assert preserved['ownerWaits'][owner['workerId']]['queuedDecision'] == selected
                            assert claims[0].read_bytes() == claim and not receipt_path.exists() and not intent_path.exists()
                            assert not (state_dir/f"owner-resume-{owner['coordinatorId']}.json").exists()
                            assert len(list(state_dir.glob('spawn-????????-????-????-????-????????????.json'))) == 2
                            print('Native W018 pause control: explicit owner pause preserved, neither role started', flush=True)
                            return
                        if model.owner_resume_reply == 'unknown':
                            until('unknown owner rebind is reported without replay', lambda:
                                  'Resumed owner binding is unconfirmed; no request was resent' in
                                  ' '.join(visible(recovery_pane).split()), 45)
                            current = json.loads(state_path.read_text())
                            resume_path = state_dir/f"owner-resume-{owner['coordinatorId']}.json"
                            resume = json.loads(resume_path.read_text())
                            assert resume['status'] == 'starting' and resume['target']['paneId'] != owner['paneId']
                            panes.append(resume['target']['paneId'])
                            assert current['workers'][owner['workerId']]['paneId'] == owner['paneId']
                            assert current['ownerWaits'][owner['workerId']]['queuedDecision'] == selected
                            assert claims[0].read_bytes() == claim and not receipt_path.exists() and not intent_path.exists()
                            assert len(list(state_dir.glob('spawn-????????-????-????-????-????????????.json'))) == 2
                            frames = (root/'enrollment-fault-id-owner-frames').read_text().splitlines()
                            assert frames == ['prepare-owner-resume', 'bind-owner-resume'], frames
                            print('Native W018 interruption: unproved rebind stayed held; original claim and choice unchanged', flush=True)
                            return
                        if model.expect_writer_recovery:
                            result_text = ('Original owner session restored and its saved review selection delivered' if model.absent_owner
                                           else 'Original assignment resumed in a replacement writer')
                            until('same assignment replacement confirmed', lambda:
                                  result_text in ' '.join(visible(recovery_pane).split()), 50)
                            current = json.loads(state_path.read_text())
                            wait_after = current['ownerWaits'][owner['workerId']]
                            replacement, = wait_after['children']
                            binding = current['workers'][replacement]
                            panes.append(binding['paneId'])
                            assert binding['recipient']['id'] == owner['coordinatorId'] and binding['cwd'] == str(target)
                            assert current['retiredWorkers'][writer_attempt['workerId']]['retiredBy'] == binding['delegationId']
                            current_owner = current['workers'][owner['workerId']]
                            assert current_owner['sessionId'] == owner['sessionId'] and not current_owner['paused']
                            if model.absent_owner:
                                assert current_owner['paneId'] != owner['paneId'] and current_owner['sessionFile'] == owner['sessionFile']
                                panes.append(current_owner['paneId'])
                            assert not current['closedAssignments'] and not intent_path.exists() and not receipt_path.exists()
                            assert capture_path.read_bytes() == capture
                            assert json.loads(claims[0].read_text()) == dict(id=binding['delegationId'], grantId=attempt['grantId'])
                            assert subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=target, env=env) == original_tip
                            assert len(list(state_dir.glob('spawn-????????-????-????-????-????????????.json'))) == 3
                            entries = [json.loads(line) for line in Path(binding['sessionFile']).read_text().splitlines()]
                            tasks = [json.dumps(entry) for entry in entries if entry.get('message', {}).get('role') == 'user']
                            assert sum('Correct the synthetic index.' in task for task in tasks) == 1
                            assert all('Correct the synthetic label.' not in task for task in tasks)
                            if model.owner_resume_reply == 'lost':
                                frames = (root/'enrollment-fault-id-owner-frames').read_text().splitlines()
                                assert frames == ['prepare-owner-resume', 'bind-owner-resume',
                                                  'restore-owner-receivers', 'activate-owner-resume'], frames
                                print('Native W018 interruption: four lost replies reconciled without resending any request', flush=True)
                            owner_result = 'same saved owner in a new pane' if model.absent_owner else 'original live owner'
                            print(f'Native W018 recovery: {owner_result}, transferred claim, one writer replacement, selected finding once', flush=True)
                            return
                        until('existing launch path refuses retained recovery', lambda:
                              any(text in ' '.join(visible(recovery_pane).split()) for text in
                                  ('No single agreed assignment found', 'Original writer settlement, start receipt or exact absence is unverified')))
                        state = json.loads(state_path.read_text())
                        assert state['ownerWaits'][owner['workerId']]['queuedDecision'] == selected
                        assert writer_attempt['workerId'] in state['workers'] and not state['closedAssignments']
                        assert claims[0].read_bytes() == claim and capture_path.read_bytes() == capture
                        assert not intent_path.exists() and not receipt_path.exists()
                        assert len(list(state_dir.glob('spawn-????????-????-????-????-????????????.json'))) == 2
                        if model.settled_absent_writer:
                            assert json.loads(writer_obs.read_text()) == settled
                            assert checkpoint.read_bytes() == checkpoint_before
                            assert not state['inflight'].get(writer_attempt['workerId'])
                            assert subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=target, env=env) == original_tip
                        phase = 'settled' if model.settled_absent_writer else 'busy'
                        if model.absent_owner:
                            assert json.loads(observation_path.read_text()) == before_owner
                            assert state['workers'][owner['workerId']]['sessionId'] == owner['sessionId']
                        vanished = f'owner and {phase} writer' if model.absent_owner else f'{phase} writer'
                        print(f'Native W018 baseline: missing {vanished}, retained claim and unsent selected finding; no same-assignment recovery', flush=True)
                        return
                model.allow_writer.set()
                until('existing writer settled', lambda: json.loads(writer_obs.read_text())['outcome'] == 'completed')
                until('exact writer idle', lambda: cli('agent', 'get', writer)['agent']['agent_status'] in ('idle', 'done'))
                writer_state = json.loads(state_path.read_text())['workers'][writer_attempt['workerId']]
                assert writer_state['paused'] == owner_decision_negative, writer_state
                if owner_chat:
                    if not busy_writer_decision:
                        cli('agent', 'prompt', owner['paneId'], 'fix the first only')
                    until('chat selection receipt', lambda: receipt_path.exists() and
                          json.loads(receipt_path.read_text())['status'] == 'sent')
                    session_file = Path(writer_binding['sessionFile'])
                    until('writer received the first finding', lambda: 'Correct the synthetic index.' in session_file.read_text())
                    assert 'Correct the synthetic label.' not in session_file.read_text()
                    until('owner waits for the existing writer', lambda: json.loads(state_path.read_text())['ownerWaits'].get(owner['workerId']) ==
                          {'kind': 'child', 'children': [writer_attempt['workerId']]})
                    assert session_file.read_text().count('Correct the synthetic index.') == 1
                    print('Native owner chat passed: one ordinary reply sent only finding 1' +
                          (' after the busy writer settled' if busy_writer_decision else ''), flush=True)
                    return
                def open_owner_decision():
                    pane = owner['paneId']
                    cli('agent', 'prompt', pane, '/continuation')
                    select_menu(pane, 'Submit owner decision')
                    until('exact native owner decision prompt', lambda: 'Submit decision to the existing writer' in visible(pane))

                open_owner_decision()
                decision = 'Fix synthetic F1 only; leave F2 unchanged.'
                cli('pane', 'send-text', owner['paneId'], decision)
                cli('pane', 'send-keys', owner['paneId'], 'enter')
                if owner_decision_negative:
                    until('paused writer refused', lambda: 'held, paused' in ' '.join(visible(owner['paneId']).split()))
                    until('owner idle after refusal', lambda: cli('agent', 'get', owner['paneId'])['agent']['agent_status'] in ('idle', 'done'))
                    open_owner_decision()
                    cli('pane', 'send-keys', owner['paneId'], 'esc')
                    until('owner input interruption recorded', lambda: json.loads(observation_path.read_text()).get('holdReason') == 'interruption')
                    assert json.loads(state_path.read_text())['ownerWaits'][owner['workerId']] == wait
                    assert not (state_dir/f"receipt-{wait['id']}.json").exists()
                    assert decision not in Path(writer_binding['sessionFile']).read_text()
                    print('Native owner decision negatives passed: paused writer and interrupted input retained the wait', flush=True)
                    return
                until('exact decision wait released', lambda: owner['workerId'] not in json.loads(state_path.read_text())['ownerWaits'])
                receipt = json.loads((state_dir/f"receipt-{wait['id']}.json").read_text())
                assert receipt == {'id': wait['id'], 'status': 'sent'}
                until('writer journal contains the decision', lambda: decision in Path(writer_binding['sessionFile']).read_text())
                until('owner command settles', lambda: cli('agent', 'get', owner['paneId'])['agent']['agent_status'] in ('idle', 'done'))
                cli('agent', 'prompt', owner['paneId'], '/continuation')
                screen = until('owner management menu reopened', lambda: text if
                               '→ Delivery preferences' in (text := visible(owner['paneId'])) else None)
                assert 'Submit owner decision' not in screen and 'Release this owner decision wait' not in screen
                cli('agent', 'send-keys', owner['paneId'], 'esc')
                assert Path(writer_binding['sessionFile']).read_text().count(decision) == 1
                print('Native owner decision passed: unrelated input retained wait, one menu submission and writer receipt, no duplicate action offered', flush=True)
                return
            if reviewer_recovery:
                preflight, = (json.loads(p.read_text()) for p in state_dir.glob('spawn-????????-????-????-????-????????????.json')
                              if json.loads(p.read_text())['key'] == 'preflight-writer')
                assert preflight['status'] == 'preflight-refused' and not preflight.get('paneRequested') and not preflight.get('child')
                history = {p: p.read_bytes() for p in state_dir.glob('*.json')
                           if p.name.startswith(('spawn-', 'delegation-'))}
                for name in ('smoke-replacement-b', 'smoke-replacement-c'):
                    old = json.loads(state_path.read_text())
                    cli('agent', 'send-keys', supervisor, 'ctrl+d')
                    until('graceful supervisor release', lambda: not (state_dir/'supervisor.lock').exists())
                    supervisor = cli('workspace', 'create', '--label', name, '--cwd', str(work))['root_pane']['pane_id']
                    panes.append(supervisor)
                    until('replacement shell ready', lambda: shell_alone(supervisor))
                    cli('agent', 'start', name, '--kind', 'pi', '--pane', supervisor)
                    management_action(supervisor, 'Start supervisor here')
                    until('replacement start confirmation', lambda: 'Start continuation supervisor?' in visible(supervisor))
                    cli('agent', 'send-keys', supervisor, 'enter')
                    until('replacement committed', lambda: json.loads(state_path.read_text())['ownerToken'] != old['ownerToken'])
                    until('replacement settled', lambda: cli('agent', 'get', supervisor)['agent']['agent_status'] in ('idle', 'done'))
                    cli('agent', 'prompt', owner['paneId'], '/continuation')
                    until('contextual reviewer recovery', lambda: 'Restore read-only reviewer delegation' in
                          ' '.join(visible(owner['paneId']).split()))
                    cli('agent', 'send-keys', owner['paneId'], 'down', 'down', 'enter')
                    until('one native reviewer recovery confirmation', lambda: 'Restore read-only reviewer delegation?' in
                          ' '.join(visible(owner['paneId']).split()))
                    cli('agent', 'send-keys', owner['paneId'], 'enter')
                    until('reviewer delegation restored', lambda: any(
                        r['ownerToken'] == json.loads(state_path.read_text())['ownerToken']
                        and r['predecessor'] == {'token': old['ownerToken'], 'sessionId': old['supervisorSession']}
                        for r in (json.loads(p.read_text()) for p in state_dir.glob('reviewer-recovery-*.json'))))
                    until('owner command settled', lambda: cli('agent', 'get', owner['paneId'])['agent']['agent_status'] in ('idle', 'done'))
                cli('agent', 'prompt', owner['paneId'], REVIEW_REQUEST)
                review = until('read-only reviewer dispatched', lambda: dispatched('read-only'), 40)
                panes.append(review['paneId'])
                assert review['authority']['spawnId'] == attempt['id'] and review['grantId'] == attempt['grantId']
                assert review['ownerToken'] == json.loads(state_path.read_text())['ownerToken']
                assert json.loads((state_dir/f"spawn-receipt-{review['id']}.json").read_text())['status'] == 'sent'
                assert 'Read-only delegates cannot create writers' in Path(owner['sessionFile']).read_text()
                attempts = [json.loads(p.read_text()) for p in state_dir.glob('spawn-????????-????-????-????-????????????.json')]
                assert sorted(a['role'] for a in attempts if a['status'] == 'dispatched') == ['owner', 'read-only', 'writer']
                assert len(attempts) == 4
                assert all(p.read_bytes() == content for p, content in history.items())
                print('Native reviewer recovery passed: graceful A/B/C, one confirmation per replacement, one reviewer; '
                      'second writer denied and preflight history unchanged', flush=True)
                # Exercise deliberate controls on an idle session with no pending work.
                cli('agent', 'prompt', planner, '/continuation')
                def shows(text):
                    return ''.join(text.split()) in ''.join(visible(planner).split())
                until('join action', lambda: shows('Join this session to supervision'))
                cli('agent', 'send-keys', planner, 'down', 'enter')
                until('join confirmation', lambda: shows('Start worker supervision?'))
                cli('agent', 'send-keys', planner, 'enter')
                worker_id = until('planner joined', lambda: next((binding['workerId'] for binding in
                    json.loads(state_path.read_text())['workers'].values() if binding['paneId'] == planner), None))
                for action, keys, flag in [('Pause this worker', ['down', 'enter'], 'paused'),
                                           ('Stop supervising this worker', ['down', 'down', 'enter'], 'stopped')]:
                    cli('agent', 'prompt', planner, '/continuation')
                    until('session management menu', lambda: shows('This session: details'))
                    cli('agent', 'send-keys', planner, 'down', 'enter')
                    until(action, lambda: shows(action))
                    cli('agent', 'send-keys', planner, *keys)
                    until(f'{action} confirmation', lambda: shows('this exact worker?'))
                    cli('agent', 'send-keys', planner, 'enter')
                    until(f'worker {flag}', lambda: json.loads(state_path.read_text())['workers'][worker_id].get(flag))
                final = json.loads(state_path.read_text())
                assert final['workers'][worker_id]['paused'] and final['workers'][worker_id]['stopped']
                assert not final['workers'][owner['workerId']].get('stopped')
                assert not final['workers'][review['workerId']].get('stopped')
                assert json.loads((state_dir/f"spawn-receipt-{review['id']}.json").read_text())['status'] == 'sent'
                print('Native Join, Pause and Stop passed: exact session only, reviewer receipt retained', flush=True)
                return
            assert json.loads(state_path.read_text())['ownerWaits'][owner['workerId']] == {
                'kind': 'child', 'children': [writer_attempt['workerId']]}, settled_owner
            turns = [json.loads(line) for line in Path(owner['sessionFile']).read_text().splitlines()]
            users = [turn for turn in turns if turn.get('message', {}).get('role') == 'user']
            assert len(users) == 1 and model.task in json.dumps(users[0]), users
            grant = json.loads((state_dir/f"delegation-{attempt['grantId']}.json").read_text())
            assert grant['deliveryPreferences']['startReview'] == 'Automatic'
            assert 'Delivery preferences for this assignment:' in json.dumps(users[0])
            assert 'Fix review findings: Ask First' in json.dumps(users[0])
            def displayed(pane, activity, role):
                agent = cli('agent', 'get', pane)['agent']
                info = cli('pane', 'get', pane)['pane']
                assert agent['name'].startswith('pc-'), agent
                if (agent['agent_status'] not in activity or info.get('tokens', {}).get('pi_continuation') != 'Supervised'
                        or info.get('display_agent') != role or info.get('label') != role):
                    return None
                return dict(activity=agent['agent_status'], name=agent['name'], label=info.get('label'),
                            display_agent=info.get('display_agent'), supervision=info['tokens']['pi_continuation'])

            cli('agent', 'focus', owner['paneId'])
            labels = (None, None) if baseline else ('Owner · W123', 'Writer · W123')
            seen = dict(owner=until('idle owner presentation',
                                    lambda: displayed(owner['paneId'], ('idle',), labels[0])),
                        writer=until('working writer presentation', lambda: displayed(writer, ('working',), labels[1])))
            print(json.dumps(seen, ensure_ascii=False), flush=True)
            if evidence:
                def resize(width):
                    write_config(width)
                    cli('server', 'reload-config')
                capture_sidebar(herdr, work, env, resize, evidence)
                (evidence/'presentation.json').write_text(json.dumps(seen, ensure_ascii=False, indent=2))
            if not baseline and not checkpoint_recovery:
                manual_label = 'Manual owner label'
                cli('pane', 'rename', owner['paneId'], manual_label)
                renamed_at = time.monotonic()
                # The reporter's 15 s Herdr TTL bounds any pre-rename name.
                # Allow one extra second so a still-visible name requires a later report.
                ttl_seconds = 15
                time.sleep(ttl_seconds + 1)
                elapsed = time.monotonic() - renamed_at
                assert elapsed > ttl_seconds, elapsed
                info = cli('pane', 'get', owner['paneId'])['pane']
                assert info.get('label') == manual_label and info.get('display_agent') == labels[0], info
                renewal = dict(seconds_after_rename=round(elapsed, 3), ttl_seconds=ttl_seconds,
                               label=info['label'], display_agent=info['display_agent'])
                print('Post-rename metadata renewal: ' + json.dumps(renewal, ensure_ascii=False), flush=True)
                if evidence:
                    (evidence/'manual-rename-renewal.json').write_text(json.dumps(renewal, ensure_ascii=False, indent=2))
            if checkpoint_recovery:
                recovery_pane = cli('workspace', 'create', '--label', 'recovery-worker',
                                    '--cwd', str(work))['root_pane']['pane_id']
                panes.append(recovery_pane)
                until('recovery shell', lambda: shell_alone(recovery_pane))
                cli('agent', 'start', 'recovery-worker', '--kind', 'pi', '--pane', recovery_pane)
                join_supervision(recovery_pane)
                until('recovery worker confirmation', lambda: 'Start worker supervision?' in visible(recovery_pane))
                cli('agent', 'send-keys', recovery_pane, 'enter')
                def recovery_binding():
                    state = json.loads(state_path.read_text())
                    return next((binding for binding in state['workers'].values()
                                 if binding['paneId'] == recovery_pane), None)
                binding = until('managed recovery worker enrolled', recovery_binding)
                worker_id = binding['workerId']
                # Keep unrelated supervisor judgment out of this bounded recovery
                # probe. The independent global pause must survive the repair.
                management_action(supervisor, 'Pause global supervision')
                until('global pause confirmation', lambda: 'pause global?' in visible(supervisor))
                cli('agent', 'send-keys', supervisor, 'enter')
                until('global pause', lambda: json.loads(state_path.read_text())['paused'])
                observation_path = state_dir/f'observation-{worker_id}.json'
                cli('agent', 'prompt', recovery_pane, 'Recovery fixture task: report one sentence.')
                until('recovery worker running', lambda: observation_path.exists() and
                      json.loads(observation_path.read_text())['outcome'] == 'working')
                checkpoint = Path(binding['checkpoint'])
                checkpoint.unlink()
                checkpoint.mkdir()
                model.allow_recovery.set()
                def failed_report():
                    observation = json.loads(observation_path.read_text())
                    return observation if observation.get('checkpointRecovery') else None
                failed = until('held managed checkpoint write', failed_report)
                assert failed['hold'] and failed['holdError']['kind'] == 'checkpoint', failed
                checkpoint.rmdir()
                cli('agent', 'prompt', recovery_pane, '/reload')
                def restored():
                    observation = json.loads(observation_path.read_text())
                    current = json.loads(state_path.read_text())['workers'][worker_id]
                    return observation if (observation['outcome'] == 'completed' and not observation['hold'] and
                                           observation['stop'] == failed['checkpointRecovery']['report']['stop'] and
                                           not current['paused']) else None
                restored_report = until('same native stop automatically reassessed', restored, 25)
                assert restored_report['finalReply'] == ANSWER
                assert json.loads(state_path.read_text())['paused'], 'Global pause must survive recovery'
                assert ANSWER in checkpoint.read_text()
                print('Native checkpoint recovery passed: unchanged report, fresh checkpoint write, no Return/Clear hold')
            print('Native launch passed: slow Bash startup, exact owner/writer enrollment, and independent activity and display')
        except Exception:
            for pane in panes:
                try:
                    print(f'{pane}: {visible(pane)}', flush=True)
                except Exception:
                    pass
            log.seek(0)
            print(log.read()[-4000:], flush=True)
            raise
        finally:
            model.allow_response.set()
            model.allow_writer.set()
            model.allow_recovery.set()
            if server.poll() is None:
                try:
                    cli('server', 'stop')
                    server.wait(timeout=8)
                finally:
                    if server.poll() is None:
                        server.kill()
                        server.wait()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--package', type=Path, default=REPO, help='source package to load in disposable Pi')
    parser.add_argument('--baseline', action='store_true', help='expect no delegated display labels')
    parser.add_argument('--evidence', type=Path, help='directory for disposable native sidebar captures')
    parser.add_argument('--nested', action='store_true', help='launch owner and writer in a nested checkout')
    parser.add_argument('--checkpoint-recovery', action='store_true', help='exercise a managed write failure and native reload')
    parser.add_argument('--preflight-recovery', action='store_true', help='correct a proved pre-split refusal after reload')
    parser.add_argument('--new-space', action='store_true', help='launch owner and writer in a new isolated Herdr space')
    parser.add_argument('--worktree-choice', action='store_true', help='inspect and cancel the occupied-checkout selector')
    parser.add_argument('--paused-supervisor', action='store_true', help='resume ordinary global pause in owner launch')
    parser.add_argument('--no-supervisor', action='store_true', help='bootstrap a new supervisor in the same invocation')
    parser.add_argument('--restart-supervisor', action='store_true', help='replace a gracefully stopped supervisor from retained state')
    parser.add_argument('--delivery-preferences', action='store_true', help='inspect native delivery menu and cancel')
    parser.add_argument('--enrollment-reply', choices=['lost', 'unstarted', 'restart', 'restart-unenrolled', 'restart-committed'], help='inject a delegated writer enrollment fault')
    parser.add_argument('--manual-delegation', action='store_true', help='grant and revoke a manual scope through /continuation')
    parser.add_argument('--delegate-model', action='store_true', help='start a supervised read-only delegate on a non-default model')
    parser.add_argument('--supervised-reader-queue', action='store_true', help='confirm and run an ordinary reader queue from an exactly supervised worker')
    parser.add_argument('--slow-reader-enrollment', action='store_true', help='run that queue with delegated Join frames delayed beyond 2.5 seconds')
    parser.add_argument('--reader-join-backlog', action='store_true', help='test delegated Join during a burst of wakes with retained unreachable notices')
    parser.add_argument('--ordinary-delegate', action='store_true', help='exercise read-only delegation from chat without setup')
    parser.add_argument('--reader-refill', action='store_true', help='send two tasks to one reader in the same confirmed queue')
    parser.add_argument('--reader-multi', action='store_true', help='reuse one reader, add one slot, and refill whichever finishes first')
    parser.add_argument('--reader-fresh-held', action='store_true', help='exercise a fresh requester with a prior queue and two retained held starts')
    parser.add_argument('--reader-handoff', action='store_true', help='move a finished reader to a fresh requester without opening a pane')
    parser.add_argument('--reader-departure', action='store_true', help='reuse a finished reader after its original requester closes')
    parser.add_argument('--reader-multi-departure', action='store_true', help='reuse both readers of a finished queue after its requester closes')
    parser.add_argument('--reader-restart-baseline', action='store_true', help='reproduce loss of finished readers on graceful supervisor replacement')
    parser.add_argument('--reader-restart', action='store_true', help='reuse available readers after graceful supervisor replacement')
    parser.add_argument('--reader-restart-attached', action='store_true', help='reuse finished readers while their original requester stays open through supervisor replacement')
    parser.add_argument('--late-worker-join', choices=['slow', 'late', 'interrupt'],
                        help='delay a native manual join beyond the old or new IPC deadline')
    parser.add_argument('--reload-worker-join', action='store_true', help='reload a registered worker with a retained old join-failure hold')
    parser.add_argument('--reader-wait', action='store_true', help='wake an exact coordinator when its existing unsupervised readers settle')
    parser.add_argument('--manual-coordinator', action='store_true', help='register a manual owner and separately join supervision')
    parser.add_argument('--pinned-checkpoint', action='store_true', help='register a paused pinned worker with an initial task')
    parser.add_argument('--command-picker', action='store_true', help='inspect the ordinary Pi slash autocomplete')
    parser.add_argument('--read-only-menu', action='store_true', help='verify Close restores a parked report but Escape still interrupts')
    parser.add_argument('--file-prerequisite', choices=['supply', 'approval', 'nested', 'retry'], help='exercise a manual worker file wait in native Pi')
    parser.add_argument('--reviewer-recovery', action='store_true', help='recover only reviewer delegation in the surviving owner')
    parser.add_argument('--owner-decision', action='store_true', help='submit a single decision in the exact owner pane')
    parser.add_argument('--owner-decision-negative', action='store_true', help='verify native pause and Escape refusal')
    parser.add_argument('--owner-chat', action='store_true', help='clarify, then select one finding via ordinary owner chat')
    parser.add_argument('--replacement-enrollment-restart', choices=['unstarted', 'committed', 'explicit-pause'],
                        help='restart the original owner after pre-dispatch replacement enrollment interruption')
    parser.add_argument('--owner-resume-paused', action='store_true', help='verify absent-owner recovery preserves an explicit pause')
    parser.add_argument('--owner-resume-reply', choices=['lost', 'unknown'], help='inject owner recovery reply loss or unresolved rebind')
    parser.add_argument('--probe-owner-journal', action='store_true', help='verify native resume of the exact absent owner journal')
    parser.add_argument('--absent-owner', action='store_true', help='reproduce both original assignment sessions absent')
    parser.add_argument('--expect-writer-recovery', action='store_true', help='verify the settled same-assignment writer replacement')
    parser.add_argument('--settled-absent-writer', action='store_true', help='reproduce writer disappearance after verified prior completion')
    parser.add_argument('--absent-writer', action='store_true', help='reproduce a retained writer claim and selection after writer disappearance')
    parser.add_argument('--busy-writer-decision', action='store_true', help='submit one numbered finding while the exact writer is busy')
    parser.add_argument('--writer-task-question', action='store_true', help='answer a writer task question in the native owner popup')
    parser.add_argument('--writer-task-question-paused', action='store_true', help='verify an independent pause stops a picked task answer')
    parser.add_argument('--planner-queue', action='store_true', help='queue two ordinary-chat backlog entries without interrupting A')
    parser.add_argument('--parallel-assignment', action='store_true', help='launch in an explicitly authorized disposable alternate tree')
    parser.add_argument('--retained-rollover', action='store_true', help='close A explicitly and start queued B in both original sessions')
    parser.add_argument('--automatic-rollover', action='store_true', help='queue B, record A delivery from the owner and observe automatic retained start')
    parser.add_argument('--pi-version', default='1.5.2', help='exact expected Pi version on PATH')
    args = parser.parse_args()
    if args.evidence:
        args.evidence.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='pc-native-', dir='/tmp') as temp, \
            ThreadingHTTPServer(('127.0.0.1', 0), Model) as model:
        model.allow_response = threading.Event()
        model.allow_writer = threading.Event()
        model.enrollment_reply = args.enrollment_reply
        model.replacement_enrollment_restart = args.replacement_enrollment_restart
        model.owner_resume_paused = args.owner_resume_paused
        model.owner_resume_reply = args.owner_resume_reply
        model.expect_writer_recovery = (args.expect_writer_recovery or model.owner_resume_reply == 'lost'
                                        or bool(model.replacement_enrollment_restart))
        model.probe_owner_journal = args.probe_owner_journal
        model.absent_owner = (args.absent_owner or model.probe_owner_journal or model.owner_resume_paused
                              or bool(model.owner_resume_reply))
        model.settled_absent_writer = (args.settled_absent_writer or model.expect_writer_recovery or model.absent_owner
                                     or model.replacement_enrollment_restart)
        model.absent_writer = args.absent_writer or model.settled_absent_writer
        if model.absent_writer:
            args.busy_writer_decision = True
            args.owner_decision = True
        model.file_prerequisite = args.file_prerequisite
        model.file_retry_sent = False
        model.reader_multi = args.reader_multi
        model.reader_restart_baseline = args.reader_restart_baseline
        model.reader_restart_attached = args.reader_restart_attached
        model.reader_restart = args.reader_restart or model.reader_restart_attached
        model.reader_multi_departure = args.reader_multi_departure or model.reader_restart_baseline or model.reader_restart
        model.reader_departure = args.reader_departure or model.reader_multi_departure
        model.reader_handoff = args.reader_handoff or model.reader_departure
        model.reader_fresh_held = args.reader_fresh_held or model.reader_handoff
        model.reader_refill = args.reader_refill or args.reader_multi
        model.slow_reader_enrollment = args.slow_reader_enrollment
        model.reader_join_backlog = args.reader_join_backlog
        model.orphan_worker_id = str(uuid.uuid4())
        model.supervised_reader_queue = args.supervised_reader_queue or model.slow_reader_enrollment or model.reader_join_backlog
        model.requester_worker_id = None
        model.ordinary_delegate = args.ordinary_delegate or model.reader_refill or model.reader_fresh_held or model.supervised_reader_queue
        model.delegate_model = args.delegate_model or model.ordinary_delegate
        model.late_worker_join = args.late_worker_join
        model.reload_worker_join = args.reload_worker_join
        model.reader_wait = args.reader_wait
        model.reader_wait_baseline = args.baseline
        model.reader_panes = []
        model.release_reader = [threading.Event(), threading.Event()]
        model.writer_task_question = args.writer_task_question or args.writer_task_question_paused
        model.writer_task_question_paused = args.writer_task_question_paused
        model.allow_recovery = threading.Event()
        threading.Thread(target=model.serve_forever, daemon=True).start()
        try:
            run(Path(temp), model, args.package.resolve(), args.baseline, args.evidence,
                args.nested, args.checkpoint_recovery, args.preflight_recovery, args.new_space,
                args.worktree_choice, args.paused_supervisor, args.no_supervisor, args.restart_supervisor,
                args.delivery_preferences, args.reviewer_recovery, args.owner_decision, args.owner_decision_negative,
                args.owner_chat or args.busy_writer_decision, args.planner_queue, args.parallel_assignment, args.retained_rollover,
                args.automatic_rollover, args.pi_version, args.manual_delegation or args.delegate_model, args.manual_coordinator,
                args.pinned_checkpoint, args.command_picker, args.read_only_menu, args.busy_writer_decision)
        finally:
            for gate in model.release_reader:
                gate.set()
            model.shutdown()
