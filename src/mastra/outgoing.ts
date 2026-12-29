/**
 * What a `git push` or a `gh` command in a real project folder would send out, for the owner's question.
 * Everything here only reads. What GitHub already has is asked from GitHub, not from the local records
 * of it, because an agent could change those.
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { fillIn, parse, risk, secretFile, visible, type Where } from './risk.js';

const run = promisify(execFile);
const GITHUB = /^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/;
/** Commands that may stand beside a push, because they do not change what it sends. */
const BESIDE = /^(cd|:|echo|printf|true|tail|head|cat|grep|wc|sed|sleep)$/;
const GIT_BESIDE = /^(status|log|show|diff|rev-parse|rev-list|ls-remote|ls-files|describe)$/;
const PUSH_QUIET = /^(-u|--set-upstream|-v|--verbose|-q|--quiet|--progress|--no-progress|--porcelain|--no-verify|--verify)$/;
const PUSH_FORCE = /^(-f|--force|--force-with-lease(=.*)?|--force-if-includes)$/;
/** The branches that cards work on. */
const CARD_BRANCH = /^factory\/(issue|pr|linear|jira|incidentio|gitlab|item)-[A-Za-z0-9][\w.-]*$/;
/** Text that looks like a key or password. A wrong hit only means that the owner is asked. */
export const KEYS =
  /-----BEGIN [A-Z ]*PRIVATE KEY|\b(AKIA|ASIA)[0-9A-Z]{16}\b|\bgh[pousr]_\w{30,}|\bgithub_pat_\w{30,}|\bglpat-[\w-]{20,}|\bsk-[\w-]{20,}|\b[rs]k_live_\w{16,}|\bxox[abeoprs]-[\w-]{10,}|\bAIza[\w-]{30,}|\bdop_v1_\w{30,}|\blin_(api|oauth)_\w{20,}|\bnpm_\w{30,}|\bhf_\w{30,}|\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.|:\/\/[^\s:/@'"]+:[^\s:/@'"]{6,}@(?!(?:localhost|127\.0\.0\.1|\[::1\]|db|postgres|redis)(?=[:/\s'"]|$))|(passw(or)?d|passwd|secret|token|api_?key|access_?key|credentials?)["']?\s*[:=]\s*["'][^\s"']{12,}["']/i;
const UNKNOWN = 'The factory could not work out what this sends, so only allow it if the command itself makes that clear.';

export type Outgoing = {
  /** Sentences for the question. */
  facts: string;
  /** The commit that was shown. It is compared again after the answer. */
  commit?: string;
  /** Finds the commit that the push would send now. */
  now?: () => Promise<string>;
  /** Set when "Always allow" may cover this: a card's own branch, or a draft pull request from one. */
  routine?: { kind: 'push' | 'draft'; repository: string };
};
export type Options = {
  gh?: string;
  /** The `owner/name` on GitHub that an address stands for. Tests use a local folder. */
  github?: (url: string) => string | undefined;
};

const quoted = (text: string, most: number) => {
  const whole = visible(text).replace(/\s*\n\s*/g, ' ⏎ ').replace(/[➜“”]/g, "'").trim();
  return `“${whole.length > most ? `${whole.slice(0, most)} [… shortened from ${whole.length} characters]` : whole}”`;
};
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Git as the owner, without prompts. */
async function git(folder: string, args: string[], input?: string) {
  const env = { HOME: userInfo().homedir, PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_SSH_COMMAND: 'ssh -oBatchMode=yes', LANG: 'en_US.UTF-8' };
  const asked = run('/usr/bin/git', ['-C', folder, ...args], { env, timeout: 20_000, maxBuffer: 64 * 1024 * 1024 });
  if (input !== undefined) asked.child.stdin?.end(input);
  return (await asked).stdout;
}
const setting = (folder: string, name: string) => git(folder, ['config', '--get', name]).then(value => value.trim(), () => '');

async function aboutRepository(github: string, { gh = 'gh' }: Options) {
  try {
    const env = { HOME: userInfo().homedir, PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', GH_PROMPT_DISABLED: '1' };
    const { stdout } = await run(gh, ['repo', 'view', github, '--json', 'visibility,defaultBranchRef'], { env, timeout: 20_000 });
    const { visibility, defaultBranchRef } = JSON.parse(stdout);
    const open = String(visibility).toUpperCase() === 'PUBLIC';
    return { words: `Repository: ${github}, ${open ? 'PUBLIC: anyone on the internet can read it' : visible(String(visibility)).toLowerCase()}.`, main: String(defaultBranchRef?.name ?? '') };
  } catch {
    return { words: `Repository: ${github}. GitHub did not say whether it is public, so treat it as public.`, main: '' };
  }
}

/**
 * The one push or `gh` command in this text, and the folder it runs in. `mixed` when other commands
 * beside it could change what goes out.
 */
function find(text: string, where: Where): { kind: 'push' | 'gh'; args: string[]; folder: string; plain: boolean } | 'mixed' | undefined {
  const commands = parse(fillIn(text));
  if (!commands) return undefined;
  const publishes = (words: string[]) => {
    const name = words[0]?.split('/').pop();
    return name === 'gh' ? !!risk('Bash', { command: words.map(word => `'${word.replaceAll("'", '')}'`).join(' ') }, where) : name === 'git' && words.includes('push') && !words.includes('stash');
  };
  const found = commands.filter(publishes);
  if (!found.length) return undefined;
  if (found.length > 1) return 'mixed';
  let folder = where.cwd;
  for (const words of commands) {
    if (words === found[0]) break;
    const [first, ...rest] = words[0] === '|' ? words.slice(1) : words;
    if (first === 'cd') {
      if (rest.length !== 1 || /[$`*?~-]/.test(rest[0][0] ?? '$') || /[$`]/.test(rest[0])) return undefined;
      folder = resolve(folder, rest[0]);
    }
  }
  for (const words of commands) {
    if (words === found[0]) continue;
    const [first = '', ...rest] = words[0] === '|' ? words.slice(1) : words;
    if (words.includes('>') || words.includes('>>')) return 'mixed';
    if (!(BESIDE.test(first) || /^\w+=/.test(first) || (first === 'git' && GIT_BESIDE.test(rest[0] ?? '')) || (first === 'gh' && !publishes(words)))) return 'mixed';
  }
  const [name, ...args] = found[0];
  // "Always allow" looks at the push alone, so nothing beside it may read or do anything.
  const plain = commands.every(words => {
    if (words === found[0]) return !words.some((word, i) => /^[<>]+$/.test(word) && words[i + 1] !== '/dev/null');
    const [first, ...rest] = words[0] === '|' ? words.slice(1) : words;
    if (words[0] === '|') return /^(tail|head|cat)$/.test(first) && rest.every(word => /^-[\w=]+$|^\d+$/.test(word));
    return first === 'cd' || (/^(echo|true|:)$/.test(first) && !rest.some(word => /[$`<>]/.test(word)));
  });
  return { kind: name.split('/').pop() === 'gh' ? 'gh' : 'push', args, folder, plain };
}

/** Takes redirections such as `2>&1` out of the words of a command. */
function withoutRedirects(args: string[]) {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (/^[<>]+$/.test(args[i])) i++;
    else kept.push(args[i]);
  }
  return kept;
}

async function push(args: string[], folder: string, options: Options): Promise<Outgoing> {
  const rest = withoutRedirects(args);
  while (rest[0] === '-C') (folder = resolve(folder, rest[1] ?? '')), rest.splice(0, 2);
  if (rest.shift() !== 'push') return { facts: UNKNOWN };
  let forced = false, removes = false;
  const names: string[] = [];
  for (const word of rest) {
    if (PUSH_FORCE.test(word)) forced = true;
    else if (word === '-d' || word === '--delete') removes = true;
    else if (word.startsWith('-') ? !PUSH_QUIET.test(word) : /[$`*?]/.test(word)) return { facts: UNKNOWN };
    else if (!word.startsWith('-')) names.push(word);
  }
  const current = (await git(folder, ['symbolic-ref', '-q', '--short', 'HEAD']).catch(() => '')).trim();
  const remote = names.shift() ?? ((await setting(folder, `branch.${current}.pushRemote`)) || (await setting(folder, 'remote.pushDefault')) || (await setting(folder, `branch.${current}.remote`)) || 'origin');
  const known = (await git(folder, ['remote'])).split('\n').includes(remote);
  const urls = (await git(folder, known ? ['remote', 'get-url', '--push', '--all', remote] : ['ls-remote', '--get-url', remote])).trim().split('\n');
  const github = urls.length === 1 ? (options.github ?? (url => GITHUB.exec(url)?.[1]))(urls[0]) : undefined;
  if (!github) return { facts: `It goes to ${quoted(urls.join(', ').replace(/\/\/[^@/\s]+@/g, '//'), 200)}, which is not one GitHub repository. ${UNKNOWN}` };
  const repository = aboutRepository(github, options);
  // Without a branch in the command, git's own settings decide what goes out. Only the usual ones are read here.
  if (!names.length && (removes || !current || !/^(simple|current|)$/.test(await setting(folder, 'push.default')) || (await setting(folder, `remote.${remote}.push`)) || (await setting(folder, `remote.${remote}.mirror`)))) {
    return { facts: `${(await repository).words} ${UNKNOWN}` };
  }
  if (names.length > 1) return { facts: `${(await repository).words} It sends ${names.length} branches. ${UNKNOWN}` };
  let spec = names[0] ?? current;
  if (spec.startsWith('+')) (forced = true), (spec = spec.slice(1));
  const [from, to = from === 'HEAD' ? current : from] = spec.split(':');
  const branch = to.replace(/^refs\/heads\//, '');
  const { words, main } = await repository;
  const onMain = branch === main || /^(main|master)$/.test(branch);
  const target = `Branch: ${quoted(branch, 200)}${onMain ? ', the MAIN branch, so it takes effect at once, without a pull request' : ''}.`;
  if (removes || !from) return { facts: `${words} It DELETES a branch there. ${target}` };
  if (!branch || branch.startsWith('refs/')) return { facts: `${words} ${UNKNOWN}` };
  const now = async () => (await git(folder, ['rev-parse', '--verify', '-q', from === 'HEAD' ? 'HEAD^{commit}' : `refs/heads/${from.replace(/^refs\/heads\//, '')}^{commit}`])).trim();
  const commit = await now().catch(() => '');
  if (!commit) return { facts: `${words} ${target} ${UNKNOWN}` };

  const there = (await git(folder, ['ls-remote', '--heads', urls[0]])).split('\n').map(line => line.split('\t')).filter(([id]) => /^[0-9a-f]{40,64}$/.test(id));
  const ids = [...new Set(there.map(([id]) => id))];
  const have = (await git(folder, ['cat-file', '--batch-check'], `${ids.join('\n')}\n`)).split('\n').filter(line => / commit \d+$/.test(line)).map(line => line.split(' ')[0]);
  const list = `${commit}\n${have.map(id => `^${id}\n`).join('')}`;
  const log = (...more: string[]) => git(folder, ['log', '--stdin', '--no-show-signature', '--no-ext-diff', '--no-textconv', '--no-color', '-z', ...more], list);
  const [messages, numbers, merges] = await Promise.all([
    log('--format=%B').then(text => text.split('\0').map(message => message.trim()).filter(Boolean)),
    log('--format=', '--numstat', '--no-renames'),
    git(folder, ['rev-list', '--count', '--merges', '--stdin'], list),
  ]);
  const files = new Map<string, [number, number]>();
  for (const row of numbers.split('\0')) {
    const [, added, removed, file] = /^\s*(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row) ?? [];
    if (!file) continue;
    const [a, r] = files.get(file) ?? [0, 0];
    files.set(file, [a + (Number(added) || 0), r + (Number(removed) || 0)]);
  }
  // `--remerge-diff` also shows what a merge itself changes.
  const added = (await log('-p', '--remerge-diff', '--format=', '--text')).split(/[\0\n]/).filter(line => line.startsWith('+')).join('\n');
  const secret = [...files.keys()].find(file => secretFile(resolve(folder, file))) ?? (KEYS.test(added) || KEYS.test(messages.join('\n')) ? 'text' : undefined);
  const old = there.find(([, ref]) => ref === `refs/heads/${branch}`)?.[0];
  const shown = [...files].slice(0, 30).map(([file, [a, r]]) => `${quoted(file, 160)} (+${a} −${r})`);
  if (files.size > 30) shown.push(`and ${files.size - 30} more files`);
  const facts = [
    words,
    target,
    old ? '' : 'The branch is new there.',
    forced ? 'It can OVERWRITE what is on that branch now.' : '',
    secret === 'text' ? 'LOOK FIRST: something in it looks like a KEY or PASSWORD.' : secret ? `LOOK FIRST: ${quoted(secret, 160)} is a kind of file that can hold keys.` : '',
    messages.length ? `New there: ${count(messages.length, 'commit')} up to ${commit.slice(0, 9)}, ${count(files.size, 'file')}.` : 'No new commits: GitHub already has them.',
    Number(merges) ? `${count(Number(merges), 'commit')} of them ${Number(merges) === 1 ? 'is a merge' : 'are merges'}, whose own changes are not listed.` : '',
    shown.length ? `Files: ${shown.join(', ')}.` : '',
    messages.length ? `Commit messages, in the agent's own words: ${quoted(messages.join('\n'), 1200)}.` : '',
  ];
  const own = CARD_BRANCH.test(branch) && branch !== main && (from === 'HEAD' ? current : from.replace(/^refs\/heads\//, '')) === branch;
  return { facts: facts.filter(Boolean).join(' '), commit, now, ...(own && !forced && !secret ? { routine: { kind: 'push' as const, repository: github } } : {}) };
}

/**
 * The branch and all text of a plain `gh pr create --draft`. Nothing when it has any other option, or text
 * that cannot be read here.
 */
function draft(rest: string[], file: string | undefined, fileText: string | undefined) {
  const given = new Map<string, string>();
  const long: Record<string, string> = { '-t': '--title', '-b': '--body', '-F': '--body-file', '-B': '--base', '-H': '--head', '-R': '--repo', '-d': '--draft' };
  for (let i = 2; i < rest.length; i++) {
    const [, flag, inline] = /^(-[A-Za-z]|--[a-z-]+)(?:=([\s\S]*))?$/.exec(rest[i]) ?? [];
    const name = long[flag] ?? flag;
    if (name === '--draft' && inline === undefined) given.set(name, '');
    else if (/^--(title|body|body-file|base|head|repo)$/.test(name ?? '') && !given.has(name)) given.set(name, inline ?? rest[++i] ?? '$');
    else return undefined;
  }
  if (!given.has('--draft') || (file && fileText === undefined)) return undefined;
  const values = [...given.values()];
  if (values.some(value => /[$`]/.test(value)) || !given.has('--title')) return undefined;
  return { head: given.get('--head'), text: [...values, fileText ?? ''].join('\n') };
}

async function github(command: string, args: string[], folder: string, where: Where, options: Options): Promise<Outgoing> {
  const rest = withoutRedirects(args);
  const value = (...flags: string[]) => {
    for (let i = 0; i < rest.length; i++) {
      if (flags.includes(rest[i])) return rest[i + 1];
      const flag = flags.find(name => rest[i].startsWith(`${name}=`));
      if (flag) return rest[i].slice(flag.length + 1);
    }
    return undefined;
  };
  let name = /^(?:https:\/\/)?(?:github\.com\/)?([\w-]+\/[\w.-]+)$/.exec(value('-R', '--repo') ?? '')?.[1];
  if (!name && value('-R', '--repo') === undefined && rest[0] !== 'api') name = (options.github ?? (url => GITHUB.exec(url)?.[1]))((await git(folder, ['remote', 'get-url', 'origin']).catch(() => '')).trim());
  const facts = [name ? (await aboutRepository(name, options)).words : ''];
  let inFile: string | undefined, routine: Outgoing['routine'];
  if (rest[0] === 'pr' && rest[1] === 'create') {
    facts.push(rest.includes('--draft') || rest.includes('-d') ? 'It opens a DRAFT pull request.' : 'It opens a pull request that is NOT a draft.');
    // `--body "$(cat file)"` hides the text as well.
    const file = value('--body-file', '-F') ?? /--body[= ]\s*"?\$\(\s*cat\s+(?:"([^"$`]+)"|'([^']+)'|([^\s"'$`<)]+))\s*\)/.exec(command)?.slice(1).find(Boolean);
    if (file && file !== '-') {
      const input = { file_path: resolve(folder, file) };
      let text = 'The factory could not read its text, which is in a file.';
      try {
        if (!/[$`]/.test(file) && !risk('Read', input, where)) {
          inFile = readFileSync(input.file_path, 'utf8');
          text = `Its text, in the agent's own words: ${quoted(inFile, 3000)}.`;
        }
      } catch {}
      facts.push(text);
    }
    const plain = draft(rest, file, inFile);
    if (KEYS.test(`${command}\n${inFile ?? ''}`)) facts.push('LOOK FIRST: something in its text looks like a KEY or PASSWORD.');
    else if (plain && name && CARD_BRANCH.test(plain.head ?? (await git(folder, ['symbolic-ref', '-q', '--short', 'HEAD']).catch(() => '')).trim())) routine = { kind: 'draft', repository: name };
  }
  return { facts: facts.filter(Boolean).join(' '), ...(routine && { routine }) };
}

/** What the owner should know before this command publishes something. `alone`: it must be asked by itself first. */
export async function outgoing(command: unknown, where: Where, options: Options = {}): Promise<Outgoing | 'alone'> {
  try {
    const found = typeof command === 'string' ? find(command, where) : undefined;
    if (found === 'mixed') return 'alone';
    if (!found) return { facts: UNKNOWN };
    const { routine, ...sends } = await (found.kind === 'gh' ? github(command as string, found.args, found.folder, where, options) : push(found.args, found.folder, options));
    return found.plain && routine ? { ...sends, routine } : sends;
  } catch {
    return { facts: UNKNOWN };
  }
}
