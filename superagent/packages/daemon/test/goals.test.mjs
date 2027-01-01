// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { ActionService } from '../src/actions/service.mjs';
import { assembleConversationPolicy } from '../src/conversation-policy.mjs';
import { executeCommand, parseCommand } from '../src/commands.mjs';
import { executeGoalCommand, GoalBoard } from '../src/goals.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { Store } from '../src/store.mjs';
import { executeTasksCommand } from '../src/task-commands.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { eventMessage } from '../src/connectors/protocol.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { TimerConnector, TimerRepository } from '../src/timers.mjs';
import { fakeConnectors } from './action-fixture.mjs';
import { chatEvent } from './event-fixture.mjs';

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
  let currentInput = null;
  const owner = { id: 'ou_owner12345678', target: { user_id: 'ou_owner12345678' } };
  const occurrences = new Map();
  const timers = { getOccurrenceCheck: (id) => occurrences.get(id) ?? null };
  const service = new ActionService({
    config, store, connectors: fakeConnectors({ owners: { lark: owner } }), timers, logger, ovClient: client,
    hasTurnInput: (seq) => seq === currentInput,
  });
  let tasks, board;
  const boot = () => {
    board?.stop();
    tasks?.shutdown();
    const inbox = new MessageInbox({ db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
    tasks = new TaskManager({ config, db, executor, inbox, slots, lineFor: (row) => row.content, logger });
    service.attachTasks(tasks, { runtime: () => 'codex', supports: () => true });
    board = new GoalBoard({ tasks, client, instanceId: 'primary', resolveWorker: () => service.resolveWorker(),
      notify: (ref, text) => {
        notices.push({ ref, text });
        return service.notifyOwnerOf(ref, text, 'ov-kanban');
      }, logger });
    service.attachGoals(board);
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
  const inbound = (fields = {}) => {
    const ev = chatEvent({ chatType: 'p2p', chatId: 'oc_owner_p2p', senderId: owner.id, ...fields });
    const row = store.ingest(ev).inbound;
    currentInput = row.seq;
    return { ...row, event_id: ev.eventId };
  };
  const timerEvent = (occurrenceId = 'tm_review:1', { delivery = { mode: 'owner' }, purpose = 'goal_review' } = {}) => {
    const eventId = `timer:${occurrenceId}`;
    const timerMeta = { occurrence_id: occurrenceId, ...(delivery ? { delivery } : {}), ...(purpose ? { purpose } : {}) };
    const ev = normalizeEvent(eventMessage('timer', {
      instance: 'timer', id: eventId, kind: 'reminder.due', occurred_at: Date.now(),
      subject: { type: 'timer', id: occurrenceId },
      content: { title: 'Weekly mission review', text: 'Weekly mission review' },
      data: { timer: timerMeta },
    }));
    occurrences.set(occurrenceId, { status: 'pending', eventId, attempt: 0, occurrenceId, event: ev });
    const row = store.ingest(ev).inbound;
    currentInput = row.seq;
    return { ...row, event_id: ev.eventId };
  };
  const routerGoal = (input) => service.call('goal', input, { authority: 'router' });
  return { get board() { return board; }, get tasks() { return tasks; }, store, service, client, db, turns, notices, command, report, finish, boot, add, inbound, timerEvent, routerGoal, owner, workspace };
}

test('ordinary confirmations describe the deliverable and reserve management details for requests', () => {
  const policy = assembleConversationPolicy({ scheduler: 'workers' });
  assert.match(policy, /briefly confirm only the deliverable/);
  assert.match(policy, /explicit requests for details or help/);
  assert.doesNotMatch(policy, /confirm the created goal ID and turn budget/);
});

test('/goal list and detail redirect into /tasks without standalone /goal cards, and help points to /tasks', async (t) => {
  const s = setup(t);
  for (const input of ['/goal', '/goal list']) {
    const result = await s.command(input);
    assert.equal(result.ok, true);
    assert.match(result.text, /^还没有后台任务。/);
    assert.equal(result.card, undefined);
  }
  const todo = await s.command('/goal todo --rounds 4 验证发布');
  assert.equal(todo.ok, true);
  assert.equal(todo.noCard, true);
  assert.equal(todo.text, '已记下“验证发布”，还没开始。');
  const overview = await s.command('/goal');
  assert.equal(overview.ok, true);
  assert.equal(overview.card.header.title.content, '后台任务');
  assert.match(overview.text, /待办[\s\S]*t1 待办「验证发布」[\s\S]*多轮 0\/4 轮/);
  assert.doesNotMatch(JSON.stringify(overview.card), /\/goal/);
  const detail = await s.command('/goal t1');
  assert.equal(detail.ok, true);
  assert.equal(detail.card.header.title.content, 't1「验证发布」');
  assert.match(detail.text, /验收条件：[\s\S]*验证发布/);
  assert.doesNotMatch(detail.text, /\/goal/);
  const help = await s.command('/goal help');
  assert.equal(help.ok, true);
  assert.equal(help.noCard, true);
  assert.match(help.text, /已合并到 \/tasks/);
  assert.deepEqual(await s.command('/goal unknown'), { ok: false, noCard: true, text: help.text });
});

test('owner starts a private OV Kanban goal, keeps its worker and closes only with evidence', async (t) => {
  const s = setup(t);
  assert.equal((await s.command('/goal add private', false)).ok, false);
  assert.equal((await s.command('/goal add private', true, 'group')).ok, false);
  assert.equal((await s.command('/goal add --rounds 0 private')).ok, false);
  assert.equal((await s.command('/goal add API_KEY=abcdef0123456789')).ok, false);
  assert.equal(s.board.list().length, 0);
  const created = await s.command('/goal add --rounds 3 发布 "A": 版本\n检查文档');
  assert.equal(created.text, '开始处理“发布 "A": 版本 检查文档”。');
  assert.equal(created.noCard, true);
  assert.match((await s.command('/goal t1')).text, /t1「[\s\S]*0\/3 轮/);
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

test('routine messages carry just the question and result while explicit details preserve context', async (t) => {
  const s = setup(t);
  await s.add();
  await s.finish(step('private next step'));
  const question = '更新会短暂中断服务，现在可以重启吗？';
  await s.finish({ state: 'needs_user', question });
  assert.equal(s.service.connectors.calls.at(-1).input.content.text, question);
  assert.match(s.turns.at(-1).prompt, /stand alone/);
  const detail = (await s.command('/goal show t1')).text;
  for (const part of ['t1', '2/5 轮', question, 'private next step', '12 passing tests', '/tasks answer t1', 'viking://']) {
    assert.ok(detail.includes(part), part);
  }
  assert.doesNotMatch(detail, /\/goal/);
  await s.command('/goal answer t1 可以');
  await settle();
  const draft = '两种卡片都已验证。\n[查看报告](https://example.org/report)';
  await s.finish({ ...done, draft });
  assert.deepEqual(s.notices.map(n => n.text), [question, draft]);
  assert.equal(s.service.connectors.calls.at(-1).input.content.text, draft);
});

test('approval and external blockers stop the loop. Only an explicit answer reopens the question', async (t) => {
  const s = setup(t);
  await s.add();
  await s.finish({ state: 'needs_user', question: 'Which target?' });
  assert.equal(s.turns.length, 1);
  assert.equal(s.notices[0].text, 'Which target?');
  assert.match((await s.command('/goal t1')).text, /Which target\?[\s\S]*\/tasks answer/);
  assert.equal((await s.command('/goal resume t1')).ok, false);
  assert.equal((await s.command('/goal answer t1')).ok, false);
  assert.throws(() => s.tasks.route('t1', [{ seq: 12 }], 'owner'), /Only the owner/);
  assert.deepEqual(await s.command('/goal answer t1 staging only'), { ok: true, noCard: true, text: '收到，按你的答复继续。' });
  await settle();
  assert.match(s.turns[1].prompt, /Which target\? → staging only/);
  await s.finish({ state: 'blocked', summary: 'internal build log', draft: '构建还没结束，暂时无法验证。' });
  assert.equal(s.notices.at(-1).text, '构建还没结束，暂时无法验证。');
  assert.match((await s.command('/goal t1')).text, /internal build log/);
  assert.equal(s.board.current('t1').status, 'blocked');
  assert.equal(s.turns.length, 2);
  await s.command('/goal resume t1 build is ready');
  await settle();
  assert.match(s.turns[2].prompt, /build is ready/);
  await s.finish(null, { text: 'done' });
  assert.equal(s.board.current('t1').status, 'blocked');
  assert.doesNotMatch(s.notices.at(-1).text, /internal build log|构建还没结束|t1|viking:|\/goal/);
  assert.equal(s.turns.length, 3);
});

test('the turn limit, repetitive work, pause and cancellation cannot auto-restart', async (t) => {
  const s = setup(t);
  await s.add(1);
  await s.finish(step());
  assert.equal(s.board.current('t1').status, 'paused');
  assert.equal(s.turns.length, 1);
  assert.match(s.notices.at(-1).text, /还没完成.*继续吗/);
  assert.doesNotMatch(s.notices.at(-1).text, /轮|t1|\/goal|viking:|fixed the parser/);
  await s.command('/goal resume t1 --rounds 3');
  await settle();
  await s.finish(step());
  assert.match(s.board.current('t1').reason, /相同/);
  assert.match(s.notices.at(-1).text, /没有新进展/);
  await s.command('/goal resume t1');
  await settle();
  const running = s.turns.at(-1);
  await s.command('/goal pause t1');
  assert.ok(running.stopped);
  assert.equal(s.tasks.workerFor(running.authority), null, 'pause revokes the worker before the CLI exits');
  await assert.rejects(s.report(done), { code: 'unknown_tool' });
  assert.throws(() => s.tasks.report('t1', done), /closed/);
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
  assert.equal((await s.command('/goal pause t1')).text, 'Publish?');
  await s.finish(null);
  assert.equal(s.board.current('t1').status, 'needs_user');
  assert.equal((await s.command('/goal resume t1')).ok, false);
  await s.command('/goal answer t1 local only');
  await settle();
  const doneReply = await s.report(done);
  assert.match(doneReply.text, /Core updates the board/);
  assert.equal((await s.command('/goal pause t1')).text, done.draft);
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
  assert.doesNotMatch(s.notices[0].text, /Ready for review|t1|\/goal|viking:/);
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
  const stop = await executeTasksCommand(parseCommand('/tasks stop t1'), {
    event: { chatType: 'p2p', senderType: 'user' }, connectors: { isOwner: () => true }, tasks: s.tasks,
  });
  assert.equal(stop.ok, true);
  assert.equal(stop.noCard, true);
  assert.match(stop.text, /已取消/);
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
  await assert.rejects(s.service.call('task', { action: 'stop', task_id: 't1' }, { authority: 'router' }), /private multi-turn task/);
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

test('long reports keep the complete result on OV and give a bounded preview without control metadata', async (t) => {
  const s = setup(t);
  const { uri } = await s.add();
  await s.finish({ ...done, draft: '验证通过'.repeat(4000) + 'the end' });
  assert.ok(s.notices[0].text.length < 3500);
  assert.match(s.notices[0].text, /^验证通过.*已省略/s);
  assert.doesNotMatch(s.notices[0].text, /t1|\/goal|viking:|Console/);
  assert.ok((await s.command('/goal t1')).text.endsWith(uri));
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

test('Router goal tool enforces owner p2p authority, deduplicates create, supports live edit, answer, pause and resume', async (t) => {
  const s = setup(t);
  assert.ok(s.service.tools().some((item) => item.name === 'goal'));
  const groupRow = s.inbound({ chatType: 'group', chatId: 'oc_group1', eventId: 'ev-group-1', messageId: 'om-group-1', text: 'do a long task' });
  await assert.rejects(s.routerGoal({ action: 'list', decision_id: groupRow.event_id }), { code: 'owner_required' });
  await assert.rejects(s.routerGoal({ action: 'create', objective: 'group goal', decision_id: groupRow.event_id }), { code: 'owner_required' });
  const otherRow = s.inbound({ chatType: 'p2p', chatId: 'oc_other_p2p', senderId: 'ou_other99999999', eventId: 'ev-other-1', messageId: 'om-other-1', text: 'do a long task' });
  await assert.rejects(s.routerGoal({ action: 'create', objective: 'other goal', decision_id: otherRow.event_id }), { code: 'owner_required' });
  const p2p1 = s.inbound({ eventId: 'ev-p2p-1', messageId: 'om-p2p-1', text: '请逐项修复 CSV 导入并跑回归验证' });
  assert.deepEqual((await s.routerGoal({ action: 'list', decision_id: p2p1.event_id })).data.goals, []);
  const created = await s.routerGoal({ action: 'create', objective: '逐项修复 CSV 导入并跑回归验证', rounds: 4, decision_id: p2p1.event_id });
  assert.equal(created.data.goal.id, 't1');
  assert.equal(created.data.goal.until, 4);
  assert.match(created.text, /confirm only the deliverable/i);
  assert.doesNotMatch(created.text, /turn budget|\/goal|Console/);
  const dup = await s.routerGoal({ action: 'create', objective: '重复调用', decision_id: p2p1.event_id });
  assert.equal(dup.data.duplicate, true);
  assert.equal(dup.data.goal.id, 't1');
  assert.equal(s.board.list().length, 1);
  await settle();
  assert.equal(s.turns.length, 1);
  assert.ok(!s.service.tools({ authority: s.turns[0].authority }).some((item) => item.name === 'goal'));
  await assert.rejects(s.service.call('goal', { action: 'list', decision_id: p2p1.event_id }, { authority: s.turns[0].authority }), { code: 'unknown_tool' });
  const p2pEdit = s.inbound({ eventId: 'ev-p2p-edit', messageId: 'om-p2p-edit', text: '把轮数改成 6 轮，顺便检查编码问题' });
  const edited = await s.routerGoal({
    action: 'edit', goal_id: 't1', revision: created.data.goal.revision,
    objective: '逐项修复 CSV 导入和编码问题，并跑回归验证', rounds: 6, decision_id: p2pEdit.event_id,
  });
  assert.equal(edited.data.goal.until, 7);
  assert.equal(edited.data.goal.status, 'active');
  assert.equal(s.tasks.get('t1').title, '逐项修复 CSV 导入和编码问题，并跑回归验证');
  assert.equal(s.tasks.get('t1').status, 'running');
  await s.finish({ state: 'needs_user', question: '旧问题' });
  assert.equal(s.board.current('t1').status, 'active');
  assert.match(s.turns[1].prompt, /编码问题/);
  assert.doesNotMatch(s.turns[1].prompt, /旧问题/);
  await s.finish({ state: 'needs_user', question: '先跑 staging 吗？' });
  const hint = s.board.hintFor({ chatType: 'p2p' }, { owner: true });
  assert.match(hint, /\[daemon goals\]/);
  assert.match(hint, /t1 \[needs_user rev=\d+ 2\/7\]/);
  assert.match(hint, /先跑 staging 吗？/);
  assert.equal(s.board.hintFor({ chatType: 'group' }, { owner: true }), '');
  assert.equal(s.board.hintFor({ chatType: 'p2p' }, { owner: false }), '');
  const p2pAns = s.inbound({ eventId: 'ev-p2p-ans', messageId: 'om-p2p-ans', text: '只用 staging 跑' });
  const latest = (await s.routerGoal({ action: 'get', goal_id: 't1', decision_id: p2pAns.event_id })).data.goal;
  await assert.rejects(s.routerGoal({
    action: 'answer', goal_id: 't1', revision: latest.revision - 1, text: 'stale', decision_id: p2pAns.event_id,
  }), { code: 'goal_stale' });
  const answered = await s.routerGoal({
    action: 'answer', goal_id: 't1', revision: latest.revision, text: '只用 staging 跑', decision_id: p2pAns.event_id,
  });
  assert.equal(answered.data.goal.status, 'active');
  await settle();
  assert.equal(s.turns.length, 3);
  assert.match(s.turns[2].prompt, /编码问题/);
  assert.match(s.turns[2].prompt, /先跑 staging 吗？ → 只用 staging 跑/);
  const p2pPause = s.inbound({ eventId: 'ev-p2p-pause', messageId: 'om-p2p-pause', text: '先暂停 t1' });
  const paused = await s.routerGoal({ action: 'pause', goal_id: 't1', revision: answered.data.goal.revision, decision_id: p2pPause.event_id });
  assert.equal(paused.data.goal.status, 'paused');
  s.turns[2].finish({});
  await settle();
  const p2pResume = s.inbound({ eventId: 'ev-p2p-resume', messageId: 'om-p2p-resume', text: '继续 t1，最多再跑 3 轮' });
  const resumed = await s.routerGoal({
    action: 'resume', goal_id: 't1', revision: paused.data.goal.revision, text: '已确认环境', rounds: 3, decision_id: p2pResume.event_id,
  });
  assert.equal(resumed.data.goal.status, 'active');
  assert.equal(resumed.data.goal.until, 6);
  await settle();
  assert.equal(s.turns.length, 4);
  const p2pCancel = s.inbound({ eventId: 'ev-p2p-cancel', messageId: 'om-p2p-cancel', text: '取消 t1 吧' });
  const cancelled = await s.routerGoal({ action: 'cancel', goal_id: 't1', revision: resumed.data.goal.revision, decision_id: p2pCancel.event_id });
  assert.equal(cancelled.data.goal.status, 'cancelled');
  await assert.rejects(s.routerGoal({
    action: 'edit', goal_id: 't1', revision: cancelled.data.goal.revision, rounds: 2, decision_id: p2pCancel.event_id,
  }), { code: 'goal_state' });
});

test('backlog (open/proposed) syncs to OV without starting workers, allows review timer proposals only, and starts on owner approval', async (t) => {
  const s = setup(t);
  const todo = await s.command('/goal todo --rounds 4 补齐导入模块回归测试');
  assert.equal(todo.ok, true);
  assert.equal(todo.text, '已记下“补齐导入模块回归测试”，还没开始。');
  assert.match((await s.command('/goal t1')).text, /待办.*0\/4/);
  await settle();
  assert.equal(s.turns.length, 0);
  const t1 = s.board.view(s.board.row('t1'));
  assert.equal(t1.status, 'open');
  assert.equal(fs.existsSync(s.tasks.get('t1').workdir), false);
  assert.match(s.client.files.get(t1.uri).content, /status: open\nowner:\n/);
  assert.match(s.client.files.get(t1.uri).content, /ovsa_state: open/);

  const timer = s.timerEvent('tm_weekly:1');
  const listed = await s.routerGoal({ action: 'list', decision_id: timer.event_id });
  assert.equal(listed.data.goals.length, 1);
  assert.equal((await s.routerGoal({ action: 'get', goal_id: 't1', decision_id: timer.event_id })).data.goal.status, 'open');
  await assert.rejects(s.routerGoal({ action: 'create', objective: 'unauthorized timer run', decision_id: timer.event_id }), { code: 'owner_required' });
  await assert.rejects(s.routerGoal({ action: 'start', goal_id: 't1', revision: t1.revision, decision_id: timer.event_id }), { code: 'owner_required' });
  await assert.rejects(s.routerGoal({ action: 'cancel', goal_id: 't1', revision: t1.revision, decision_id: timer.event_id }), { code: 'owner_required' });

  const prop = await s.routerGoal({
    action: 'propose', objective: '整理本周知识库缺口并补齐 3 篇核心文档', rounds: 3,
    rationale: '对齐 SOUL.md 的知识沉淀愿景', decision_id: timer.event_id,
  });
  assert.equal(prop.data.goal.id, 't2');
  assert.equal(prop.data.goal.status, 'proposed');
  assert.equal(prop.data.goal.source, 'review');
  assert.equal(prop.data.goal.rationale, '对齐 SOUL.md 的知识沉淀愿景');
  await settle();
  assert.equal(s.turns.length, 0);
  assert.match(s.client.files.get(prop.data.goal.uri).content, /status: open\nowner:\n/);
  assert.match(s.client.files.get(prop.data.goal.uri).content, /ovsa_state: proposed/);
  assert.match(s.client.files.get(prop.data.goal.uri).content, /Rationale: 对齐 SOUL\.md 的知识沉淀愿景/);
  const dupProp = await s.routerGoal({ action: 'propose', objective: '整理本周知识库缺口并补齐 3 篇核心文档', decision_id: timer.event_id });
  assert.equal(dupProp.data.duplicate, true);
  assert.equal(dupProp.data.goal.id, 't2');
  await assert.rejects(s.routerGoal({ action: 'approve', goal_id: 't2', revision: prop.data.goal.revision, decision_id: timer.event_id }), { code: 'owner_required' });

  const p2p = s.inbound({ eventId: 'ev-p2p-backlog', messageId: 'om-p2p-backlog', text: '把 t2 收入待办，先把 t1 开始跑起来' });
  assert.match(s.board.hintFor({ chatType: 'p2p' }, { owner: true }), /t2 \[proposed rev=1 0\/3\].*t1 \[open rev=1 0\/4\]/);
  const approved = await s.routerGoal({ action: 'approve', goal_id: 't2', revision: prop.data.goal.revision, decision_id: p2p.event_id });
  assert.equal(approved.data.goal.status, 'open');
  assert.equal(s.turns.length, 0);

  const started = await s.routerGoal({ action: 'start', goal_id: 't1', revision: t1.revision, text: '先从 UTF-8 用例开始', rounds: 2, decision_id: p2p.event_id });
  assert.equal(started.data.goal.status, 'active');
  assert.equal(started.data.goal.until, 2);
  await settle();
  assert.equal(s.turns.length, 1);
  assert.equal(fs.existsSync(s.tasks.get('t1').workdir), true);
  assert.match(s.turns[0].prompt, /先从 UTF-8 用例开始/);

  const saved = await s.routerGoal({ action: 'create', status: 'open', objective: '之后再做的重构', decision_id: p2p.event_id });
  assert.equal(saved.data.goal.status, 'open');
  assert.match(saved.text, /not started/);
  assert.doesNotMatch(saved.text, /turn budget|\/goal|Console/);
  await settle();
  assert.equal(s.turns.length, 1);
  assert.equal((await s.command('/goal start t2')).ok, true);
  await settle();
  assert.equal(s.board.current('t2').status, 'active');
});

test('live objective edit invalidates in-flight worker completion while rounds-only edit still completes', async (t) => {
  const s = setup(t);
  const p2p1 = s.inbound({ eventId: 'ev-crit-1', messageId: 'om-crit-1', text: '实现导入校验' });
  const created = await s.routerGoal({ action: 'create', objective: '实现 CSV 导入校验并通过基础单测', rounds: 3, decision_id: p2p1.event_id });
  await settle();
  assert.equal(s.turns.length, 1);

  // Rounds-only edit should NOT prevent the running turn from completing once objective is unchanged.
  const p2pBudget = s.inbound({ eventId: 'ev-crit-budget', messageId: 'om-crit-budget', text: '预算改成 4 轮' });
  const budgetEdit = await s.routerGoal({
    action: 'edit', goal_id: 't1', revision: created.data.goal.revision, rounds: 4, decision_id: p2pBudget.event_id,
  });
  assert.equal(budgetEdit.data.goal.until, 5);

  // Objective edit MUST bump criteriaVersion so the old in-flight turn cannot certify done.
  const p2pObj = s.inbound({ eventId: 'ev-crit-obj', messageId: 'om-crit-obj', text: '补充 UTF-8 BOM 和回归测试验收' });
  const edited = await s.routerGoal({
    action: 'edit', goal_id: 't1', revision: budgetEdit.data.goal.revision,
    objective: '实现 CSV 导入校验、UTF-8 BOM 兼容，并通过全量回归测试', decision_id: p2pObj.event_id,
  });
  assert.equal(edited.data.goal.status, 'active');

  await s.finish({
    state: 'done', summary: 'old criteria done',
    goal: { complete: true, evidence: 'basic unit tests passed' },
    draft: 'Old draft before BOM requirement',
  });
  const afterOld = s.board.current('t1');
  assert.equal(afterOld.status, 'active');
  assert.equal(afterOld.result, '');
  assert.match(afterOld.progress[0], /old criteria done/);
  assert.equal(s.turns.length, 2);
  assert.match(s.turns[1].prompt, /UTF-8 BOM/);

  // Turn 2 saw the updated criteriaVersion, so it CAN complete the goal.
  await s.finish({
    state: 'done', summary: 'verified BOM and regression',
    goal: { complete: true, evidence: 'regression suite 100% green' },
    draft: 'All updated acceptance criteria verified',
  });
  assert.equal(s.board.current('t1').status, 'done');
  assert.equal(s.board.current('t1').result, 'All updated acceptance criteria verified');

  // Verify rounds-only edit on a fresh goal still allows in-flight turn completion.
  const p2p2 = s.inbound({ eventId: 'ev-crit-2', messageId: 'om-crit-2', text: '另一个目标' });
  const g2 = await s.routerGoal({ action: 'create', objective: '修复导出格式', rounds: 2, decision_id: p2p2.event_id });
  await settle();
  await s.routerGoal({ action: 'edit', goal_id: 't2', revision: g2.data.goal.revision, rounds: 5, decision_id: p2p2.event_id });
  await s.finish(done);
  assert.equal(s.board.current('t2').status, 'done');
});

test('live edit during canStart OV read wakes and runs without stranding the goal', async (t) => {
  const s = setup(t);
  const readGate = Promise.withResolvers();
  const rawJson = s.client.json.bind(s.client);
  let held = false;
  s.client.json = async (route, body) => {
    if (!body && !held) {
      held = true;
      await readGate.promise;
    }
    return rawJson(route, body);
  };
  const created = await s.add(3);
  await settle();
  assert.equal(held, true);
  assert.equal(s.turns.length, 0);

  const p2pEdit = s.inbound({ eventId: 'ev-race-edit', messageId: 'om-race-edit', text: '顺便验证 Windows 换行' });
  await s.routerGoal({
    action: 'edit', goal_id: created.id, revision: created.revision,
    objective: '发布并验证 "A": 版本，同时覆盖 CRLF 换行', decision_id: p2pEdit.event_id,
  });
  readGate.resolve();
  for (let i = 0; i < 6 && s.turns.length === 0; i++) await settle();
  assert.equal(s.turns.length, 1);
  assert.match(s.turns[0].prompt, /CRLF/);
});

test('review timer authorization is default-deny and requires purpose=goal_review with owner delivery', async (t) => {
  const s = setup(t);
  await s.command('/goal todo 待办条目');
  const chatTimer = s.timerEvent('tm_group:1', { delivery: { mode: 'chat', source: 'lark', chat_id: 'oc_group_1' }, purpose: 'goal_review' });
  await assert.rejects(s.routerGoal({ action: 'list', decision_id: chatTimer.event_id }), { code: 'owner_required' });
  await assert.rejects(s.routerGoal({ action: 'get', goal_id: 't1', decision_id: chatTimer.event_id }), { code: 'owner_required' });
  await assert.rejects(s.routerGoal({ action: 'propose', objective: 'chat timer leak', decision_id: chatTimer.event_id }), { code: 'owner_required' });

  const plainOwnerTimer = s.timerEvent('tm_plain:1', { delivery: { mode: 'owner' }, purpose: null });
  await assert.rejects(s.routerGoal({ action: 'list', decision_id: plainOwnerTimer.event_id }), { code: 'owner_required' });
  await assert.rejects(s.routerGoal({ action: 'get', goal_id: 't1', decision_id: plainOwnerTimer.event_id }), { code: 'owner_required' });
  await assert.rejects(s.routerGoal({ action: 'propose', objective: 'plain owner timer', decision_id: plainOwnerTimer.event_id }), { code: 'owner_required' });

  const reviewTimer = s.timerEvent('tm_review_ok:1', { delivery: { mode: 'owner' }, purpose: 'goal_review' });
  assert.equal((await s.routerGoal({ action: 'list', decision_id: reviewTimer.event_id })).data.goals.length, 1);
  const prop = await s.routerGoal({ action: 'propose', objective: '合法复盘提议', decision_id: reviewTimer.event_id });
  assert.equal(prop.data.goal.status, 'proposed');

  // Verify create_timer enforces purpose='goal_review' rules and persists purpose into due events.
  const timerStore = new Store(':memory:', logger);
  timerStore.initializeCognition('codex', 'router');
  t.after(() => timerStore.close());
  const timerRepo = new TimerRepository(timerStore.db);
  const dueEvents = [];
  let timerNow = Date.parse('2026-01-01T00:00:00Z');
  const timerConnector = new TimerConnector({
    repository: timerRepo, submitEvent: (ev) => dueEvents.push(ev), now: () => timerNow, logger, autoStart: false,
  });
  const tService = new ActionService({
    config: { workspace: s.workspace, scheduler: 'workers', channel: 'lark', sendTimeoutMs: 3000 },
    store: timerStore, connectors: fakeConnectors({ owners: { lark: s.owner } }), timers: timerRepo, logger,
    clock: () => timerNow, hasTurnInput: () => true,
  });
  const ingest = (fields) => {
    const ev = chatEvent({ chatType: 'p2p', chatId: 'oc_owner_p2p', senderId: s.owner.id, ...fields });
    const row = timerStore.ingest(ev).inbound;
    return { ...row, event_id: ev.eventId };
  };
  const ownerGroup = ingest({ chatType: 'group', chatId: 'oc_group_1', eventId: 'ev-tm-grp', messageId: 'om-tm-grp', text: 'set review' });
  await assert.rejects(tService.call('timer', {
    action: 'create', decision_id: ownerGroup.event_id, title: 'Review', text: 'Review goals', purpose: 'goal_review',
    delivery: { mode: 'owner' }, schedule: { type: 'once', run_at: '2026-01-01T10:00:00Z' },
  }, { authority: 'router' }), { code: 'owner_required' });
  const ownerP2p = ingest({ eventId: 'ev-tm-p2p', messageId: 'om-tm-p2p', text: 'set review' });
  await assert.rejects(tService.call('timer', {
    action: 'create', decision_id: ownerP2p.event_id, title: 'Review', text: 'Review goals', purpose: 'goal_review',
    delivery: { mode: 'chat', source: 'lark', chat_id: 'oc_group_1' }, schedule: { type: 'once', run_at: '2026-01-01T10:00:00Z' },
  }, { authority: 'router' }), { code: 'invalid_input' });
  const createdTimer = await tService.call('timer', {
    action: 'create', decision_id: ownerP2p.event_id, title: 'Weekly review', text: 'Review SOUL and goals', purpose: 'goal_review',
    delivery: { mode: 'owner' }, schedule: { type: 'once', run_at: '2026-01-01T10:00:00Z' },
  }, { authority: 'router' });
  assert.equal(createdTimer.data.purpose, 'goal_review');
  timerNow = Date.parse('2026-01-02T00:00:00Z');
  await timerConnector.fireDueOnce();
  assert.equal(dueEvents.length, 1);
  assert.equal(dueEvents[0].data.timer.purpose, 'goal_review');
  assert.equal(dueEvents[0].data.timer.delivery.mode, 'owner');
  // Ordinary owner timer cannot escalate to purpose='goal_review' on defer.
  const ownerP2p2 = ingest({ eventId: 'ev-tm-plain', messageId: 'om-tm-plain', text: 'set plain reminder' });
  await tService.call('timer', {
    action: 'create', decision_id: ownerP2p2.event_id, title: 'Plain', text: 'Remind me',
    delivery: { mode: 'owner' }, schedule: { type: 'once', run_at: '2026-01-02T10:00:00Z' },
  }, { authority: 'router' });
  timerNow = Date.parse('2026-01-03T00:00:00Z');
  while (await timerConnector.fireDueOnce()) {}
  const plainRaw = dueEvents.find((ev) => ev.content.title === 'Plain');
  assert.ok(plainRaw);
  assert.equal(plainRaw.data.timer.purpose, undefined);
  const plainEv = normalizeEvent(plainRaw);
  const plainRow = timerStore.ingest(plainEv).inbound;
  await assert.rejects(tService.call('timer', {
    action: 'create', decision_id: plainEv.eventId, title: 'Plain', text: 'Remind me', purpose: 'goal_review',
    delivery: { mode: 'owner' }, schedule: { type: 'once', run_at: '2026-01-04T10:00:00Z' },
  }, { authority: 'router' }), { code: 'timer_scope' });
  assert.ok(plainRow);
});

test('concurrent create, concurrent propose cap, propose+create separation, and full-objective dedupe are atomic', async (t) => {
  const s = setup(t);
  const checkGate = Promise.withResolvers();
  let checks = 0;
  s.client.namespace = '';
  s.client.check = async () => {
    checks += 1;
    await checkGate.promise;
    s.client.namespace = 'private-a';
    return { namespace: 'private-a' };
  };
  const p2p = s.inbound({ eventId: 'ev-conc-1', messageId: 'om-conc-1', text: '并发创建目标' });
  const p1 = s.routerGoal({ action: 'create', objective: '并发创建目标 A', decision_id: p2p.event_id });
  const p2 = s.routerGoal({ action: 'create', objective: '并发创建目标 B', decision_id: p2p.event_id });
  await settle();
  assert.equal(checks, 2);
  checkGate.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(s.board.list().length, 1);
  assert.equal(r1.data.goal.id, r2.data.goal.id);
  assert.equal([Boolean(r1.data.duplicate), Boolean(r2.data.duplicate)].filter(Boolean).length, 1);

  // Concurrent propose on a goal_review timer must cap atomically at 5.
  s.client.check = async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { namespace: 'private-a' };
  };
  const reviewTimer = s.timerEvent('tm_cap:1', { delivery: { mode: 'owner' }, purpose: 'goal_review' });
  const batch = await Promise.allSettled(Array.from({ length: 7 }, (_, i) => s.routerGoal({
    action: 'propose', objective: `复盘建议条目 #${i + 1}`, decision_id: reviewTimer.event_id,
  })));
  const okCount = batch.filter((item) => item.status === 'fulfilled').length;
  const limitCount = batch.filter((item) => item.status === 'rejected' && item.reason?.code === 'goal_proposal_limit').length;
  assert.equal(okCount, 5);
  assert.equal(limitCount, 2);

  // On the same p2p message, propose and create must NOT collide.
  const p2pBoth = s.inbound({ eventId: 'ev-both-1', messageId: 'om-both-1', text: '先提议一个并立即创建另一个' });
  const proposed = await s.routerGoal({ action: 'propose', objective: '候选目标 X', decision_id: p2pBoth.event_id });
  const created = await s.routerGoal({ action: 'create', objective: '立即执行目标 Y', decision_id: p2pBoth.event_id });
  assert.notEqual(proposed.data.goal.id, created.data.goal.id);
  assert.equal(created.data.duplicate, undefined);

  // Full-objective dedupe distinguishes objectives sharing >100 leading chars.
  const prefix = '梳理并统一生产环境全链路数据校验规范与异常兜底机制，覆盖所有核心导入导出接口及历史脏数据兼容方案，确保零回归并输出完整变更说明与回滚预案——';
  const longPrefix = prefix + prefix;
  assert.ok(longPrefix.length > 100);
  const reviewTimer2 = s.timerEvent('tm_long:1', { delivery: { mode: 'owner' }, purpose: 'goal_review' });
  const a = await s.routerGoal({ action: 'propose', objective: `${longPrefix} 验收条件 A`, decision_id: reviewTimer2.event_id });
  const b = await s.routerGoal({ action: 'propose', objective: `${longPrefix} 验收条件 B`, decision_id: reviewTimer2.event_id });
  const aDup = await s.routerGoal({ action: 'propose', objective: `${longPrefix} 验收条件 A`, decision_id: reviewTimer2.event_id });
  assert.notEqual(a.data.goal.id, b.data.goal.id);
  assert.equal(aDup.data.duplicate, true);
  assert.equal(aDup.data.goal.id, a.data.goal.id);
});

test('goal(action="get") renders full objective, evidence and result in text, and workdir failure blocks cleanly without crashing', async (t) => {
  const s = setup(t);
  const p2p = s.inbound({ eventId: 'ev-get-1', messageId: 'om-get-1', text: '查看完整详情' });
  const longObjective = '检查全链路导入导出边界条件并补齐回归测试 —— 末尾验收标志：END_MARKER_42';
  await s.routerGoal({ action: 'create', objective: longObjective, rationale: '对齐稳定交付愿景', decision_id: p2p.event_id });
  await settle();
  await s.finish({
    state: 'done', summary: 'completed import checks',
    goal: { complete: true, evidence: 'EVIDENCE_TOKEN_99' },
    draft: 'FINAL_RESULT_PAYLOAD_77',
    artifacts: ['reports/summary.md'],
  });
  const got = await s.routerGoal({ action: 'get', goal_id: 't1', decision_id: p2p.event_id });
  assert.match(got.text, /END_MARKER_42/);
  assert.match(got.text, /对齐稳定交付愿景/);
  assert.match(got.text, /EVIDENCE_TOKEN_99/);
  assert.match(got.text, /FINAL_RESULT_PAYLOAD_77/);
  assert.match(got.text, /reports\/summary\.md/);

  // Block a backlog goal's workdir with a regular file before start; runTurn must mark t2 blocked without unhandledRejection.
  const p2p2 = s.inbound({ eventId: 'ev-eexist-1', messageId: 'om-eexist-1', text: '先记进待办再启动' });
  const t2 = await s.routerGoal({ action: 'create', status: 'open', objective: '目录冲突目标', decision_id: p2p2.event_id });
  const tasksDir = path.join(s.workspace, 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.writeFileSync(path.join(tasksDir, 't2'), 'not a directory');
  const rejections = [];
  const onRejection = (err) => rejections.push(err);
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));

  await s.routerGoal({ action: 'start', goal_id: 't2', revision: t2.data.goal.revision, decision_id: p2p2.event_id });
  for (let i = 0; i < 6; i++) await settle();
  assert.equal(rejections.length, 0);
  assert.equal(s.board.current('t2').status, 'blocked');
  assert.match(s.board.current('t2').reason, /工作目录/);

  // Subsequent goal t3 still starts normally.
  const p2p3 = s.inbound({ eventId: 'ev-after-eexist', messageId: 'om-after-eexist', text: '正常目标' });
  await s.routerGoal({ action: 'create', objective: '目录冲突后的正常目标', decision_id: p2p3.event_id });
  for (let i = 0; i < 6; i++) await settle();
  assert.equal(s.turns.length, 2);
  assert.equal(s.turns[1].task.id, 't3');
});

test('cancel during start resolveWorker() wins and delayed start fails with goal_stale', async (t) => {
  const s = setup(t);
  await s.command('/goal todo 等待启动的目标');
  const t1 = s.board.view(s.board.row('t1'));
  const gate = Promise.withResolvers();
  const origResolve = s.board.resolveWorker;
  s.board.resolveWorker = async () => {
    await gate.promise;
    return origResolve();
  };
  const p2p = s.inbound({ eventId: 'ev-start-cancel', messageId: 'om-start-cancel', text: '启动然后取消' });
  const starting = s.routerGoal({ action: 'start', goal_id: 't1', revision: t1.revision, decision_id: p2p.event_id });
  await settle();
  const cancelled = await s.routerGoal({ action: 'cancel', goal_id: 't1', revision: t1.revision, decision_id: p2p.event_id });
  assert.equal(cancelled.data.goal.status, 'cancelled');
  gate.resolve();
  await assert.rejects(starting, { code: 'goal_stale' });
  await settle();
  assert.equal(s.board.current('t1').status, 'cancelled');
  assert.equal(s.turns.length, 0);
});

test('a filed goal question stops an overdue CLI, holds the slot until exit and settles once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = setup(t);
  await s.add();
  const [worker] = s.turns;
  await s.report({ state: 'progress', summary: 'Reading the samples' });
  t.mock.timers.tick(60_000);
  assert.equal(worker.stopped, false);
  await s.report({ state: 'needs_user', question: 'Which sample?' });
  await s.board.create('Unrelated goal', 1);
  await settle();
  t.mock.timers.tick(29_999);
  assert.equal(worker.stopped, false);
  t.mock.timers.tick(1);
  assert.equal(worker.stopped, true);
  assert.equal(s.tasks.workerFor(worker.authority), null);
  assert.equal(s.turns.length, 1, 'the first process has not exited yet');
  await s.finish(null, { error: 'stopped' }, worker);
  assert.equal(s.turns[1].task.id, 't2');
  assert.equal(s.board.current('t1').status, 'needs_user');
  assert.equal(s.board.current('t1').turns, 1);
  assert.match(s.notices[0].text, /Which sample/);
  await s.finish(done);
  s.boot();
  t.mock.timers.tick(86_400_000);
  await settle();
  assert.equal(s.turns.length, 2);
  assert.equal(s.notices.length, 2, 'one question and one result');
  assert.equal(s.turns[1].stopped, false, 'the settled turn left no exit timer');
});

test('an immediate start with a directory collision reserves its id and leaves the next slot usable', async (t) => {
  const s = setup(t);
  const dir = path.join(s.workspace, 'tasks');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 't1'), 'preserve');
  await s.add();
  assert.equal(s.board.current('t1').status, 'blocked');
  assert.equal(s.board.current('t1').turns, 0);
  assert.match(s.notices[0].text, /工作目录/);
  assert.equal(s.tasks.running.size, 0);
  s.boot();
  await settle();
  assert.equal(s.turns.length, 0);
  await s.add();
  assert.equal(s.turns[0].task.id, 't2');
  await s.finish(done);
  assert.equal(fs.readFileSync(path.join(dir, 't1'), 'utf8'), 'preserve');
});

test('old questions, blockers and next steps stay in history across recovery and interruption', async (t) => {
  const s = setup(t);
  const edit = () => s.board.apply({ action: 'edit', id: 't1', text: 'Use local samples only ' + s.turns.length });
  const { uri } = await s.add();
  await edit();
  await s.finish({ ...step('OUTDATED_NEXT'), artifacts: ['OUTDATED_FILE.md'] });
  assert.equal(s.turns.length, 2);
  assert.doesNotMatch(s.turns[1].prompt, /OUTDATED_NEXT/);
  await edit();
  await s.report({ state: 'needs_user', question: 'OUTDATED_QUESTION' });
  s.boot();
  await settle();
  assert.equal(s.turns.length, 3);
  assert.doesNotMatch(s.turns[2].prompt, /OUTDATED_QUESTION/);
  await edit();
  await s.report({ state: 'blocked', summary: 'OUTDATED_BLOCKER' });
  await s.command('/goal pause t1');
  await s.finish(null);
  assert.equal(s.board.current('t1').status, 'paused');
  assert.equal(s.notices.length, 0);
  const archive = [...s.client.files].find(([key]) => key.includes('/archive/'))[1].content;
  assert.match(archive, /OUTDATED_NEXT[\s\S]*OUTDATED_FILE[\s\S]*OUTDATED_QUESTION[\s\S]*OUTDATED_BLOCKER/);
  assert.doesNotMatch(s.client.files.get(uri).content, /OUTDATED_/);
  await s.command('/goal resume t1 --rounds 1');
  await settle();
  await edit();
  await s.finish({ state: 'blocked', summary: 'OUTDATED_LIMIT' });
  assert.equal(s.board.current('t1').status, 'paused', 'an edit cannot extend the budget');
  assert.doesNotMatch(s.board.current('t1').reason, /OUTDATED_LIMIT/);
  assert.equal(s.turns.length, 4);
});

test('replacing an objective retires a settled question without treating the edit as an answer', async (t) => {
  const s = setup(t);
  await s.add();
  await s.finish({ state: 'needs_user', question: 'Use external staging?' });
  await s.board.apply({ action: 'edit', id: 't1', text: 'Use local files only' });
  await settle();
  assert.equal(s.turns.length, 1);
  assert.equal(s.board.current('t1').status, 'paused');
  assert.equal(s.board.current('t1').question, '');
  assert.equal((await s.command('/goal answer t1 yes')).ok, false);
  await s.command('/goal resume t1');
  await settle();
  assert.match(s.turns[1].prompt, /Use local files only/);
  assert.doesNotMatch(s.turns[1].prompt, /external staging/);
});

test('the first question retries offline delivery with its original key, then never nudges', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = setup(t);
  const channel = s.service.connectors;
  channel.available = () => false;
  await s.add();
  await s.finish({ state: 'needs_user', question: 'Which sample?' });
  assert.equal(s.board.row('t1').notify_pending, 1);
  assert.equal(channel.calls.length, 0);
  const ref = s.notices[0].ref;
  await s.board.apply({ action: 'edit', id: 't1', limit: 4 });
  await settle();
  t.mock.timers.tick(4_999);
  await settle();
  assert.equal(s.notices.length, 1, 'a budget edit does not bypass backoff');
  t.mock.timers.tick(1);
  await settle();
  assert.equal(s.notices.length, 2);
  assert.equal(channel.calls.length, 0);
  channel.available = () => true;
  t.mock.timers.tick(29_999);
  await settle();
  assert.equal(channel.calls.length, 0);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(s.notices.map((n) => n.ref), [ref, ref, ref]);
  assert.equal(channel.calls.length, 1);
  assert.match(channel.calls[0].input.content.text, /Which sample/);
  assert.equal(s.board.row('t1').notify_pending, 0);
  s.boot();
  t.mock.timers.tick(7 * 86_400_000);
  await settle();
  assert.equal(channel.calls.length, 1);
  assert.equal(s.board.current('t1').status, 'needs_user');
  assert.equal(s.turns.length, 1);
  assert.equal(s.tasks.running.size, 0);
});

test('a missing private target leaves the first notice recoverable on restart', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = setup(t);
  const { owners, calls } = s.service.connectors;
  delete owners.lark;
  await s.add();
  await s.finish({ state: 'blocked', summary: 'Waiting for local samples' });
  assert.equal(s.board.row('t1').notify_pending, 1);
  assert.equal(calls.length, 0);
  const ref = s.notices[0].ref;
  owners.lark = s.owner;
  // Upgrade an existing board that only stored the pending bit.
  s.db.exec('ALTER TABLE ov_goals DROP COLUMN notify_revision');
  s.boot();
  await settle();
  t.mock.timers.tick(86_400_000);
  await settle();
  assert.deepEqual(s.notices.map((n) => n.ref), [ref, ref]);
  assert.equal(calls.length, 1);
  assert.equal(s.board.row('t1').notify_pending, 0);
  assert.equal(s.turns.length, 1);
});

test('answering during backoff retires the missing notice before the connector recovers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = setup(t);
  const channel = s.service.connectors;
  channel.available = () => false;
  await s.add();
  await s.finish({ state: 'needs_user', question: 'Which sample?' });
  await s.board.apply({ action: 'answer', id: 't1', text: 'Sample A' });
  await settle();
  channel.available = () => true;
  t.mock.timers.tick(86_400_000);
  await settle();
  assert.equal(channel.calls.length, 0);
  assert.equal(s.board.row('t1').notify_pending, 0);
  assert.equal(s.turns.length, 2);
  await s.finish(done);
  assert.equal(channel.calls.length, 1);
  assert.match(channel.calls[0].input.content.text, /Ready for review/);
});

