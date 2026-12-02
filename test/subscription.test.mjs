import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { observe } from '../src/subscription.mjs';
import { endpoint } from '../src/herdr.mjs';

test('events_lost invalidates subscription instead of replaying a partial history', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'continuation-'));
  const socketPath = process.platform === 'win32' ? `test-${randomUUID()}` : join(directory, 'herdr.sock');
  const server = net.createServer(socket => socket.once('data', data => {
    const req = JSON.parse(data.toString());
    if (req.method === 'events.subscribe') {
      socket.write(JSON.stringify({ id: req.id, result: { type: 'subscription_started' } }) + '\n');
      socket.write(JSON.stringify({ id: req.id, error: { code: 'events_lost' } }) + '\n');
    } else socket.write(JSON.stringify({ id: req.id, result: { type: 'session_snapshot',
      snapshot: { protocol: 22, agents: [] } } }) + '\n');
  }));
  try {
    await new Promise(resolve => server.listen(endpoint(socketPath), resolve));
    const error = await new Promise(resolve => {
      const close = observe(socketPath, () => {}, resolve, ['w1:p1']);
      close.ready.catch(resolve);
    });
    assert.match(error.message, /events_lost/);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('fragmented subscription error preserves multibyte transport text', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'continuation-'));
  const socketPath = process.platform === 'win32' ? `test-${randomUUID()}` : join(directory, 'herdr.sock');
  const server = net.createServer(socket => socket.once('data', chunk => {
    const { id, method } = JSON.parse(chunk.toString());
    if (method === 'session.snapshot') {
      socket.write(JSON.stringify({ id, result: { type: 'session_snapshot',
        snapshot: { protocol: 22, agents: [] } } }) + '\n');
      return;
    }
    const frame = Buffer.from(JSON.stringify({ id, error: { code: 'café' } }) + '\n');
    const split = frame.indexOf(Buffer.from('é')) + 1;
    socket.write(JSON.stringify({ id, result: { type: 'subscription_started' } }) + '\n');
    socket.write(frame.subarray(0, split));
    setTimeout(() => socket.end(frame.subarray(split)), 15);
  }));
  let close;
  try {
    await new Promise(resolve => server.listen(endpoint(socketPath), resolve));
    const disconnected = new Promise(resolve => {
      close = observe(socketPath, () => {}, resolve);
    });
    await close.ready;
    assert.match((await disconnected).message, /café/);
  } finally {
    close?.();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('subscribe before snapshot; overlapping events cause another authoritative read', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'continuation-'));
  const socketPath = process.platform === 'win32' ? `test-${randomUUID()}` : join(directory, 'herdr.sock');
  let subscription;
  let reads = 0;
  const secondRead = Promise.withResolvers();
  const replyToSecond = Promise.withResolvers();
  const server = net.createServer(socket => socket.once('data', chunk => {
    const req = JSON.parse(chunk.toString());
    if (req.method === 'events.subscribe') {
      subscription = socket;
      assert.ok(req.params.subscriptions.some(s => s.type === 'pane.agent_status_changed' && s.pane_id === 'w1:p1'));
      assert.ok(req.params.subscriptions.every(s => s.type !== 'pane.agent_status_changed' ||
        typeof s.pane_id === 'string'));
      socket.write(JSON.stringify({ id: req.id, result: { type: 'subscription_started' } }) + '\n');
    } else {
      assert.equal(req.method, 'session.snapshot');
      reads++;
      const read = reads;
      const reply = () => socket.write(JSON.stringify({ id: req.id, result: { type: 'session_snapshot',
        snapshot: { protocol: 22, agents: [{ pane_id: `p${read}` }] } } }) + '\n');
      if (read === 1) {
        subscription.write(JSON.stringify({ event: 'pane.agent_status_changed', data: {} }) + '\n', reply);
      } else {
        secondRead.resolve();
        void replyToSecond.promise.then(reply);
      }
    }
  }));
  try {
    await new Promise(resolve => server.listen(endpoint(socketPath), resolve));
    const seen = [];
    const close = observe(socketPath, state => seen.push(state.agents[0].pane_id), () => {}, ['w1:p1']);
    try {
      let ready = false;
      const observed = close.ready.then(() => { ready = true; });
      await Promise.race([secondRead.promise, observed]);
      assert.deepEqual(seen, ['p1']);
      assert.equal(ready, false, 'the first snapshot was invalidated before it arrived');
      replyToSecond.resolve();
      await observed;
      assert.deepEqual(seen, ['p1', 'p2']);
    } finally { close(); }
  } finally {
    subscription?.destroy();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
