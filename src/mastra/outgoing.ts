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
import { apart, fillIn, parse, plainSed, risk, secretFile, unambiguous, visible, type Where, sharing } from './risk.js';

const run = promisify(execFile);
const GITHUB = /^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/;
/** Commands that may stand beside a push, because they do not change what it sends. */
const BESIDE = /^(cd|:|echo|printf|true|tail|head|cat|grep|wc|sleep)$/;
const GIT_BESIDE = /^(status|log|show|diff|rev-parse|rev-list|ls-remote|ls-files|describe)$/;
/** A `cd` that moves the folder for all that follows: the first command, outside of brackets, and with no pipe or `&` behind it. */
const MOVES_ALL = /^\s*cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|()<>"'`$])+\s*(?:&&|;|\n)/;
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
  // Each `gh` command here is judged once more. Together they get half a second, and what is not judged by then counts as one that publishes.
  where = sharing(where, 500);
  // The program comes first, also when a redirect was written before it.
  const filled = fillIn(text), commands = parse(filled)?.map(words => {
    const { own, files } = apart(words);
    return [...own, ...files];
  });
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
      // Any other one may not move the push, which then runs in another folder than the one shown.
      if (words !== commands[0] || !MOVES_ALL.test(text.replace(/^\s*\(([^()]*)\)\s*$/, '$1'))) return 'mixed';
      folder = resolve(folder, rest[0]);
    }
  }
  for (const words of commands) {
    if (words === found[0]) continue;
    const [first = '', ...rest] = words[0] === '|' ? words.slice(1) : words;
    if (words.includes('>') || words.includes('>>')) return 'mixed';
    // `sed` can write files, also the settings of git, so its script has to be one that only shows text.
    if (!(BESIDE.test(first) || (first === 'sed' && plainSed(rest)) || [first, ...rest].every(word => /^\w+=/.test(word)) || (first === 'git' && GIT_BESIDE.test(rest[0] ?? '')) || (first === 'gh' && !publishes(words)))) return 'mixed';
  }
  const [name, ...args] = found[0];
  // "Always allow" looks at the push alone, so nothing beside it may read or do anything.
  const plain = unambiguous(filled) && commands.every(words => {
    if (words === found[0]) return !words.some((word, i) => /^[<>]+$/.test(word) && words[i + 1] !== '/dev/null');
    const [first, ...rest] = words[0] === '|' ? words.slice(1) : words;
    if (words[0] === '|') return /^(tail|head|cat)$/.test(first) && rest.every(word => /^-[\w=]+$|^\d+$/.test(word));
    return first === 'cd' || (/^(echo|true|:)$/.test(first) && !rest.some(word => /[$`<>]/.test(word)));
  });
  return { kind: name.split('/').pop() === 'gh' ? 'gh' : 'push', args, folder, plain };
}

async function push(args: string[], folder: string, options: Options): Promise<Outgoing> {
  const rest = apart(args).own;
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

/** Options of `gh pr`, `gh issue` and `gh repo` that stand alone, and those that take the next word, as the help of `gh` lists them. */
const GH_ALONE =
  /^--(help|admin|auto|disable-auto|delete-branch|delete-branch-on-merge|merge|rebase|squash|approve|request-changes|create-if-none|delete-last|edit-last|editor|web|yes|undo|draft|dry-run|fill|fill-first|fill-verbose|no-maintainer-edit|checkout|list|remove-(milestone|parent|type)|(accept|allow|enable)-[\w-]+|add-readme|clone|disable-issues|disable-wiki|include-all-branches|internal|private|public|push|force|default-branch-only|unset|view)$/;
const GH_VALUE =
  /^--(author-email|body|body-file|match-head-commit|subject|repo|attach|(add|remove)-(assignee|label|project|reviewer|blocked-by|blocking|sub-issue|topic)|base|head|milestone|title|assignee|label|project|recover|reviewer|blocked-by|blocking|parent|type|duplicate-of|reason|branch-repo|name|worktree|default-branch|description|homepage|squash-merge-commit-message|visibility|gitignore|license|source|team|branch|fork-name|org|remote-name)$/;
/** The commands of `gh` that work on the repository of their folder when nothing else is named. */
const FOLDER_KINDS = /^(pr|issue|discussion|repo|release|label|run|workflow|cache|ruleset|secret|variable|browse|agent-task)$/;
/** The letters that stand alone in each command. Every other letter takes a value, which can be tied to it: `-sd`, `-dt x`, `-bx`. */
const GH_LETTERS: Record<string, string> = {
  'pr merge': 'dmrs', 'pr review': 'acr', 'pr close': 'd', 'pr revert': 'd', 'pr create': 'defw', 'pr comment': 'ew', 'issue create': 'ew', 'issue comment': 'ew', 'issue develop': 'cl', 'repo create': 'c', 'repo delete': 'y', 'repo archive': 'y', 'repo unarchive': 'y',
  'pr edit': '', 'pr lock': '', 'pr ready': '', 'pr reopen': '', 'pr unlock': '', 'pr update-branch': '', 'issue close': '', 'issue delete': '', 'issue edit': '', 'issue lock': '', 'issue pin': '', 'issue reopen': '', 'issue transfer': '', 'issue unlock': '', 'issue unpin': '',
  'discussion create': '', 'discussion comment': '', 'discussion edit': '', 'release create': 'dp', 'release edit': '', 'release delete': 'y', 'release delete-asset': 'y', 'release upload': '', 'label create': 'f', 'label edit': '', 'label delete': '', 'label clone': 'f',
  'repo edit': '', 'repo rename': 'y', 'repo sync': '', 'repo fork': '', 'run rerun': 'd', 'run cancel': '', 'run delete': '', 'workflow run': '', 'workflow enable': '', 'workflow disable': '',
  'secret set': 'u', 'secret delete': 'u', 'secret remove': 'u', 'variable set': '', 'variable delete': '', 'variable remove': '',
};
/** More options that take the next word. Two of them stand alone in one command. */
const GH_TEXT = /^--(notes|notes-file|notes-start-tag|discussion-category|target|tag|comment|template|color|category|field|raw-field|ref|job|env|env-file|repos|app)$/;
const GH_STANDS: Record<string, string> = { 'pr review': '--comment', 'repo edit': '--template' };
/** For the preview, read `gh -R a/b pr create` and `gh pr -R a/b create` like `gh pr create -R a/b`. */
function commandFirst(words: string[]) {
  const at = words[0]?.startsWith('-') ? 0 : 1, flag = words[at] ?? '';
  const count = /^(?:-R|--repo)$/.test(flag) ? 2 : /^(?:-R.|--repo=.)/.test(flag) ? 1 : 0;
  if (!count) return words;
  const kind = words[at === 0 ? count : 0], verb = words[count + 1];
  if (!kind || !FOLDER_KINDS.test(kind) || !verb || verb.startsWith('-')) return words;
  return [kind, verb, ...words.slice(at, at + count), ...words.slice(count + 2)];
}
/**
 * Which words of a `gh` command are the value of the option in front of them, and what is tied to a `-R`: `-Ra/b`, `-dRa/b`. The letters of a
 * command that is not in `GH_LETTERS` are not known, so there only a `-R` in front counts, and of one behind other letters it is not clear what it is.
 */
function readOptions(rest: string[]): { isValue: boolean[]; tied?: string; isDraft: boolean } {
  const command = `${rest[0]} ${rest[1]}`, alone = GH_LETTERS[command], isValue: boolean[] = [];
  let next = false, tied: string | undefined, isDraft = false, ended = false;
  for (const word of rest) {
    isValue.push(next || ended);
    if (ended) continue;
    if (!next && word === '--') {
      ended = true;
      continue;
    }
    // A text such as `- Removed a/b` is no option.
    if (next || !/^--?[a-zA-Z]/.test(word)) {
      next = false;
      continue;
    }
    // Only flags set the draft state. As in gh, the last explicit boolean wins.
    if (command === 'pr create' && /^(?:--draft(?:=|$)|-[efw]*d)/.test(word)) isDraft = !/^(?:--draft|-[efw]*d)=(?:false|f|0)$/i.test(word);
    if (word.startsWith('--')) {
      next = (GH_VALUE.test(word) || GH_TEXT.test(word)) && GH_STANDS[command] !== word;
      continue;
    }
    const letters = [...word.slice(1)], at = letters.findIndex(letter => letter === 'R' || (alone !== undefined && !alone.includes(letter)));
    next = at >= 0 && at === letters.length - 1;
    if (letters[at] === 'R' && word !== '-R') tied ??= alone === undefined && at > 0 ? '' : letters.slice(at + 1).join('').replace(/^=/, '');
  }
  return { isValue, tied, isDraft };
}
/**
 * The repository that a `gh` command names as the thing it works on: `gh repo delete a/b`, `gh pr merge https://github.com/a/b/pull/5`. It is
 * empty when that is another one and not clear, and there is none when the command works on the repository of its folder.
 */
function worksOn([kind = '', verb = '', ...words]: string[]): string | undefined {
  const repo = kind === 'repo', remote = (word: string) => /^(https?:\/\/|github\.com\/)/.test(word);
  if (!FOLDER_KINDS.test(kind)) return '';
  if (/^(secret|variable)$/.test(kind) && words.some(word => /^(-[ou]|--(org|user)(=|$))/.test(word))) return '';
  // An option in front of the verb, as in `gh pr -R a/b merge 5`.
  if (verb.startsWith('-')) return words.some(remote) ? '' : undefined;
  if (verb === 'artifact') words = words.slice(1);
  if (repo ? !/^(delete|archive|unarchive|edit|sync|fork|create|clone|view|set-default)$/.test(verb) : !/^(pr|issue|discussion)$/.test(kind)) return undefined;
  const address = (word: string) => GITHUB.exec(word)?.[1] ?? /^(?:https?:\/\/)?github\.com\/([\w-]+\/[\w.-]+?)(?:\.git)?(?:[/?#]|$)/.exec(word)?.[1];
  const letters = GH_LETTERS[`${kind} ${verb}`] ?? '';
  let at = 0;
  for (; words[at]?.startsWith('-'); at++) {
    const option = words[at]!;
    if (option === '--') {
      at++;
      break;
    }
    if (!option.startsWith('--')) {
      const takes = [...option.slice(1)].findIndex(letter => !letters.includes(letter));
      if (takes >= 0 && takes === option.length - 2) at++;
    } else if (GH_VALUE.test(option)) at++;
    else if (!option.includes('=') && !GH_ALONE.test(option)) {
      // It is not known whether the next word is its value.
      return repo || words.slice(at + 1).some(remote) ? '' : undefined;
    }
  }
  const word = words[at];
  if (word === undefined) return repo && verb === 'create' ? '' : undefined;
  // A word that is only known when it runs can be an address.
  if (/[$`]/.test(word)) return '';
  return address(word) ?? (repo ? (/^[\w-]+\/[\w.-]+$/.test(word) ? word : '') : /^https?:\/\//.test(word) ? '' : undefined);
}
/**
 * The repository on GitHub that `gh` takes for a folder. With several remotes that is the one set as the default, or else upstream, github and
 * origin in this order. For secrets it takes neither. There is none when the first of them has an address that is not read, or when it is not clear which one is first.
 */
async function folderRepository(folder: string, github: (url: string) => string | undefined, secrets: boolean): Promise<string | undefined> {
  const lines = async (...args: string[]) => (await git(folder, args).catch(() => '')).split('\n').filter(Boolean);
  const first = ['origin', 'github', 'upstream'], rank = (name: string) => -first.indexOf(name.toLowerCase());
  const remotes = (await lines('remote')).sort((a, b) => rank(a) - rank(b));
  if (secrets && remotes.length > 1) return undefined;
  const address = async (name: string) => github((await lines('remote', 'get-url', name))[0]?.trim() ?? '');
  const settings = new Map((await lines('config', '--get-regexp', String.raw`^remote\..*\.gh-resolved$`)).map(line => [line.slice(7, line.lastIndexOf('.gh-resolved')), line.slice(line.lastIndexOf('.gh-resolved') + 13).trim()]));
  const set = remotes.find(name => settings.get(name));
  if (set !== undefined) {
    const value = settings.get(set)!;
    return value === 'base' ? address(set) : /^[\w-]+\/[\w.-]+$/.test(value) ? value : undefined;
  }
  return remotes.length > 1 && rank(remotes[0]!) === rank(remotes[1]!) ? undefined : remotes.length ? address(remotes[0]!) : undefined;
}
async function github(command: string, args: string[], folder: string, where: Where, options: Options): Promise<Outgoing> {
  const original = apart(args).own, rest = commandFirst(original);
  // `gh pr new` is `gh pr create`.
  if (rest[1] === 'new') rest[1] = 'create';
  const { isValue, tied, isDraft } = readOptions(rest);
  const value = (...flags: string[]) => {
    for (let i = 0; i < rest.length; i++) {
      if (isValue[i]) continue;
      if (flags.includes(rest[i])) return rest[i + 1];
      const flag = flags.find(name => rest[i].startsWith(`${name}=`));
      if (flag) return rest[i].slice(flag.length + 1);
    }
    return undefined;
  };
  // Behind other letters, as in `-dR a/b`, it is empty, and then no repository is shown.
  const asked = value('-R', '--repo') ?? tied;
  const target = worksOn(rest);
  let name = /^(?:https:\/\/)?(?:github\.com\/)?([\w-]+\/[\w.-]+)$/.exec(asked ?? '')?.[1];
  if (target !== undefined) name = asked === undefined || name === target ? target || undefined : undefined;
  else if (!name && asked === undefined && rest[0] !== 'api') name = await folderRepository(folder, options.github ?? (url => GITHUB.exec(url)?.[1]), /^(secret|variable)$/.test(rest[0] ?? ''));
  const facts = [name ? (await aboutRepository(name, options)).words : ''];
  let inFile: string | undefined, routine: Outgoing['routine'];
  if (rest[0] === 'pr' && rest[1] === 'create') {
    facts.push(isDraft ? 'It opens a DRAFT pull request.' : 'It opens a pull request that is NOT a draft.');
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
    // Only the original, plain form of the command can use a standing answer.
    const plain = original === rest ? draft(rest, file, inFile) : undefined;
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
