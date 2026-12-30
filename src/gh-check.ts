/**
 * Checks what this server asks `gh` for: that reading only reads, and that the two things it changes by itself, marking
 * a pull request ready and merging it, are exactly those. This file answers in place of `gh`, so no program is started.
 */
import { userInfo } from 'node:os';

import { changeOf, markReady, squashMerge } from './mastra/github-merge.js';
import { closedForReplacement, openPullRequest, ownerLogin, programs, pullRequestReads } from './mastra/github.js';
import { NotNow } from './mastra/second.js';

let bad = 0;
const ok = (name: string, good: unknown, detail: unknown = '') => {
  if (!good) bad++;
  console.log(good ? 'PASS' : 'FAIL', name, good ? '' : JSON.stringify(detail)?.slice(0, 1200));
};

type Call = { command: string; args: string[]; env: Record<string, string> };
let calls: Call[] = [], answers: Record<string, unknown> = {};
process.env.MADE_UP_KEY = 'must not come along';
// A text is an error that `gh` prints. A path without an answer does not exist, as at GitHub.
programs.run = (async (command: string, args: string[], { env }: { env: Record<string, string> }) => {
  calls.push({ command, args, env });
  const answer = answers[args[0] === 'api' ? args.at(-1)! : args.join(' ')];
  if (answer === undefined && args[0] === 'api') throw Object.assign(new Error(), { stderr: 'gh: Not Found (HTTP 404)\n' });
  if (typeof answer === 'string') throw Object.assign(new Error(), { stderr: answer });
  return { stdout: JSON.stringify(answer ?? {}), stderr: '' };
}) as unknown as typeof programs.run;

/** Does something with these answers from GitHub, and says what came of it and what was asked. */
async function when<T>(replies: Record<string, unknown>, act: () => Promise<T>) {
  answers = replies;
  calls = [];
  const result = await act().then(value => ({ value, error: undefined }), (error: Error) => ({ value: undefined, error }));
  return { ...result, calls, asked: calls.map(({ command, args }) => [command, ...args].join(' ')) };
}

const repo = 'made-up/sample', sha = 'a'.repeat(40), base = 'b'.repeat(40);
const raw = {
  number: 7, title: 'A change', body: 'What it does.', state: 'open', draft: true, html_url: 'https://example.invalid/7', user: { login: 'owner' },
  assignees: [], requested_reviewers: [{ login: 'reader' }], labels: [{ name: 'small' }], merged_at: null, mergeable: null, created_at: 'then', updated_at: 'now',
  head: { sha, ref: 'factory/item-7', repo: { id: 11 } }, base: { ref: 'main', repo: { id: 11, default_branch: 'main' } },
};
const at = (path: string) => `repos/${repo}/${path}`, page = 'per_page=100&page=1';

// The two changes.
const merge = `pr merge 7 --repo ${repo} --squash --match-head-commit ${sha}`;
const merged = await when({}, () => squashMerge(repo, '7', sha));
ok('a merge squashes exactly the reviewed commit, and asks nothing else', !merged.error && merged.asked.join('|') === `gh ${merge}`, merged);
const ready = await when({}, () => markReady(repo, '7'));
ok('marking it ready does only that', !ready.error && ready.asked.join('|') === `gh pr ready 7 --repo ${repo}`, ready);
ok('`gh` gets the home folder of the owner and nothing of this server', [merged, ready].every(({ calls: [call] }) => call?.env.HOME === userInfo().homedir && Object.keys(call.env).sort().join() === 'GH_PROMPT_DISABLED,HOME,PATH'), merged.calls.map(({ env }) => Object.keys(env)));
const refused = await when({ [merge]: 'GraphQL: Head branch was modified.\nmore' }, () => squashMerge(repo, '7', sha));
ok('when GitHub refuses, the first line says why', refused.error?.message === 'GitHub refused or did not answer. GraphQL: Head branch was modified.', refused.error?.message);
for (const [name, act] of [
  ['a branch in place of a commit', () => squashMerge(repo, '7', 'main')], ['a short commit', () => squashMerge(repo, '7', sha.slice(1))], ['an option in place of a commit', () => squashMerge(repo, '7', '--admin')],
  ['an option in place of a number', () => squashMerge(repo, '--admin', sha)], ['two numbers', () => markReady(repo, '7 8')], ['no number', () => markReady(repo, '')],
  ['another place', () => squashMerge('../sample', '7', sha)], ['an option in place of a repository', () => markReady('--repo/x', '7')], ['a whole address', () => markReady('https://example.invalid/a/b', '7')],
] as [string, () => Promise<void>][]) {
  // Some of these are refused at once, before there is a promise.
  const { error, asked } = await when({}, async () => act());
  ok(`nothing is asked with ${name}`, error && !asked.length, { error: error?.message, asked });
}

