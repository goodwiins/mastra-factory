/**
 * Publishes one pushed commit to GitHub as a draft pull request, after the owner said Allow.
 *
 * A session pushes into its outbox (see locked-sandbox.ts). An agent wrote that folder, so nothing
 * in it is trusted: Git never runs inside it. This file reads the branch from its file, copies the
 * commit's new objects into a store of its own with every object checked, and from then on uses
 * that copy only. The outbox's settings and hooks are never read.
 *
 * The owner's answer is for one commit of one branch with one title. It is used once and lasts ten
 * minutes. Without it, or after any error, nothing leaves this Mac. Nothing here forces a push,
 * deletes a branch or writes to the base branch.
 */
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { finished } from 'node:stream/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { AUTHOR, outboxOf } from './locked-sandbox.js';
import { KEYS } from './outgoing.js';
import { secretFile, visible } from './risk.js';

const run = promisify(execFile);

export const ALLOW = 'Allow once';
const CHOICES = [
  { label: ALLOW, description: 'Publish this commit and open the draft pull request.' },
  { label: 'Deny', description: 'Publish nothing.' },
];
const LASTS = 10 * 60_000;
const COMMIT = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/;
/** Most files a store may hold before it is refused, and the largest copy in bytes. */
const MOST_FILES = 50_000;
const LARGEST = 200 * 1024 * 1024;

export type Project = { name: string; path: string; base?: string; github?: string };
export type Options = {
  data: string;
  /** For tests: the address a repository is pushed to, and the `gh` to use. */
  remote?: (github: string) => string;
  gh?: string;
};
type Asked = { sessionId: string; name: string; github: string; branch: string; base: string; commit: string; title: string; body: string; until?: number };
/** Mastra supplies the active session and resolved PR alongside the commit requested by the tool. */
export type PublicationTarget = { sessionId: string; headSha?: string; pullRequestId?: string };
type Publication = { github: string; branch: string; base: string; title: string; body?: string; target?: PublicationTarget };

/** An agent's words on one line, with tricks made visible and a note when some are left out. */
function plain(text: string, most: number) {
  const whole = visible(text).replace(/\n/g, ' ⏎ ');
  return whole.length > most ? `${whole.slice(0, most)} [shortened: ${whole.length} characters in all. Deny if the hidden part matters.]` : whole;
}

/** A branch name as plain as the ones Mastra makes. Anything else is refused. */
export function branchName(name: string) {
  const plain =
    /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(name) &&
    !/\.\.|\/\/|\/\.|\.\/|@\{|\.lock(\/|$)|[./]$/.test(name) &&
    !/^(HEAD|main|master|trunk|develop|production|release)$/i.test(name) &&
    !name.startsWith('refs/');
  if (!plain) throw new Error(`The branch name ${JSON.stringify(visible(name).slice(0, 80))} is not one this server publishes.`);
  return name;
}

/** A folder or file that is really there, and is not a link to somewhere else. */
function plainEntry(path: string, kind: 'folder' | 'file') {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return false;
  if (entry.isSymbolicLink() || !(kind === 'folder' ? entry.isDirectory() : entry.isFile())) {
    throw new Error('The outbox holds a link or an unexpected kind of file. Nothing was read from it.');
  }
  return true;
}

/** Refuses an outbox with a link anywhere in it, or with more files than a push makes. */
async function noLinks(folder: string) {
  let count = 0;
  const walk = async (path: string): Promise<void> => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (++count > MOST_FILES) throw new Error('The outbox holds too many files.');
      if (entry.isDirectory()) await walk(join(path, entry.name));
      else if (!entry.isFile()) throw new Error('The outbox holds a link or an unexpected kind of file. Nothing was read from it.');
    }
  };
  plainEntry(folder, 'folder');
  await walk(folder);
}

/** The commit a branch of the outbox points at, read from its file. Git does not run for this. */
export function pushed(outbox: string, branch: string): string | undefined {
  branchName(branch);
  let path = outbox;
  const parts = ['refs', 'heads', ...branch.split('/')];
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    if (!plainEntry(path, index === parts.length - 1 ? 'file' : 'folder')) {
      path = '';
      break;
    }
  }
  let commit: string | undefined;
  if (path) commit = readFileSync(path, 'utf8').trim();
  else if (plainEntry(join(outbox, 'packed-refs'), 'file')) {
    const line = readFileSync(join(outbox, 'packed-refs'), 'utf8').split('\n').find(text => text.endsWith(` refs/heads/${branch}`));
    commit = line?.split(' ')[0];
  }
  if (commit !== undefined && !COMMIT.test(commit)) throw new Error('The outbox names something other than a commit for this branch.');
  return commit;
}