test('an uncertain send is left to the outbox, without a local resend timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = setup(t);
  let attempts = 0;
  s.service.connectors.invoke = async () => { attempts++; throw new Error('reply lost'); };
  await s.add();
  await s.finish({ state: 'needs_user', question: 'Which sample?' });
  t.mock.timers.tick(7 * 86_400_000);
  await settle();
  assert.equal(attempts, 1);
  assert.equal(s.board.row('t1').notify_pending, 1);
  assert.equal(s.board.row('t1').sync_error, null);
  assert.equal(s.board.current('t1').status, 'needs_user');
});

test('a crash after the outbox sent a question replays the same key across a budget edit', async (t) => {
  const s = setup(t);
  const sent = Promise.withResolvers();
  const release = Promise.withResolvers();
  const notify = s.board.notify;
  s.board.notify = async (...args) => {
    const result = await notify(...args);
    sent.resolve();
    await release.promise;
    return result;
  };
  await s.add();
  await s.finish({ state: 'needs_user', question: 'Which sample?' });
  await sent.promise;
  assert.equal(s.service.connectors.calls.length, 1);
  await s.board.apply({ action: 'edit', id: 't1', limit: 3 });
  s.boot();
  release.resolve();
  await settle();
  assert.equal(s.notices.length, 2);
  assert.equal(s.notices[0].ref, s.notices[1].ref);
  assert.equal(s.service.connectors.calls.length, 1);
  assert.equal(s.board.row('t1').notify_pending, 0);
  assert.equal(s.board.current('t1').status, 'needs_user');
});

