// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The file format from agent-plugins/skills/ov-kanban. The daemon acts as
// the single writer for this private board. Never run the Skill's external
// loop or let a worker use another OpenViking identity.
import { createHash } from 'node:crypto';

const digest = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const stamp = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, '+0000');
const status = { proposed: 'open', open: 'open', active: 'in_progress', handing_off: 'blocked', paused: 'blocked', blocked: 'blocked',
  needs_user: 'needs_user', done: 'done', cancelled: 'cancelled' };

export function kanbanPath(instanceId, name) {
  const board = `ovsa-${instanceId}`;
  if (!/^ovsa-[a-z][a-z0-9-]{0,31}$/.test(board) || !/^\d{4}-\d\d-\d\d-[a-f0-9]{12}$/.test(name)) {
    throw new Error('Invalid OV Kanban path');
  }
  const root = `viking://~/resources/kanban/${board}`;
  return { board, uri: `${root}/${name}.md`, archive: `${root}/archive/${name}.md` };
}

export function taskMarkdown(goal) {
  const { board, archive } = kanbanPath(goal.instance, goal.name);
  const log = goal.log.map((entry) => `- ${stamp(entry.at)} ${entry.text}`);
  const quote = (text) => text ? text.split('\n').map((line) => `> ${line}`) : [];
  return [
    '---', `id: ${goal.name}`, `title: ${JSON.stringify(goal.title)}`, `status: ${status[goal.status]}`,
    `owner:${goal.status === 'active' ? ` ovsa@${goal.instance}` : ''}`, `board: ${board}`,
    `updated: ${stamp(goal.updatedAt)}`, `ovsa_task: ${goal.id}`, `ovsa_revision: ${goal.revision}`,
    `ovsa_state: ${goal.status}`, '---', '',
    '## Goal', `- [${goal.status === 'done' ? 'x' : ' '}] ${goal.objective.replaceAll('\n', '\n  ')}`, '',
    '## Context', `OVSA ${goal.instance} / ${goal.id} · ${goal.turns}/${goal.until}`,
    `Archive: ${archive}`,
    ...(goal.rationale ? [`Rationale: ${goal.rationale.replaceAll('\n', '\n  ')}`] : []),
    ...quote(goal.reason), '',
    '## Decisions', ...goal.decisions.map((entry) => `- ${entry}`), '',
    '## Progress', ...goal.progress.map((entry) => `- ${entry}`),
    ...(goal.artifacts ?? []).map((uri) => `- ${uri}`), ...quote(goal.result), '',
    '## Next', ...(goal.next ? [`- [ ] ${goal.next}`] : []), '',
    '## Questions', ...quote(goal.question), '',
    ...(goal.handoff ? [
      '## Handoff',
      `- id: ${goal.handoff.id}`,
      `- status: ${goal.handoff.status}`,
      `- kind: ${goal.handoff.kind}`,
      `- target: ${goal.handoff.target}`,
      `- action: ${goal.handoff.action}`,
      ...(goal.handoff.payload ? [`- payload: ${goal.handoff.payload.replaceAll('\n', '\n  ')}`] : []),
      ...(goal.handoff.approval ? [`- approval: ${goal.handoff.approval.replaceAll('\n', '\n  ')}`] : []),
      ...(goal.handoff.outcome ? [`- outcome: ${goal.handoff.outcome.replaceAll('\n', '\n  ')}`] : []),
      '',
    ] : []),
    '## Log', ...log, '',
  ].join('\n');
}

// Move replaced steps and older records verbatim. Revision numbers also
// identify an append whose acknowledgement was lost during a restart.
export function fold(goal, replaced = [], previous) {
  const lines = replaced.filter(Boolean);
  if (previous && status[previous] !== status[goal.status]) {
    lines.unshift(`${status[previous]} -> ${status[goal.status]}`);
  }
  while (goal.log.length > 10) {
    const old = goal.log.shift();
    lines.push(`- ${stamp(old.at)} ${old.text}`);
  }
  for (const list of [goal.progress, goal.decisions]) {
    while (list.length > 10) lines.push(`- ${list.shift()}`);
  }
  return lines.length ? `### ${stamp(goal.updatedAt)} ovsa@${goal.instance} · ${goal.id} #${goal.revision}\n\n${lines.join('\n')}\n\n` : '';
}

const conflict = () => Object.assign(new Error('OV Kanban content changed'), { code: 'goal_conflict' });

async function read(client, uri) {
  try {
    const { result, meta } = await client.json(`/api/v1/content/read?uri=${encodeURIComponent(uri)}&offset=0&limit=-1&raw=true&with_meta=true`);
    if (typeof result !== 'string') throw conflict();
    return { text: result, hash: digest(result), version: meta?.timestamp_version };
  } catch (error) {
    if (error.httpStatus === 404) return { text: '', hash: null };
    throw error;
  }
}

async function write(client, uri, current, text, append, signal) {
  // A read or partial publish can outlive its daemon. Let the replacement
  // replay the queued bytes instead of starting another write after stop.
  const send = (route, body) => {
    signal?.throwIfAborted();
    return client.json(route, body);
  };
  const mode = current.hash === null ? 'create' : append ? 'append' : 'replace';
  const payload = { uri, mode, content: text, wait: false };
  if (mode !== 'create' && current.version != null) {
    // Never round a version or silently drop a precondition supplied by OV.
    if (!Number.isSafeInteger(current.version) || current.version < 0) throw conflict();
    payload.expected_timestamp_version = current.version;
  }
  try {
    await send('/api/v1/content/write', payload);
  } catch (error) {
    // Older OV versions require an existing parent on first creation.
    if (mode !== 'create' || error.httpStatus !== 404) throw error;
    const parts = uri.slice('viking://~/resources/'.length).split('/').slice(0, -1);
    let dir = 'viking://~/resources';
    for (const part of parts) {
      dir += `/${part}`;
      try { await send('/api/v1/fs/mkdir', { uri: dir }); } catch (mkdirError) {
        if (mkdirError.ovCode !== 'ALREADY_EXISTS' && mkdirError.httpStatus !== 409) throw mkdirError;
      }
    }
    await send('/api/v1/content/write', payload);
  }
}

// The durable outbox retains the exact bytes until both files agree. A
// partial publish (archive only) or a lost reply can be replayed safely.
// Never recreate a previously published file that disappeared or overwrite
// another agent's changes. Use timestamp preconditions when OV returns them.
export async function publishKanban(client, path, change, previous, signal) {
  const file = await read(client, path.uri);
  const hash = digest(change.body);
  if (file.hash !== previous.file_hash && file.hash !== hash) throw conflict();
  let archiveHash = previous.archive_hash;
  if (change.archive) {
    const archive = await read(client, path.archive);
    if (archive.hash === archiveHash) {
      await write(client, path.archive, archive, change.archive, true, signal);
      archiveHash = digest(archive.text + change.archive);
    } else if (archive.text.endsWith(change.archive)
      && (archiveHash === null ? archive.text === change.archive
        : digest(archive.text.slice(0, -change.archive.length)) === archiveHash)) {
      archiveHash = archive.hash;
    } else throw conflict();
  }
  if (file.hash !== hash) await write(client, path.uri, file, change.body, false, signal);
  return { hash, archiveHash };
}

export async function verifyKanban(client, goal) {
  const file = await read(client, kanbanPath(goal.instance, goal.name).uri);
  if (file.text !== taskMarkdown(goal)) throw conflict();
  return file.text;
}
