/** A one-use link from a completed Factory chat to Claude Code's own transcript. */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Folder, Message } from './claude-code.js';

type Scope = { model: string; tools?: string; folders: Folder[] };
type Checkpoint = {
  resume?: { id: string; input: string };
  save: (id: string, history: Message[], answer: string) => void;
};
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** A directory can be recreated at the same path. Edits inside it must not change its identity. */
function folderKey({ path, name, base, main, github, identity }: Folder) {
  const { dev, ino, birthtimeNs } = statSync(path, { bigint: true });
  return [name, path, main, base, github, identity, String(dev), String(ino), String(birthtimeNs)];
}

/** A named branch keeps its identity when the worker commits. A detached review is
 * specific to one commit. Unrecognized Git metadata disables only this checkpoint. */
function checkoutKey({ identity }: Folder) {
  if (!identity?.checkout) return;
  const { headFile } = identity.checkout;
  if (!lstatSync(headFile).isFile()) throw new Error('Missing worktree HEAD');
  const head = readFileSync(headFile, 'utf8').trim();
  if (head === `ref: refs/heads/${identity.branch}` || /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) return head;
  throw new Error('Unexpected worktree HEAD');
}

/** Remove the pointer before the CLI can append anything to its transcript, even if the server then dies. */
function take(file: string) {
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return;
    const raw = info.isFile() && info.size <= 512 && readFileSync(file, 'utf8');
    unlinkSync(file);
    if (raw) return JSON.parse(raw);
  } catch {
    // Missing, damaged or unavailable storage is a cache miss.
  }
}

/** The chat API accepts either a string or a single text part for the same words. */
function content({ content }: Message) {
  return Array.isArray(content) && content.length === 1 && content[0].type === 'text' ? content[0].text : content;
}

const turn = (message: Message) => message.role !== 'system' && message.role !== 'developer';

/** Mastra serializes tool argument objects again, sometimes in a different key order. */
function argumentsKey(raw: string) {
  try {
    return JSON.stringify(JSON.parse(raw), (_, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    });
  } catch {
    return raw;
  }
}

function turnKey(message: Message) {
  const calls = message.tool_calls?.map(call => [call.id, call.function.name, argumentsKey(call.function.arguments)]);
  return JSON.stringify([message.role, content(message) ?? '', message.tool_call_id, calls ?? []]);
}

/** Live routing can tolerate a shortened history or a missing tool result. A checkpoint cannot
 * certify a conversation the worker never saw. Require the exact prefix and one result per call. */
export function continues(history: Message[], sent: Message, messages: Message[]) {
  const before = [...history.filter(turn), sent];
  const next = messages.filter(turn);
  if (next.length < before.length || before.some((message, i) => turnKey(message) !== turnKey(next[i]))) return false;
  const pending = new Set(sent.tool_calls?.map(call => call.id));
  for (const message of next.slice(before.length)) {
    if (message.role === 'user' && !pending.size) continue;
    if (message.role !== 'tool' || !message.tool_call_id || !pending.delete(message.tool_call_id)) return false;
  }
  return !pending.size;
}

export class ClaudeRecovery {
  readonly #dir: string;
  readonly #key: Buffer;

  constructor(data: string, secret: string) {
    // The bridge clears the sibling claude/ directory every time it starts.
    this.#dir = join(data, 'claude-resume');
    this.#key = createHmac('sha256', secret).update('claude-resume-v1').digest();
  }

  begin(chat: string, scope: Scope, messages: Message[]): Checkpoint {
    const file = join(this.#dir, createHash('sha256').update(chat).digest('hex') + '.json');
    const checkouts = () => JSON.stringify(scope.folders.map(checkoutKey));
    let context: string, initial: string, saved;
    try {
      mkdirSync(this.#dir, { mode: 0o700, recursive: true });
      if (!lstatSync(this.#dir).isDirectory()) throw new Error('Invalid checkpoint folder');
      saved = take(file);
      context = JSON.stringify([chat, scope.model, scope.tools, scope.folders.map(folderKey)]);
      initial = checkouts();
    } catch {
      return { save() {} };
    }
    // Current system instructions are supplied separately on every launch. Bind all the turns
    // that would otherwise be reconstructed, including tool calls and their individual results.
    const sign = (id: string, history: Message[], heads: string) => {
      const mac = createHmac('sha256', this.#key).update(context).update(heads).update(id);
      for (const message of history) if (turn(message)) mac.update(turnKey(message));
      return mac.digest('hex');
    };
    const save = (id: string, history: Message[], answer: string) => {
      if (!UUID.test(id) || !answer.trim()) return;
      const temp = file + '.' + randomUUID();
      try {
        const signature = sign(id, [...history, { role: 'assistant', content: answer }], checkouts());
        writeFileSync(temp, JSON.stringify({ version: 1, id, signature }), { mode: 0o600, flag: 'wx' });
        renameSync(temp, file);
      } catch {
        // Never lose a successful answer because its checkpoint could not be saved.
        try { rmSync(temp, { force: true }); } catch {}
      }
    };
    if (saved?.version === 1 && typeof saved.id === 'string' && UUID.test(saved.id)) {
      const last = messages.map(message => message.role).lastIndexOf('assistant');
      const fresh = messages.slice(last + 1);
      if (last >= 0 && fresh.length && fresh.every(message => message.role === 'user' && typeof content(message) === 'string')
        && saved.signature === sign(saved.id, messages.slice(0, last + 1), initial)) {
        const input = fresh.map(content).join('\n\n');
        if (input.trim()) return { resume: { id: saved.id, input }, save };
      }
    }
    return { save };
  }
}