test('entry policy reserves goals for outcome-dependent iterative work and keeps predictable tasks ordinary', () => {
  const policy = assembleConversationPolicy({ scheduler: 'workers' });
  assert.match(policy, /predictable, step-known work/);
  assert.match(policy, /ordinary external-action or restart tasks/);
  assert.match(policy, /depends on the outcome of the previous experiment or check/);
  assert.match(policy, /\[goal handoff\]/);
});

test('restart handoff with owner approval routes through Router inbox, survives reboot, and resumes verification once', async (t) => {
  const s = setup(t);
  const created = await s.add(3);
  await settle();
  const question = '更新已落盘并测过，重启会短暂中断服务，现在可以重启吗？';
  await s.finish({
    state: 'needs_user',
    question,
    summary: 'Files updated and tests passed; ready for primary restart.',
    handoff: {
      kind: 'restart',
      target: 'primary',
      action: '确认仍为旧进程后重启 primary 一次',
      payload: '/tmp/pre-restart-handoff.md',
      needs_approval: true,
    },
  });
  assert.equal(s.turns.length, 1);
  assert.equal(s.notices.length, 1);
  assert.equal(s.service.connectors.calls.at(-1).input.content.text, question);

  const waiting = s.board.view(s.board.row('t1'));
  assert.equal(waiting.status, 'needs_user');
  assert.equal(waiting.handoff.status, 'awaiting_approval');
  assert.match(s.board.hintFor({ chatType: 'p2p' }, { owner: true }), new RegExp(`handoff=${waiting.handoff.id}:restart:awaiting_approval`));

  const waitingDetail = executeTasksCommand(parseCommand('/tasks t1'), {
    event: { chatType: 'p2p', senderType: 'user' },
    connectors: { isOwner: () => true },
    tasks: s.tasks,
  });
  assert.match(waitingDetail.text, /交接：重启 · primary · 等你确认/);
  assert.match(JSON.stringify(waitingDetail.card), /答复并交接/);

  // Owner approves: worker must NOT wake yet; handoff goes to Router inbox.
  const answered = await s.board.apply({ action: 'answer', id: 't1', revision: waiting.revision, text: 'ok，可以重启' });
  await settle();
  assert.equal(s.turns.length, 1);
  assert.equal(answered.status, 'handing_off');
  const live = s.board.view(s.board.row('t1'));
  assert.equal(live.handoff.status, 'dispatched');
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM inbox_pending').get().n, 1);
  const inboxRow = s.db.prepare('SELECT * FROM inbox_pending LIMIT 1').get();
  const inboxItem = JSON.parse(inboxRow.item_json);
  const inboxMeta = JSON.parse(inboxRow.meta_json);
  assert.equal(inboxMeta.kind, 'goal.handoff');
  assert.match(inboxItem.text, new RegExp(`handoff_id=${live.handoff.id}`));
  assert.match(inboxItem.text, new RegExp(`revision=${live.revision}`));
  assert.match(inboxItem.text, /approval_text: ok，可以重启/);
  assert.match(inboxItem.text, /\/tmp\/pre-restart-handoff\.md/);

  // Duplicate answer is rejected cleanly and does not enqueue another handoff.
  await assert.rejects(
    s.board.apply({ action: 'answer', id: 't1', revision: waiting.revision, text: '再重启一次' }),
    (err) => err.code === 'goal_stale',
  );
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM inbox_pending').get().n, 1);
  assert.equal(s.turns.length, 1);

  // Ended worker token cannot settle its own handoff.
  await assert.rejects(
    s.service.call('goal', {
      action: 'handoff_result', goal_id: 't1', handoff_id: live.handoff.id, revision: live.revision, outcome: 'restarting',
    }, { authority: s.turns[0].authority }),
    (err) => err.code === 'authority_revoked' || err.code === 'owner_required',
  );
  // Even calling goalAction directly as a worker task is refused.
  await assert.rejects(
    s.service.goalAction({
      action: 'handoff_result', goal_id: 't1', handoff_id: live.handoff.id, revision: live.revision, outcome: 'restarting',
    }, { task: 't1', authority: 'router', trace: {} }),
    (err) => err.code === 'owner_required',
  );

  // Router overview includes handing_off in 进行中 with pause/stop controls.
  const overview = executeTasksCommand(parseCommand('/tasks'), {
    event: { chatType: 'p2p', senderType: 'user' },
    connectors: { isOwner: () => true },
    tasks: s.tasks,
  });
  assert.match(overview.text, /进行中[\s\S]*t1 交接中/);

  // Router claims restart (no decision_id needed). Duplicate claim is rejected.
  const claimed = await s.routerGoal({
    action: 'handoff_result', goal_id: 't1', handoff_id: live.handoff.id, revision: live.revision, outcome: 'restarting',
  });
  assert.equal(claimed.data.goal.handoff.status, 'restarting');
  await assert.rejects(
    s.routerGoal({
      action: 'handoff_result', goal_id: 't1', handoff_id: live.handoff.id, revision: live.revision, outcome: 'restarting',
    }),
    (err) => err.code === 'goal_state',
  );

  // Calling restore() inside the SAME bootId must NOT prematurely wake the worker.
  s.board.restore();
  await settle();
  assert.equal(s.turns.length, 1);
  assert.equal(s.board.current('t1').status, 'handing_off');

  // Consume inbox item as Router would before reboot, then reboot (new bootId).
  s.db.prepare('DELETE FROM inbox_pending').run();
  s.boot();
  await settle();
  assert.equal(s.board.current('t1').status, 'active');
  assert.equal(s.board.view(s.board.row('t1')).handoff.status, 'succeeded');
  assert.equal(s.turns.length, 2);
  assert.match(s.turns[1].prompt, /## Handoff[\s\S]*- status: succeeded[\s\S]*已重启并恢复启动/);

  // Post-restart verification completes the goal and archives terminal handoff.
  await s.finish(done);
  assert.equal(s.board.current('t1').status, 'done');
  assert.equal(s.board.current('t1').handoff, undefined);
  assert.equal(created.id, 't1');
});

test('already-authorized external_action handoff dispatches straight to Router without spamming owner and blocks duplicates', async (t) => {
  const s = setup(t);
  await s.add(3);
  await settle();
  await s.finish({
    state: 'done',
    summary: 'Prepared PR body for release',
    goal: { complete: false, evidence: 'patch tested locally', next: 'verify published PR URL after Router opens it' },
    handoff: {
      kind: 'external_action',
      target: 'repo/main',
      action: 'open PR with prepared payload',
      payload: 'title: fix\nbody: tested',
      needs_approval: false,
    },
  });
  assert.equal(s.turns.length, 1);
  assert.equal(s.notices.length, 0);
  const live = s.board.view(s.board.row('t1'));
  assert.equal(live.status, 'handing_off');
  assert.equal(live.handoff.status, 'dispatched');

  await s.routerGoal({
    action: 'handoff_result', goal_id: 't1', handoff_id: live.handoff.id, revision: live.revision, outcome: 'claimed',
  });
  await assert.rejects(
    s.routerGoal({
      action: 'handoff_result', goal_id: 't1', handoff_id: live.handoff.id, revision: live.revision, outcome: 'claimed',
    }),
    (err) => err.code === 'goal_state',
  );

  // Settling as succeeded resumes worker for verification turn.
  await s.routerGoal({
    action: 'handoff_result', goal_id: 't1', handoff_id: live.handoff.id, revision: live.revision,
    outcome: 'succeeded', detail: 'PR #42 opened',
  });
  await settle();
  assert.equal(s.board.current('t1').status, 'active');
  assert.equal(s.turns.length, 2);
  assert.match(s.turns[1].prompt, /PR #42 opened/);
});

test('pausing, cancelling, declining or editing criteria cancels unexecuted handoffs safely', async (t) => {
  const s = setup(t);
  await s.add(3);
  await settle();
  await s.finish({
    state: 'done',
    summary: 'Prepared restart',
    goal: { complete: false, evidence: 'checked files', next: 'verify restart' },
    handoff: { kind: 'restart', target: 'primary', action: 'restart once', needs_approval: false },
  });
  const live = s.board.view(s.board.row('t1'));
  // Pause invalidates the dispatched handoff so Router cannot execute it.
  await s.board.apply({ action: 'pause', id: 't1', revision: live.revision });
  assert.equal(s.board.view(s.board.row('t1')).handoff.status, 'cancelled');
  await assert.rejects(
    s.routerGoal({
      action: 'handoff_result', goal_id: 't1', handoff_id: live.handoff.id, revision: live.revision, outcome: 'restarting',
    }),
    (err) => err.code === 'goal_stale',
  );

  // Resume and trigger an external_action handoff, then edit objective to cancel it.
  await s.board.apply({ action: 'resume', id: 't1' });
  await settle();
  await s.finish({
    state: 'done',
    summary: 'Ready to publish comment',
    goal: { complete: false, evidence: 'draft reviewed', next: 'verify comment' },
    handoff: { kind: 'external_action', target: 'doc-1', action: 'post comment', needs_approval: false },
  });
  const live2 = s.board.view(s.board.row('t1'));
  await s.board.apply({ action: 'edit', id: 't1', revision: live2.revision, text: '新的验收条件' });
  assert.equal(s.board.current('t1').status, 'paused');
  assert.equal(s.board.view(s.board.row('t1')).handoff.status, 'cancelled');

  // Owner declining in approval_text lets Router cancel cleanly without waking worker.
  await s.board.apply({ action: 'resume', id: 't1' });
  await settle();
  await s.finish({
    state: 'needs_user',
    question: '现在重启吗？',
    summary: 'Ready to restart',
    handoff: { kind: 'restart', target: 'primary', action: 'restart once', needs_approval: true },
  });
  const wait3 = s.board.view(s.board.row('t1'));
  await s.board.apply({ action: 'answer', id: 't1', revision: wait3.revision, text: '先别重启' });
  await settle();
  const live3 = s.board.view(s.board.row('t1'));
  assert.equal(s.turns.length, 3);
  await s.routerGoal({
    action: 'handoff_result', goal_id: 't1', handoff_id: live3.handoff.id, revision: live3.revision,
    outcome: 'cancelled', detail: 'owner declined restart',
  });
  await settle();
  assert.equal(s.board.current('t1').status, 'paused');
  assert.equal(s.turns.length, 3);
});

test('handoff failure, interrupted dispatch recovery, turn budget cap, and invalid handoff schemas', async (t) => {
  const s = setup(t);
  await s.add(3);
  await settle();

  // Validation checks
  await assert.rejects(
    s.report({
      state: 'done', summary: 'x', goal: { complete: false, evidence: 'ok', next: 'next' },
      handoff: { kind: 'restart', target: 'primary', action: 'restart', needs_approval: true },
    }),
    /needs_user/,
  );
  await assert.rejects(
    s.report({
      state: 'needs_user', question: 'ok?',
      handoff: { kind: 'restart', target: 'primary', action: 'restart', needs_approval: false },
    }),
    /state=done/,
  );
  await assert.rejects(
    s.report({
      state: 'done', summary: 'x', goal: { complete: true, evidence: 'ok' }, draft: 'done',
      handoff: { kind: 'external_action', target: 'x', action: 'y', needs_approval: false },
    }),
    /goal\.complete=false/,
  );

  // Dispatched handoff whose inbox item disappeared before restart becomes blocked instead of re-executing.
  await s.finish({
    state: 'done', summary: 'ready', goal: { complete: false, evidence: 'ok', next: 'verify' },
    handoff: { kind: 'external_action', target: 'repo/pr', action: 'publish', needs_approval: false },
  });
  await settle();
  s.db.prepare('DELETE FROM inbox_pending').run();
  s.boot();
  await settle();
  assert.equal(s.board.current('t1').status, 'blocked');
  assert.equal(s.board.view(s.board.row('t1')).handoff.status, 'failed');
  assert.equal(s.notices.length, 1);

  // Turn budget exhaustion pauses without dispatching handoff.
  await s.board.apply({ action: 'resume', id: 't1', limit: 1 });
  await settle();
  await s.finish({
    state: 'done', summary: 'last turn', goal: { complete: false, evidence: 'ok', next: 'verify' },
    handoff: { kind: 'external_action', target: 'repo/pr', action: 'publish', needs_approval: false },
  });
  assert.equal(s.board.current('t1').status, 'paused');
  assert.match(s.board.current('t1').reason, /已用完本批轮数/);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM inbox_pending').get().n, 0);

  // Explicit failed outcome blocks the goal and notifies owner cleanly.
  await s.board.apply({ action: 'resume', id: 't1', limit: 3 });
  await settle();
  await s.finish({
    state: 'done', summary: 'retry publish', goal: { complete: false, evidence: 'ok', next: 'verify' },
    handoff: { kind: 'external_action', target: 'repo/pr', action: 'publish', needs_approval: false },
  });
  await settle();
  const liveFail = s.board.view(s.board.row('t1'));
  await s.routerGoal({
    action: 'handoff_result', goal_id: 't1', handoff_id: liveFail.handoff.id, revision: liveFail.revision,
    outcome: 'failed', detail: 'permission denied',
  });
  await settle();
  assert.equal(s.board.current('t1').status, 'blocked');
  assert.equal(s.board.view(s.board.row('t1')).handoff.status, 'failed');
  assert.match(s.notices.at(-1).text, /permission denied/);
  s.db.prepare('DELETE FROM inbox_pending').run();

  // Inbox restore preserves goal.handoff past maxAgeMs.
  const old = Date.now() - 10 * 86_400_000;
  s.db.prepare('INSERT INTO inbox_pending(scope_key, seq, item_json, meta_json, created_at_ms) VALUES (?, NULL, ?, ?, ?)')
    .run('goal:test', JSON.stringify({ text: '[goal handoff]' }), JSON.stringify({ kind: 'goal.handoff' }), old);
  const inbox = new MessageInbox({ db: s.db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
  assert.equal(inbox.restore(), 1);
});