// What the second reviewer is told about a change.
const compare = { [at(`compare/main...${sha}`)]: { merge_base_commit: { sha: base } } };
const change = await when({ [at('pulls/7')]: raw, ...compare }, () => changeOf(repo, '7', sha));
ok('a review learns where the change starts', JSON.stringify(change.value) === JSON.stringify({ baseId: base, title: 'A change', body: 'What it does.' }), change);
for (const [name, more] of [
  ['is closed', { state: 'closed' }], ['has newer commits', { head: { ...raw.head, sha: base } }], ['goes into another branch', { base: { ...raw.base, ref: 'develop' } }],
] as const) {
  const { error } = await when({ [at('pulls/7')]: { ...raw, ...more }, ...compare }, () => changeOf(repo, '7', sha));
  ok(`it waits when the pull request ${name}`, error instanceof NotNow, error?.message);
}
ok('and fails when GitHub does not say where it starts', (await when({ [at('pulls/7')]: raw }, () => changeOf(repo, '7', sha))).error?.message === 'GitHub did not say where the change starts.');

// Reading.
const ref = { sourceId: repo, pullRequestId: '7' } as never;
const one = await when({ [at('pulls/7')]: raw }, async () => pullRequestReads.getPullRequest(ref));
ok('a pull request is read', one.value?.id === '7' && one.value.headBranch === 'factory/item-7' && one.value.draft === true && one.value.requestedReviewers?.join() === 'reader', one);
ok('one that is not there is no error', (await when({}, async () => pullRequestReads.getPullRequest(ref))).value === null);
const failed = await when({ [at('pulls/7')]: 'gh: API rate limit exceeded (HTTP 403)\nmore' }, async () => pullRequestReads.getPullRequest(ref));
ok('any other answer is one, with its first line', failed.error?.message === 'GitHub did not answer. gh: API rate limit exceeded (HTTP 403)', failed.error?.message);
const full = Array.from({ length: 100 }, (_, n) => ({ ...raw, number: n + 1, draft: n > 0 }));
const list = await when({ [at(`pulls?state=open&${page}`)]: full }, async () => pullRequestReads.listPullRequests({ sourceId: repo, includeDrafts: false } as never));
ok('a full page says that there is more, and drafts can be left out', list.value?.nextCursor === '2' && list.value.pullRequests.length === 1, list.value?.nextCursor);
const said = { id: 1, html_url: 'u', user: null, body: null, created_at: 'then', updated_at: 'now' };
const talk = await when({
  [at(`issues/7/comments?${page}`)]: [said], [at('pulls/7/requested_reviewers')]: { users: [{ login: 'reader' }], teams: [{ slug: 'team' }] },
  [at(`pulls/7/reviews?${page}`)]: [{ ...said, state: 'CHANGES_REQUESTED', commit_id: sha, submitted_at: 'then' }],
  [at(`pulls/7/comments?${page}`)]: [{ ...said, path: 'a.ts', line: 3, side: 'RIGHT', commit_id: sha, in_reply_to_id: 5 }],
}, async () => Promise.all([pullRequestReads.listComments(ref), pullRequestReads.listReviews(ref), pullRequestReads.listReviewComments(ref), pullRequestReads.listRequestedReviewers(ref)]));
const [comments, reviews, lines, reviewers] = talk.value ?? [];
ok('comments, reviews and reviewers are read', comments?.comments[0]?.body === '' && reviews?.reviews[0]?.state === 'changes-requested' && lines?.comments[0]?.replyToId === '5' && lines.comments[0].side === 'right' && reviewers?.teams.join() === 'team', talk);
const openPage = at(`pulls?state=open&head=made-up%3Afactory%2Fitem-7&base=main&${page}`);
const findOpen = () => openPullRequest(repo, 'factory/item-7', 'main');
const found = await when({ [openPage]: [raw] }, findOpen);
ok('the open pull request of a branch is found', Boolean(found.value), found);
const empty = await when({ [openPage]: [] }, findOpen);
ok('only a complete empty result rules out another repository', !empty.error && empty.value === undefined &&
  (await when({}, findOpen)).error && (await when({ [openPage]: full }, findOpen)).error &&
  (await when({ [openPage]: [raw, { ...raw, number: 8 }] }, findOpen)).error);
const instead = { repositoryId: 11, headBranch: 'factory/item-7', baseBranch: 'main' } as never;
const [closed, done] = [await when({ [at('pulls/7')]: { ...raw, state: 'closed', merged: false } }, () => closedForReplacement(repo, 7, instead)), await when({ [at('pulls/7')]: { ...raw, state: 'closed', merged: true } }, () => closedForReplacement(repo, 7, instead))];
ok('a closed one can be replaced, a merged one not', closed.value === true && done.value === false, { closed, done });
const nobody = await when({ user: {} }, ownerLogin), owner = await when({ user: { login: 'owner' } }, ownerLogin), again = await when({}, ownerLogin);
ok("the owner's name is asked until it is known, then once", nobody.error && owner.value === 'owner' && again.value === 'owner' && !again.asked.length, { nobody, owner, again });
const reads = [change, one, failed, list, talk, found, closed, owner].flatMap(({ calls }) => calls);
ok('every read is a GET', reads.length > 9 && reads.every(({ command, args }) => command === 'gh' && args.length === 4 && args.slice(0, 3).join(' ') === 'api --method GET'), reads.map(({ args }) => args));

console.log(bad ? `${bad} FAILED` : 'All passed.');
process.exit(bad ? 1 : 0);
