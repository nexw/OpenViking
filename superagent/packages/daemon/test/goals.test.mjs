// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { ActionService } from '../src/actions/service.mjs';
import { executeCommand, parseCommand } from '../src/commands.mjs';
import { executeGoalCommand, GoalBoard } from '../src/goals.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { Store } from '../src/store.mjs';
import { executeTasksCommand } from '../src/task-commands.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { fakeConnectors } from './action-fixture.mjs';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const settle = () => new Promise((resolve) => setImmediate(resolve));
const error = (httpStatus) => Object.assign(new Error('OV request failed'), { httpStatus });
const step = (next = 'check the release') => ({
  state: 'done', summary: 'fixed the parser', goal: { complete: false, next, evidence: '12 passing tests' },
});
const done = { state: 'done', summary: 'delivered', goal: { complete: true, evidence: 'all tests pass' }, draft: 'Ready for review' };

function storage() {
  return {
    namespace: 'private-a', files: new Map(), writes: [],
    async json(route, body) {
      if (this.offline) throw error(503);
      const uri = body?.uri ?? new URL(route, 'http://ov').searchParams.get('uri');
      assert.match(uri, /^viking:\/\/~\/resources\/kanban\/ovsa-primary\//);
      const previous = this.files.get(uri);
      if (!body) {
        assert.match(route, /\/content\/read\?.*raw=true&with_meta=true/);
        if (!previous) throw error(404);
        return { result: previous.content, meta: { timestamp_version: previous.version } };
      }
      assert.equal(route, '/api/v1/content/write');
      if (!previous) assert.equal(body.mode, 'create');
      else assert.equal(body.expected_timestamp_version, previous.version);
      const content = (body.mode === 'append' ? previous.content : '') + body.content;
      this.writes.push(body);
      this.files.set(uri, { content, version: (previous?.version ?? 0) + 1 });
      if (this.loseReply === body.mode) {
        this.loseReply = null;
        throw error(503);
      }
      return { status: 'ok' };
    },
  };
}

function setup(t, { slots = 1 } = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-goals-'));
  const store = new Store(':memory:', logger);
  store.initializeCognition('codex', 'router');
  const db = store.db;
  const config = { workspace, scheduler: 'workers', channel: 'lark', sendTimeoutMs: 3000 };
  const client = storage();
  const turns = [], notices = [];
  const executor = {
    start({ task, authority, prompt }) {
      const { promise, resolve } = Promise.withResolvers();
      const turn = { task, authority, prompt, finish: resolve, stopped: false };
      turns.push(turn);
      return { done: promise, stop: () => { turn.stopped = true; } };
    },
  };
  const service = new ActionService({ config, store, connectors: fakeConnectors(), logger, ovClient: client });
  let tasks, board;
  const boot = () => {
    board?.stop();
    tasks?.shutdown();
    const inbox = new MessageInbox({ db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
    tasks = new TaskManager({ config, db, executor, inbox, slots, lineFor: (row) => row.content, logger });
    service.attachTasks(tasks, { runtime: () => 'codex', supports: () => true });
    board = new GoalBoard({ tasks, client, instanceId: 'primary', resolveWorker: () => service.resolveWorker(),
      notify: (ref, text) => notices.push({ ref, text }), logger });
    tasks.restore();
    board.restore();
  };
  boot();
  t.after(() => {
    board.stop();
    tasks.shutdown();
    store.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  const command = (text, owner = true, chatType = 'p2p') => executeCommand(parseCommand(text), null, {
    publicView: chatType === 'group', goal: (parsed) => executeGoalCommand(parsed, { board, owner, event: { chatType } }),
  });
  const report = async (input, turn = turns.at(-1)) => service.call('task_report', input, { authority: turn.authority });
  const finish = async (input, result = {}, turn = turns.at(-1)) => {
    if (input) await report(input, turn);
    turn.finish(result);
    await settle();
  };
  const add = async (limit = 5) => {
    const goal = await board.apply({ action: 'create', text: '发布并验证 "A": 版本\n检查文档', limit });
    await settle();
    return goal;
  };
  return { get board() { return board; }, get tasks() { return tasks; }, service, client, db, turns, notices, command, report, finish, boot, add };
}

test('owner starts a private OV Kanban goal, keeps its worker and closes only with evidence', async (t) => {
  const s = setup(t);
  assert.equal((await s.command('/goal add private', false)).ok, false);
  assert.equal((await s.command('/goal add private', true, 'group')).ok, false);
  assert.equal((await s.command('/goal add --rounds 0 private')).ok, false);
  assert.equal((await s.command('/goal add API_KEY=abcdef0123456789')).ok, false);
  assert.equal(s.board.list().length, 0);
  const created = await s.command('/goal add --rounds 3 发布 "A": 版本\n检查文档');
  assert.match(created.text, /t1.*0\/3/);
  await settle();
  const [goal] = s.board.list();
  const md = () => s.client.files.get(goal.uri).content;
  assert.equal(parse(md().split('---')[1]).title, '发布 "A": 版本 检查文档');
  assert.match(md(), /status: in_progress\nowner: ovsa@primary/);
  assert.equal(s.turns.length, 1);
  assert.ok(s.turns[0].prompt.includes(md()));
  const tools = s.service.tools({ authority: s.turns[0].authority });
  assert.ok(tools.find((item) => item.name === 'task_report').inputSchema.properties.goal);
  assert.ok(!tools.some((item) => item.name === 'openviking_write'));
  await assert.rejects(s.report({ state: 'done', draft: 'guess' }), /evidence/);
  await assert.rejects(s.report({ ...step(), goal: { complete: false, evidence: 'test' } }), /next/);
  await s.finish(step(), { nativeSession: 'my-session' });
  assert.equal(s.turns.length, 2);
  assert.equal(s.turns[1].task.workdir, s.turns[0].task.workdir);
  assert.equal(s.turns[1].task.native_session, null);
  assert.match(s.turns[1].prompt, /12 passing tests[\s\S]*check the release/);
  assert.equal(s.notices.length, 0);
  await s.finish(done);
  assert.match(md(), /status: done/);
  assert.match(md(), /## Goal\n- \[x\]/);
  assert.equal(s.board.current('t1').status, 'done');
  assert.equal(s.tasks.get('t1').status, 'done');
  assert.match((await s.command('/goal t1')).text, /Ready for review/);
  assert.equal(s.notices.length, 1);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM task_report_deliveries').get().n, 0);
  assert.equal((await s.command('/goal resume t1')).ok, false);
});

test('approval and external blockers stop the loop. Only an explicit answer reopens the question', async (t) => {
  const s = setup(t);
  await s.add();
  await s.finish({ state: 'needs_user', question: 'Which target?' });
  assert.equal(s.turns.length, 1);
  assert.match(s.notices[0].text, /Which target\?[\s\S]*\/goal answer/);
  assert.equal((await s.command('/goal resume t1')).ok, false);
  assert.equal((await s.command('/goal answer t1')).ok, false);
  assert.throws(() => s.tasks.route('t1', [{ seq: 12 }], 'owner'), /Only the owner/);
  assert.equal((await s.command('/goal answer t1 staging only')).ok, true);
  await settle();
  assert.match(s.turns[1].prompt, /Which target\? → staging only/);
  await s.finish({ state: 'blocked', summary: 'waiting for build' });
  assert.equal(s.board.current('t1').status, 'blocked');
  assert.equal(s.turns.length, 2);
  await s.command('/goal resume t1 build is ready');
  await settle();
  assert.match(s.turns[2].prompt, /build is ready/);
  await s.finish(null, { text: 'done' });
  assert.equal(s.board.current('t1').status, 'blocked');
  assert.equal(s.turns.length, 3);
});

test('the turn limit, repetitive work, pause and cancellation cannot auto-restart', async (t) => {
  const s = setup(t);
  await s.add(1);
  await s.finish(step());
  assert.equal(s.board.current('t1').status, 'paused');
  assert.equal(s.turns.length, 1);
  await s.command('/goal resume t1 --rounds 3');
  await settle();
  await s.finish(step());
  assert.match(s.board.current('t1').reason, /相同/);
  await s.command('/goal resume t1');
  await settle();
  const running = s.turns.at(-1);
  await s.command('/goal pause t1');
  assert.ok(running.stopped);
  await assert.rejects(s.report(done), /closed/);
  await s.command('/goal resume t1');
  await settle();
  assert.equal(s.turns.length, 3, 'do not overlap a worker that is still exiting');
  running.finish({ text: 'late' });
  await settle();
  assert.equal(s.turns.length, 4);
  await s.command('/goal cancel t1');
  await s.finish(null, { text: 'late' });
  assert.equal(s.board.current('t1').status, 'cancelled');
  assert.equal(s.tasks.get('t1').status, 'stopped');
  assert.equal(s.turns.length, 4);
});

test('pausing the first turn releases its claims and keeps the goal out of ordinary chat routing', async (t) => {
  const s = setup(t);
  await s.add();
  const claimed = () => s.db.prepare('SELECT COUNT(*) n FROM task_input_claims').get().n;
  assert.equal(claimed(), 1);
  assert.deepEqual(s.tasks.list(), []);
  assert.deepEqual(s.tasks.list({ includeEnded: true }), []);
  assert.deepEqual(s.tasks.list({ taskId: 't1' }), []);
  assert.deepEqual(s.tasks.workingSet(), []);
  assert.deepEqual(s.tasks.candidatesFor({ content: s.tasks.get('t1').title }, { owner: true }), []);
  await s.command('/goal pause t1');
  assert.equal(claimed(), 0);
  await s.finish(null, { nativeSession: 'interrupted' });
  await s.command('/goal resume t1');
  await settle();
  assert.equal(claimed(), 1);
  assert.equal(s.turns.length, 2);
  assert.match(s.turns.at(-1).prompt, /last step was interrupted/);
  assert.equal(s.turns.at(-1).task.native_session, null);
  await s.finish(done);
  assert.equal(claimed(), 0);
  assert.equal(s.tasks.undelivered('t1').length, 0);
  assert.deepEqual(s.tasks.list({ includeEnded: true }), []);
});

test('an interrupt after a report neither repeats work nor bypasses an approval', async (t) => {
  const s = setup(t);
  const { uri } = await s.add();
  await s.report({ ...step(), artifacts: ['result.md'] });
  await s.command('/goal pause t1');
  await s.finish(null);
  assert.equal(s.board.current('t1').progress.length, 1);
  assert.equal(s.board.current('t1').status, 'paused');
  assert.equal(s.turns.length, 1);
  await s.command('/goal resume t1');
  await settle();
  assert.match(s.turns.at(-1).prompt, /result\.md/);
  await s.report({ state: 'needs_user', question: 'Publish?' });
  await s.command('/goal pause t1');
  await s.finish(null);
  assert.equal(s.board.current('t1').status, 'needs_user');
  assert.equal((await s.command('/goal resume t1')).ok, false);
  await s.command('/goal answer t1 local only');
  await settle();
  const doneReply = await s.report(done);
  assert.match(doneReply.text, /Core updates the board/);
  await s.command('/goal pause t1');
  await s.finish(null);
  assert.equal(s.board.current('t1').status, 'done');
  assert.equal(s.board.current('t1').log.at(-1).text, '#3 → done');
  assert.match(s.client.files.get(uri).content, /Ready for review/);
  assert.equal(s.turns.length, 3);
  const archive = [...s.client.files].find(([key]) => key.includes('/archive/'))[1].content;
  assert.match(archive, /in_progress -> needs_user/);
  assert.match(archive, /needs_user -> in_progress/);
  assert.match(archive, /in_progress -> done/);
});

test('a failed final publish withholds completion until a successful retry, even across a restart', async (t) => {
  const s = setup(t);
  const { uri } = await s.add();
  s.client.offline = true;
  await s.finish(done);
  assert.equal(s.notices.length, 1);
  assert.match(s.notices[0].text, /同步受阻/);
  assert.doesNotMatch(s.notices[0].text, /Ready for review/);
  s.boot();
  s.client.offline = false;
  await s.command('/goal retry t1');
  await settle();
  assert.equal(s.notices.length, 2);
  assert.match(s.notices.at(-1).text, /Ready for review/);
  assert.match(s.client.files.get(uri).content, /Ready for review/);
  s.boot();
  await settle();
  assert.equal(s.turns.length, 1);
  assert.equal(s.notices.length, 2);
});

test('a restart consumes a filed checkpoint once and never sends it through the router', async (t) => {
  const s = setup(t);
  await s.add();
  await s.report(step('verify on restart'));
  s.boot();
  await settle();
  assert.equal(s.turns.length, 2);
  assert.match(s.turns[1].prompt, /verify on restart/);
  await s.report(done);
  s.boot();
  await settle();
  assert.equal(s.tasks.get('t1').status, 'done');
  s.boot();
  await settle();
  assert.equal(s.turns.length, 2);
  assert.equal(s.notices.length, 1);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM task_report_deliveries').get().n, 0);
});

test('restart verifies the remote file, preserves approval gates and enforces the budget on interruptions', async (t) => {
  const s = setup(t);
  await s.add(2);
  s.boot();
  await settle();
  assert.equal(s.turns.length, 2);
  assert.match(s.turns[1].prompt, /last step was interrupted/);
  s.boot();
  await settle();
  assert.equal(s.turns.length, 2);
  assert.equal(s.board.current('t1').status, 'blocked');
  await s.command('/goal resume t1');
  await settle();
  await s.finish({ state: 'needs_user', question: 'exact file?' });
  s.boot();
  await settle();
  assert.equal(s.turns.length, 3);
  assert.equal(s.board.current('t1').question, 'exact file?');
});

test('acknowledgement loss, including an archive append, never duplicates a step or replaces another writer', async (t) => {
  const s = setup(t);
  s.client.loseReply = 'create';
  const { uri } = await s.add();
  assert.equal(s.turns.length, 0);
  assert.equal(s.board.list()[0].syncError, 'goal_storage');
  await s.command('/goal retry t1');
  await settle();
  assert.equal(s.turns.length, 1);
  assert.equal(s.client.writes.length, 1);
  await s.finish(step('second'));
  await s.finish(step('third'));
  s.client.loseReply = 'append';
  await s.finish(step('fourth'));
  assert.equal(s.turns.length, 3);
  assert.equal(s.board.list()[0].syncError, 'goal_storage');
  await s.command('/goal retry t1');
  await settle();
  assert.equal(s.turns.length, 4);
  const archived = [...s.client.files].find(([key]) => key.includes('/archive/'))[1].content;
  assert.equal(archived.match(/- \[ \] third/g).length, 1);
  s.client.files.set(uri, { version: 12, content: 'manual intervention' });
  await s.finish(step('fifth'));
  assert.equal(s.board.list()[0].syncError, 'goal_conflict');
  assert.equal(s.client.files.get(uri).content, 'manual intervention');
  assert.equal(s.turns.length, 4);
  assert.ok(s.notices.some(({ text }) => text.includes('同步受阻')));
});

test('queued budgeted steps yield to other work and pause while queued', async (t) => {
  const s = setup(t);
  await s.add();
  await s.add();
  assert.equal(s.tasks.get('t2').status, 'queued');
  assert.equal(s.turns.length, 1);
  await s.finish(step());
  assert.equal(s.turns[1].task.id, 't2');
  assert.equal(s.turns.length, 2, 'a continuation does not take the follow-up slot');
  await s.command('/goal pause t1');
  await s.finish(done);
  assert.equal(s.turns.length, 2);
  assert.equal(s.board.current('t1').status, 'paused');
  await s.command('/goal resume t1');
  await settle();
  assert.equal(s.turns[2].task.id, 't1');
  const stop = executeTasksCommand(parseCommand('/tasks stop t1'), {
    event: { chatType: 'p2p', senderType: 'user' }, connectors: { isOwner: () => true }, tasks: s.tasks,
  });
  assert.match(stop.text, /已取消长期目标 t1/);
  await s.finish(null);
  assert.equal(s.board.current('t1').status, 'cancelled');
});

test('a board modified during the queue wait stops before spending a turn', async (t) => {
  const s = setup(t);
  await s.add();
  const queued = await s.add();
  const original = s.client.files.get(queued.uri);
  s.client.files.set(queued.uri, { version: 12, content: 'someone else took over' });
  await s.finish(done);
  assert.equal(s.turns.length, 1);
  assert.equal(s.tasks.get('t2').turns, 0);
  assert.equal(s.tasks.get('t2').status, 'waiting');
  assert.equal(s.board.view(s.board.row('t2')).syncError, 'goal_conflict');
  s.client.files.set(queued.uri, original);
  await s.command('/goal retry t2');
  await settle();
  assert.equal(s.turns.at(-1).task.id, 't2');
  assert.equal(s.tasks.get('t2').turns, 1);
});

test('pause while checking OV releases the slot without consuming a turn or losing the previous checkpoint', async (t) => {
  const s = setup(t);
  await s.add();
  const json = s.client.json.bind(s.client);
  const held = Promise.withResolvers();
  let checking = false;
  s.client.json = async (route, body) => {
    const value = await json(route, body);
    if (!checking && !body && value.result.includes('ovsa_revision: 2')) {
      checking = true;
      await held.promise;
    }
    return value;
  };
  await s.finish(step());
  assert.equal(checking, true);
  await s.command('/goal pause t1');
  await s.command('/goal resume t1');
  await settle();
  assert.equal(s.turns.length, 1);
  held.resolve();
  await settle();
  assert.equal(s.turns.length, 2);
  assert.equal(s.board.current('t1').progress.length, 1);
  assert.equal(s.tasks.get('t1').turns, 2);
});

test('an offline board retains the write. A different authenticated identity cannot take it over', async (t) => {
  const s = setup(t);
  s.client.offline = true;
  await s.add();
  assert.equal(s.turns.length, 0);
  assert.equal(s.board.list()[0].pending, true);
  s.client.namespace = 'private-b';
  s.client.offline = false;
  await s.command('/goal retry t1');
  await settle();
  assert.equal(s.board.list()[0].syncError, 'goal_identity');
  assert.equal(s.client.writes.length, 0);
  s.client.namespace = 'private-a';
  await s.command('/goal retry t1');
  await settle();
  assert.equal(s.turns.length, 1);
  await assert.rejects(s.board.apply({ action: 'pause', id: 't1', revision: 0 }), { code: 'goal_stale' });
  await assert.rejects(s.board.apply({ action: 'pause', id: 't1', uri: 'viking://resources/public' }), { code: 'invalid_goal' });
  await assert.rejects(s.service.call('task', { action: 'stop', task_id: 't1' }, { authority: 'router' }), /private goal/);
});

test('server-side version conflicts and invalid versions stop the worker without retrying an unconditional overwrite', async (t) => {
  const s = setup(t);
  const { uri } = await s.add();
  const json = s.client.json.bind(s.client);
  let attempts = 0;
  s.client.json = async (route, body) => {
    if (body?.mode === 'replace') {
      attempts++;
      throw Object.assign(error(409), { conflictType: 'timestamp_version_mismatch' });
    }
    return json(route, body);
  };
  await s.finish(step());
  assert.equal(attempts, 1);
  assert.equal(s.board.list()[0].syncError, 'goal_conflict');
  assert.equal(s.turns.length, 1);
  s.client.json = json;
  s.client.files.get(uri).version = Number.MAX_SAFE_INTEGER + 1;
  await s.command('/goal retry t1');
  await settle();
  assert.equal(s.board.list()[0].syncError, 'goal_conflict');
  assert.equal(s.client.writes.length, 1);
  assert.equal(s.turns.length, 1);
});

test('a fresh private board on a legacy server can create missing parent directories and use unversioned reads', async (t) => {
  const s = setup(t);
  const json = s.client.json.bind(s.client);
  const dirs = new Set(['viking://~/resources/kanban']);
  s.client.json = async (route, body) => {
    if (route === '/api/v1/fs/mkdir') {
      if (dirs.has(body.uri)) throw Object.assign(error(409), { ovCode: 'ALREADY_EXISTS' });
      dirs.add(body.uri);
      return { status: 'ok' };
    }
    if (body && !dirs.has(body.uri.slice(0, body.uri.lastIndexOf('/')))) throw error(404);
    const previous = body && s.client.files.get(body.uri);
    if (previous) {
      assert.equal(body.expected_timestamp_version, undefined);
      body = { ...body, expected_timestamp_version: previous.version };
    }
    const result = await json(route, body);
    return { result: result.result };
  };
  const goal = await s.add();
  await s.finish(done);
  assert.equal(s.board.list()[0].syncError, null);
  assert.ok(dirs.has('viking://~/resources/kanban/ovsa-primary/archive'));
  assert.match(s.client.files.get(goal.uri).content, /status: done/);
});

test('long reports keep the complete result on OV and preserve the address in a bounded chat notice', async (t) => {
  const s = setup(t);
  const { uri } = await s.add();
  await s.finish({ ...done, draft: '验证通过'.repeat(4000) + 'the end' });
  assert.ok(s.notices[0].text.length < 3500);
  assert.ok(s.notices[0].text.endsWith(uri));
  assert.match(s.client.files.get(uri).content, /the end/);
});

test('folding keeps the latest ten log and progress lines with earlier records in an append-only archive', async (t) => {
  const s = setup(t);
  const { uri } = await s.add(15);
  for (let i = 1; i <= 12; i++) {
    await s.finish({ ...step('next ' + i), summary: 'passed case ' + i });
  }
  const md = s.client.files.get(uri).content;
  assert.equal(md.split('## Log\n')[1].trim().split('\n').length, 10);
  assert.equal(s.board.current('t1').progress.length, 10);
  const archive = [...s.client.files].find(([key]) => key.includes('/archive/'))[1].content;
  assert.match(archive, /#1 passed case 1 · 12 passing tests/);
  assert.match(archive, /created/);
  assert.doesNotMatch(md, /#1 passed case 1 · 12 passing tests/);
});

test('goals stay out of chat-task overview, surface worker errors, accept uppercase IDs and map create conflicts', async (t) => {
  const s = setup(t);
  await s.add();
  assert.equal(s.tasks.overview().live.length, 0);
  assert.equal(s.tasks.overview().total, 0);
  assert.equal(s.tasks.overview().slots.used, 1);
  assert.equal((await s.command('/goal T1')).ok, true);
  await s.finish(null, { error: 'codex quota exceeded for API_KEY=sk-secret1234567890' });
  assert.equal(s.board.current('t1').status, 'blocked');
  assert.match(s.board.current('t1').reason, /codex quota exceeded/);
  assert.doesNotMatch(s.board.current('t1').reason, /sk-secret1234567890/);
  assert.equal(s.tasks.overview().live.length, 0);
  assert.equal((await s.command('/goal RESUME T1')).ok, true);
  await settle();
  assert.equal(s.turns.length, 2);
  const json = s.client.json.bind(s.client);
  s.client.json = async (route, body) => {
    if (body?.mode === 'create') throw Object.assign(error(409), { ovCode: 'ALREADY_EXISTS' });
    return json(route, body);
  };
  await s.add();
  assert.equal(s.board.view(s.board.row('t2')).syncError, 'goal_conflict');
  s.client.json = async (route, body) => {
    if (route === '/api/v1/fs/mkdir') throw error(409);
    if (body?.mode === 'create' && !s.client.retried) { s.client.retried = true; throw error(404); }
    return json(route, body);
  };
  await s.command('/goal retry t2');
  await settle();
  assert.equal(s.board.view(s.board.row('t2')).syncError, null);
  const bad = new GoalBoard({ tasks: s.tasks, client: s.client, instanceId: 'Bad_Id', resolveWorker: () => s.service.resolveWorker(), logger });
  await assert.rejects(bad.create('check instance id'), { code: 'goal_identity', status: 409 });
});
