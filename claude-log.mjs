/**
 * Reads the tool calls that Claude Code made by itself in a `-my-mac` run. Mastra does not run those
 * tools, so they are in no trace. Claude Code writes them into its own session logs:
 *
 *   ~/.claude/projects/<folder that ends in -factory-<chat id>>/<session id>.jsonl
 *   ~/.claude/projects/<the same folder>/<session id>/subagents/agent-<id>.jsonl
 *
 * It only reads, and it returns names and times, never what a call said. The format of the logs
 * belongs to Claude Code and can change, so only the fields named here are used, and a line or a
 * record that does not fit is skipped. What the gate decided about a call is in no log.
 *
 * The folder names a worktree, not a chat. A chat that works in the worktree of another session (one card,
 * two sessions) has its log under the name of that session, so its own log is reported as not found. The
 * calls of two such chats at the same time are not told apart. A log that cannot be read, or that is too
 * large for one string (about 512 MB), counts as absent.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CHAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID = /^[\w-]+$/;
const OURS = 'mcp__mastra__';

const list = folder => {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
};
const logs = folder => list(folder).filter(entry => entry.isFile() && entry.name.endsWith('.jsonl')).map(entry => join(folder, entry.name));

function records(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const found = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const record = JSON.parse(line);
      if (record && typeof record === 'object') found.push(record);
    } catch {
      // A line that is cut off, or one that a later Claude Code writes in another form.
    }
  }
  return found;
}

const isId = id => typeof id === 'string' && ID.test(id);
/** A resumed session can repeat a record. The earliest one counts, whichever file is read first. */
const keep = (map, id, value) => {
  if (!map.has(id) || value.at < map.get(id).at) map.set(id, value);
};

/**
 * The tool calls of one chat that began between `from` and `to` (milliseconds), in the order of their start.
 * `found` is false when no log of the chat has a record in that time. A call that Mastra ran is left out,
 * because the trace has it.
 */
export function claudeTools({ chat, from, to, projects = join(homedir(), '.claude', 'projects') }) {
  if (typeof chat !== 'string' || !CHAT.test(chat)) return { found: false, calls: [] };
  const files = [];
  for (const entry of list(projects)) {
    if (!entry.isDirectory() || !entry.name.endsWith(`-factory-${chat}`)) continue;
    const folder = join(projects, entry.name);
    for (const path of logs(folder)) files.push({ path, agent: false });
    for (const session of list(folder)) if (session.isDirectory()) for (const path of logs(join(folder, session.name, 'subagents'))) files.push({ path, agent: true });
  }
  const begun = new Map(), ended = new Map();
  let found = false;
  for (const { path, agent } of files) {
    for (const record of records(path)) {
      const at = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
      const parts = record.message?.content;
      if (!Number.isFinite(at) || !Array.isArray(parts) || !['assistant', 'user'].includes(record.type)) continue;
      if (at >= from && at <= to) found = true;
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        if (record.type === 'assistant' && part.type === 'tool_use' && isId(part.id) && typeof part.name === 'string') {
          keep(begun, part.id, { at, name: part.name.replace(/[^\w.:-]/g, '?').slice(0, 80), agent: agent || record.isSidechain === true });
        }
        if (record.type === 'user' && part.type === 'tool_result' && isId(part.tool_use_id)) {
          keep(ended, part.tool_use_id, { at, failed: part.is_error === true });
        }
      }
    }
  }
  const calls = [...begun]
    .filter(([, call]) => call.at >= from && call.at <= to && !call.name.startsWith(OURS))
    .map(([id, { at, name, agent }]) => ({ id, name, started: at, agent, ended: ended.get(id)?.at ?? null, failed: ended.get(id)?.failed ?? false }))
    .sort((one, other) => one.started - other.started);
  return { found, calls };
}

/**
 * The calls as steps of a trace, in the form that `traces.mjs` prints. A call goes under the `-my-mac`
 * model step that was running when it began, and to the top when there was none. Of two such steps the one
 * that comes later in `steps` gets it. The last such step is still open when it has not ended: nothing is
 * written while the model thinks, so the time it was last seen says little. An earlier one that has not ended
 * was cut off, for example by a restart of the server, and takes no calls after it was last seen.
 */
export function place(calls, steps) {
  const runs = steps.filter(step => step.type === 'model_generation' && (/-my-mac$/.test(step.model ?? '') || /-my-mac'$/.test(step.name ?? '')));
  return calls.map(call => ({
    id: `claude:${call.id}`,
    parent: runs.filter(step => step.started <= call.started && call.started <= (step.ended === false && step === runs.at(-1) ? Infinity : step.seen)).at(-1)?.id ?? null,
    name: `${call.agent ? 'claude code agent' : 'claude code'}: '${call.name}'`,
    type: 'claude_tool',
    started: call.started,
    seen: call.ended ?? call.started,
    ended: call.ended !== null,
    failed: call.failed,
    outcome: null,
  }));
}