const refused = (why: string) => new Error(`${why} Nothing was published. Call pull_request_ask_owner first: only the owner can allow publishing.`);

export class Publisher {
  readonly #data: string;
  readonly #remote: (github: string) => string;
  readonly #gh: string;
  readonly #stores = new Map<string, Promise<string>>();
  /** One question per tool call, one Allow per target branch. Both belong to this store. */
  readonly #shown = new Map<string, Asked>();
  readonly #allowed = new Map<string, Asked>();
  readonly #publishing = new Map<string, Promise<void>>();

  constructor(options: Options) {
    this.#data = options.data;
    this.#remote = options.remote ?? (github => `https://github.com/${github}.git`);
    this.#gh = options.gh ?? 'gh';
  }

  /** This server's own copy of what it was asked to publish. Sessions cannot write it. */
  #store(name: string) {
    const existing = this.#stores.get(name);
    if (existing) return existing;
    const ready = this.#init(name).catch(error => {
      this.#stores.delete(name);
      throw error;
    });
    this.#stores.set(name, ready);
    return ready;
  }

  async #init(name: string) {
    const folder = join(this.#data, 'publish', `${name}.git`);
    if (!existsSync(join(folder, 'HEAD'))) {
      mkdirSync(join(this.#data, 'publish'), { recursive: true });
      await run('/usr/bin/git', ['init', '-q', '--bare', '--template=', folder], { timeout: 30_000 });
    }
    mkdirSync(join(folder, 'objects', 'info'), { recursive: true });
    // The mirror lends the project's history, so only new commits are copied.
    writeFileSync(join(folder, 'objects', 'info', 'alternates'), `${join(this.#data, 'mirrors', `${name}.git`, 'objects')}\n`);
    return folder;
  }

  /** Git in the store, with no settings of the owner or the system, no hooks and no prompts. */
  async #git(name: string, args: string[], extra: { env?: Record<string, string>; input?: Buffer | string; home?: boolean } = {}) {
    const store = await this.#store(name);
    const child = run(
      '/usr/bin/git',
      ['--git-dir', store, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', '-c', 'protocol.ext.allow=never', ...args],
      {
        env: {
          PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
          HOME: extra.home ? userInfo().homedir : join(this.#data, 'publish'),
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          GIT_ATTR_NOSYSTEM: '1',
          GH_PROMPT_DISABLED: '1',
          ...extra.env,
        },
        encoding: 'buffer',
        maxBuffer: LARGEST,
        timeout: 120_000,
      },
    );
    const stdin = child.child.stdin!;
    const written = finished(stdin);
    stdin.end(extra.input);
    const [{ stdout }] = await Promise.all([child, written]);
    return stdout;
  }

  /** Recheck the outbox on Allow and publish. Only the first request imports its objects. */
  async #outbox(sessionId: string, name: string, branch: string) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId) || !/^[A-Za-z0-9._-]{1,100}$/.test(name)) throw new Error('Unexpected session or project.');
    const outbox = outboxOf(this.#data, sessionId, name);
    await noLinks(outbox);
    const commit = pushed(outbox, branch);
    if (!commit) throw new Error(`The branch ${branch} has not been pushed. Push it with source_control_push_branch first.`);
    const mirror = join(this.#data, 'mirrors', `${name}.git`);
    // An outbox may borrow history from the mirror only. Any other place could leak another repository.
    const borrowed = join(outbox, 'objects', 'info', 'alternates');
    if (plainEntry(borrowed, 'file') && readFileSync(borrowed, 'utf8').trim() !== join(mirror, 'objects')) {
      throw new Error('The outbox borrows history from an unexpected place. Nothing was read from it.');
    }
    return { outbox, mirror, commit };
  }

  /** The outbox lends objects only. Never run Git in it or read its settings or hooks. */
  async take(sessionId: string, name: string, branch: string) {
    const { outbox, mirror, commit } = await this.#outbox(sessionId, name, branch);
    const from = { env: { GIT_ALTERNATE_OBJECT_DIRECTORIES: join(outbox, 'objects') } };
    const [type, known] = await Promise.all([
      this.#git(name, ['cat-file', '-t', commit], from),
      run('/usr/bin/git', ['--git-dir', mirror, 'for-each-ref', '--format=^%(objectname)', 'refs/heads'], { timeout: 30_000 }),
    ]);
    if (type.toString().trim() !== 'commit') throw new Error('The branch does not point at a commit.');
    const objects = await this.#git(name, ['rev-list', '--objects', '--stdin'], { ...from, input: `${commit}\n${known.stdout}` });
    const pack = await this.#git(name, ['pack-objects', '--stdout', '-q'], { ...from, input: objects });
    // Only a fully validated import can lead to a question. Later steps use this copy by exact id.
    await this.#git(name, ['index-pack', '--stdin', '--strict'], { input: pack });
    return commit;
  }

  /** What the owner is shown: read from the store only. */
  async facts(project: Project, branch: string, commit: string, title: string, body = '') {
    const { name, github } = project;
    const base = project.base ?? 'main';
    if (!github || !REPOSITORY.test(github)) throw new Error('This project has no GitHub repository.');
    if (branch === base) throw new Error('This server does not publish to the base branch.');
    const mirror = join(this.#data, 'mirrors', `${name}.git`);
    const start = (await run('/usr/bin/git', ['--git-dir', mirror, 'rev-parse', '--verify', '-q', `refs/heads/${base}^{commit}`], { timeout: 30_000 })).stdout.trim();
    const text = async (args: string[]) => (await this.#git(name, args)).toString();
    let fork: string;
    try {
      fork = (await text(['merge-base', start, commit])).trim();
    } catch {
      throw new Error(`The commit does not build on ${base}.`);
    }
    const range = `${fork}..${commit}`;
    const log = (...more: string[]) => text(['log', '-z', '--remerge-diff', '--format=', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', ...more, range]);
    const [count, stats, notes, paths, people] = await Promise.all([
      text(['rev-list', '--count', range]),
      text(['diff', '--numstat', '--no-renames', '--no-ext-diff', '--no-textconv', '-z', fork, commit]),
      text(['log', '-z', '--format=%B', range]),
      log('--name-only'),
      text(['log', '-z', '--format=%ae%x00%ce', range]),
    ]);
    // Commits from before the sessions got their own author can carry the owner's private address.
    const emails = [...new Set(people.split('\0'))].filter(email => email && email !== AUTHOR['user.email']);
    const commits = Number(count);
    const rows = stats.split('\0').filter(Boolean);
    const files = rows.map(row => row.split('\t')).map(([added, removed, file]) => ({ added: Number(added) || 0, removed: Number(removed) || 0, file: file ?? '' }));
    // Each message and intermediate commit becomes public, including changes removed later.
    const messages = notes.split('\0').map(message => message.trim()).filter(Boolean);
    const added = (await log('-p', '--text')).split(/[\0\n]/).filter(line => line.startsWith('+')).join('\n');
    const secret = paths.split('\0').find(file => secretFile(file)) ?? ([added, messages.join('\n'), title, body].some(part => KEYS.test(part)) ? 'text' : undefined);
    return { github, branch, base, commit, title, body, commits, files, messages, secret, emails };
  }

  /** `gh` as the owner. It keeps its login to itself. */
  async #github(args: string[]) {
    const { stdout } = await run(this.#gh, args, {
      env: { HOME: userInfo().homedir, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}`, GH_PROMPT_DISABLED: '1' },
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  }

  /** The question for the owner. Names and the title come from an agent, so tricks in them are made visible. */
  async question(facts: Awaited<ReturnType<Publisher['facts']>>) {
    const { visibility, defaultBranchRef } = await this.#github(['repo', 'view', facts.github, '--json', 'visibility,defaultBranchRef']);
    if (defaultBranchRef?.name === facts.branch) throw new Error('This server does not publish to the default branch.');
    const open = String(visibility).toUpperCase() === 'PUBLIC';
    const added = facts.files.reduce((sum, { added }) => sum + added, 0);
    const removed = facts.files.reduce((sum, { removed }) => sum + removed, 0);
    const names = facts.files.slice(0, 30).map(({ file, added, removed }) => `“${visible(file).replace(/\n/g, ' ⏎ ').slice(0, 160)}” (+${added} −${removed})`);
    if (facts.files.length > 30) names.push(`and ${facts.files.length - 30} more files`);
    const emails = facts.emails.slice(0, 3).map(email => `“${visible(email).replace(/\n/g, ' ⏎ ').replace(/[➜“”]/g, "'").slice(0, 100)}”`);
    if (facts.emails.length > 3) emails.push(`and ${facts.emails.length - 3} more`);
    // The page drops line breaks, so each fact is a sentence, and the agent's own words come last.
    return [
      `Publish to GitHub and open a draft pull request?`,
      `Repository: ${facts.github}, ${open ? 'PUBLIC: anyone on the internet can read it' : String(visibility).toLowerCase()}.`,
      `Branch: ${facts.branch}, into ${facts.base}.`,
      facts.secret === 'text' ? 'LOOK FIRST: something in it looks like a KEY or PASSWORD.' : facts.secret ? `LOOK FIRST: “${visible(facts.secret).replace(/\n/g, ' ⏎ ').replace(/[➜“”]/g, "'").slice(0, 160)}” is a kind of file that can hold keys.` : '',
      emails.length ? `LOOK FIRST: the commits show an email address that is not Mastra Code's, to everyone who can read the repository: ${emails.join(', ')}.` : '',
      `Commit: ${facts.commit.slice(0, 12)} (${facts.commits} ${facts.commits === 1 ? 'commit' : 'commits'}).`,
      `Changes: ${facts.files.length} ${facts.files.length === 1 ? 'file' : 'files'}, +${added} −${removed} lines.`,
      `If this branch already has an open pull request, that one gets the commit, the title${facts.body ? ' and the description' : ''} instead.`,
      `Allow covers this commit only. No answer publishes nothing.`,
      `Files: ${names.join(', ')}.`,
      `The agent wrote the rest. Title ➜ ${plain(facts.title, 300)}`,
      `Commit messages ➜ ${plain(facts.messages.join('\n'), 1200)}`,
      facts.body ? `Description ➜ ${plain(facts.body, 3000)}` : `No description.`,
    ].filter(Boolean).join(' ');
  }

  /**
   * The tool an agent calls after pushing. It stops and waits for the owner in the chat.
   * `resume` is the owner's answer, which only the signed-in owner's page can give.
   */
  async ask(input: { key: string; sessionId: string; project: Project; branch: string; title: string; body?: string; resume?: unknown; suspend?: (payload: unknown) => Promise<unknown> }) {
    const { key, project, branch, title } = input;
    const body = input.body?.trim() ?? '';
    if (body.length > 3000) throw new Error('The description is longer than 3000 characters, so the owner could not see all of it. Make it shorter.');
    if (input.resume === undefined) {
      if (!input.suspend) throw new Error('The owner cannot be asked from here, so nothing is published.');
      const commit = await this.take(input.sessionId, project.name, branch);
      const facts = await this.facts(project, branch, commit, title, body);
      const question = await this.question(facts);
      this.#shown.set(key, { sessionId: input.sessionId, name: project.name, github: facts.github, branch, base: facts.base, commit, title, body });
      await input.suspend({ question, options: CHOICES });
      return undefined;
    }
    const asked = this.#shown.get(key);
    this.#shown.delete(key);
    if (input.resume !== ALLOW) return { allowed: false, message: 'The owner did not allow it. Nothing was published. Do not ask again unless the owner tells you to.' };
    if (!asked) return { allowed: false, message: 'The server restarted since the question, so the answer is not used. Nothing was published. Ask again.' };
    if (asked.sessionId !== input.sessionId || asked.name !== project.name || asked.github !== project.github || asked.base !== (project.base ?? 'main')) {
      return { allowed: false, message: 'The session or project changed after the question. Nothing was published. Ask again.' };
    }
    const { commit } = await this.#outbox(input.sessionId, project.name, branch);
    if (asked.commit !== commit || asked.title !== title || asked.body !== body || asked.branch !== branch) {
      return { allowed: false, message: `The branch moved after the question (${asked.commit} was shown, ${commit} is pushed now). Nothing was published. Ask again.` };
    }
    this.#allowed.set(`${asked.github}\n${branch}`, { ...asked, until: Date.now() + LASTS });
    return {
      allowed: true,
      commit,
      message: `The owner allowed publishing ${commit}. Use source_control_hand_off_change_request to hand off the work, or source_control_create_change_request to open or edit the draft. Pass exactly this title, ${body ? 'exactly this body' : 'no body'} and headSha ${commit}.`,
    };
  }

  /** Pushes the allowed commit and opens the draft pull request. Called by Mastra's own pull request tool. */
  async publish(input: Publication) {
    const key = `${input.github}\n${input.branch}`;
    const answer = this.#allowed.get(key);
    if (!answer) throw refused('The owner has not allowed this pull request.');
    const target = input.target;
    if (target && target.sessionId !== answer.sessionId) throw refused('The owner allowed another session.');
    if (target?.headSha && target.headSha.toLowerCase() !== answer.commit) throw refused('The owner allowed a different commit.');
    // Used once, whatever happens next.
    this.#allowed.delete(key);
    // Serialize one branch through the draft lookup/create. Never wait here for a human.
    const previous = this.#publishing.get(key) ?? Promise.resolve();
    const result = previous.then(() => this.#publish(input, answer));
    const done = result.then(() => {}, () => {});
    this.#publishing.set(key, done);
    try {
      return await result;
    } finally {
      if (this.#publishing.get(key) === done) this.#publishing.delete(key);
    }
  }

  async #publish(input: Publication, answer: Asked) {
    if (!(answer.until! > Date.now())) throw refused("The owner's answer is older than ten minutes.");
    if (answer.title !== input.title || answer.base !== input.base) throw refused('The title or base branch is not the one the owner saw.');
    if (answer.body !== (input.body?.trim() ?? '')) throw refused('The description is not the one the owner saw.');
    branchName(input.branch);
    if (!REPOSITORY.test(input.github)) throw new Error('This project has no GitHub repository.');
    const { outbox, commit } = await this.#outbox(answer.sessionId, answer.name, input.branch);
    if (commit !== answer.commit) throw refused(`The branch moved after the owner's answer (${answer.commit} was allowed, ${commit} is pushed now).`);
    // A missing validated object is an error. Never rebuild it from a changed outbox on an Allow.
    await this.#git(answer.name, ['cat-file', '-e', `${commit}^{commit}`]);
    const remote = this.#remote(input.github);
    const login = { home: true, env: { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '', GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: `!${this.#gh} auth git-credential` } };
    const there = (await this.#git(answer.name, ['ls-remote', remote, `refs/heads/${input.branch}`], login)).toString().split('\t')[0]?.trim();
    if (there && there !== commit) {
      let behind = false;
      try {
        await this.#git(answer.name, ['merge-base', '--is-ancestor', there, commit]);
        behind = true;
      } catch {}
      if (!behind) throw new Error(`GitHub already has a branch ${input.branch} with other commits. Nothing was published.`);
    }
    // A handoff to an existing PR must never create a replacement or edit a different PR.
    const expected = input.target?.pullRequestId;
    if (expected && !(await this.#open(input))) throw refused('The open pull request changed before handoff.');
    // A plain push of one commit to one branch: never forced, and Git refuses it if the branch moved meanwhile.
    if (!(answer.until! > Date.now())) throw refused("The owner's answer is older than ten minutes.");
    if (pushed(outbox, input.branch) !== commit) throw refused("The branch moved after the owner's answer.");
    if (there !== commit) await this.#git(answer.name, ['push', '--no-verify', '--porcelain', remote, `${commit}:refs/heads/${input.branch}`], login);
    // GitHub takes one open pull request for a branch and base. The push has already brought that one up to date.
    const existing = await this.#open(input);
    if (expected && !existing) throw new Error('The branch was published, but the pull request changed during handoff.');
    if (existing) {
      // For some seconds after a push, GitHub can still show the old commit on the pull request. Mastra would take that
      // for a wrong commit and try to close it. The branch itself is right at once, so that is what counts.
      const now = (await this.#git(answer.name, ['ls-remote', remote, `refs/heads/${input.branch}`], login)).toString().split('\t')[0]?.trim();
      if (now !== commit) throw new Error('The published branch moved before the pull request could be confirmed.');
      const shown = await this.#describe(input.github, existing, answer);
      return { ...shown, head: { ...shown.head, sha: commit } };
    }
    return this.#github([
      'api', '--method', 'POST', `repos/${input.github}/pulls`,
      '-f', `title=${input.title}`, '-f', `head=${input.branch}`, '-f', `base=${input.base}`, '-f', `body=${answer.body}`, '-F', 'draft=true',
    ]);
  }

  async #open(input: Publication) {
    const open: any[] = await this.#github([
      'api', '--method', 'GET', `repos/${input.github}/pulls`,
      '-f', 'state=open', '-f', `head=${input.github.split('/')[0]}:${input.branch}`, '-f', `base=${input.base}`,
    ]);
    const expected = input.target?.pullRequestId;
    return open.find(({ number, head, base }) => head.ref === input.branch && base.ref === input.base &&
      (!expected || String(number) === expected));
  }

  /** Gives an open pull request the title and description the owner allowed. Without a description, the old one stays. */
  async #describe(github: string, existing: any, { title, body }: Asked) {
    if (existing.title === title && (!body || existing.body === body)) return existing;
    try {
      return await this.#github([
        'api', '--method', 'PATCH', `repos/${github}/pulls/${Number(existing.number)}`,
        '-f', `title=${title}`, ...(body ? ['-f', `body=${body}`] : []),
      ]);
    } catch (error) {
      // The commit is on GitHub already, and an error here would keep Mastra from noting the pull request on the card.
      // The answer still has the old text, so the agent can see that it did not change.
      console.warn(`[publish] The title and description of pull request ${existing.number} could not be updated. ${error instanceof Error ? error.message.split('\n')[0] : error}`);
      return existing;
    }
  }
}
