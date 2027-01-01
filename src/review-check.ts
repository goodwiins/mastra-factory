/**
 * Checks the loop Execute, Review, back to Execute, and approved. Mastra's own storage, board, move
 * service and review tool do the work here. Everything else is made up: the project, the card, the
 * pull request and GitHub's answers. No agent, no Git, no network, no real data. Git: review-git-check.ts.
 */
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { mock } from 'node:test';
import { join } from 'node:path';

import { RequestContext } from '@mastra/core/request-context';
import { DispatcherBoardEngine, readExitResult } from '@mastra/factory';
import { createBoardRegistry } from '@mastra/factory/boards';
import { recordPhaseOutcome } from '@mastra/factory/rules/outcome-writer';
import { FactoryTransitionService } from '@mastra/factory/rules/transition-service';
import { createSourceControlTools } from '@mastra/factory/session/source-control-tools';
import { repositoryChosenByRun, resolveRunRepository } from '@mastra/factory/session/work-item-repository';
import { FactoryProjectsStorage } from '@mastra/factory/storage/domains/projects/base';
import { SourceControlStorage } from '@mastra/factory/storage/domains/source-control/base';
import { WorkItemsStorage } from '@mastra/factory/storage/domains/work-items/base';
import { LibSQLFactoryStorage } from '@mastra/libsql';

import { LocalReviews, MOST_REVIEWS, pickOpen, ReviewBoardEngine } from './mastra/review.js';
import { Merger } from './mastra/merge.js';
import { closedForReplacement, programs } from './mastra/github.js';
import { SweFactory } from './mastra/swe-factory.js';

let bad = 0;
const ok = (name: string, good: unknown, detail: unknown = '') => {
  if (!good) bad++;
  console.log(good ? 'PASS' : 'FAIL', name, good ? '' : JSON.stringify(detail));
};

const data = mkdtempSync(join(tmpdir(), 'review-check-'));
const GITHUB = 'made-up/sample', BRANCH = 'factory/linear-card-1';
const [first, second, third] = ['1', '2', '3'].map(digit => digit.repeat(40)) as [string, string, string];
const row = (number: number, branch: string, sha: string, more: object = {}) => ({
  number, title: 'Made-up change', html_url: `https://github.invalid/${GITHUB}/pull/${number}`, user: { login: 'owner' }, assignees: [], requested_reviewers: [],
  labels: [], body: '', state: 'open', draft: true, base: { ref: 'main', repo: { id: 11 } }, head: { ref: branch, sha, repo: { id: 11 } },
  created_at: '2026-01-01T00:00:00Z', updated_at: new Date().toISOString(), ...more,
});
let rows: any[] = [], asked = 0, down = 0;
const lookups: string[] = [];
let duringLookup: ((branch: string) => Promise<void>) | undefined;
const find = async (github: string, branch: string, base: string) => {
  asked++;
  lookups.push(branch);
  await duringLookup?.(branch);
  if (down-- > 0) throw new Error('GitHub did not answer.');
  return github === GITHUB ? pickOpen(rows, branch, base) : undefined;
};
/** What the reviewer's copies can load, by pull request, and what is not on this Mac. */
const lent = new Map<number, string>(), missing = new Set<string>([third]);
let duringLend: (() => Promise<void>) | undefined;
const lend = async (_project: string, { number, headSha }: { number: number; headSha: string }) => {
  await duringLend?.();
  if (missing.has(headSha)) throw new Error('The commit is not on this Mac.');
  lent.set(number, headSha);
};

// Mastra's own parts, on a database of this check.
const storage = new LibSQLFactoryStorage({ id: 'review-check', url: `file:${join(data, 'factory.db')}` });
const cards = storage.registerDomain(new WorkItemsStorage());
const sources = storage.registerDomain(new SourceControlStorage());
const projects = storage.registerDomain(new FactoryProjectsStorage());
await storage.init();
const orgId = 'o', userId = 'u';
const factoryProjectId = (await projects.create({ orgId, userId, input: { name: 'Made up' } })).id;
const control = sources.forIntegration('swe-factory');
const installation = await control.installations.upsert({ orgId, connectedByUserId: userId, externalId: 'this-mac', accountName: 'This Mac' });
const repository = await control.repositories.upsert({ orgId, input: { installationId: installation.id, externalId: 'sample', slug: 'this-mac/sample', defaultBranch: 'main' } });
const connection = await control.connections.create({ orgId, factoryProjectId, installationId: installation.id, createdByUserId: userId });
const link = await control.projectRepositories.link({ orgId, connectionId: connection.id, repositoryId: repository.id });

const boards = createBoardRegistry();
let working = false;
let duringRunCheck: (() => Promise<void>) | undefined;
const inFlight = async () => { await duringRunCheck?.(); return working; };
const context = { runs: { inFlight, stop: async () => false } as never, transitionService: new FactoryTransitionService({ configVersion: 'check', storage: cards, boards, runInFlight: inFlight }), workItems: cards, boards };
const integration = new SweFactory({ data, folders: [
  { name: 'sample', github: GITHUB, base: 'develop', path: data },
  { name: 'app', github: 'made-up/app', base: 'main', path: data },
  { name: 'extra', github: 'made-up/extra', base: 'main', path: data },
] });
integration.routes({ storage: { sourceControl: control } } as never);
let previous: object | null = null;
const engine = new ReviewBoardEngine(context, { lend, projectsOf: (id, card) => integration.reviewProjects(id, card),
  closed: (github, number, replacement) => closedForReplacement(github, number, replacement,
    async (source, path) => source === GITHUB && path === 'pulls/41' ? previous : null),
  find, wait: 1 });
const plain = new DispatcherBoardEngine(context);

const reviews = new LocalReviews(data);
const published: string[] = [];
const versionControl = new Proxy({
  getRepositoryTarget: integration.versionControl.getRepositoryTarget,
  getPullRequest: async ({ pullRequestId }: { pullRequestId: string }) => {
    const pr = rows.find(one => String(one.number) === pullRequestId);
    return pr && { id: pullRequestId, author: 'owner', state: 'open', headSha: pr.head.sha, headBranch: pr.head.ref };
  },
  isFactoryAuthor: async ({ login }: { login: string }) => login === 'owner',
  createReview: async (input: any) => reviews.create(input),
} as Record<string, unknown>, { get: (known, name: string) => known[name] ?? (() => (published.push(name), undefined)) });

let count = 0;
/** A chat that works on the card in a phase, as Mastra starts one. */
const start = async (cardId: string, role: string, branch: string, project = link) => {
  const kickoffKey = `session-${++count}`;
  const { sessionId } = await control.sessions.create({ sessionId: kickoffKey, projectRepositoryId: project.id, factoryProjectId, orgId, userId, branch, baseBranch: project.branch || 'main' });
  const card = (await cards.get({ orgId, id: cardId }))!;
  const { binding } = await cards.prepareRunStart({
    orgId, userId, factoryProjectId, role, workItem: { id: cardId, input: { title: card.title } },
    session: { sessionId, branch, threadId: sessionId }, resourceId: sessionId, kickoffKey, kickoffMessage: null,
  });
  await cards.markPendingStart(binding.id, 'sent');
  return { sessionId, binding };
};
/** Takes the runs that Mastra queued, as its dispatcher does, and says which skill each one starts. */
const queued = async () => {
  const now = new Date(), ownerId = 'check';
  const taken = await cards.claimDeferredDecisions({ ownerId, now, leaseExpiresAt: new Date(+now + 60_000), limit: 50 } as never);
  for (const { id } of taken) await cards.completeDeferredDecision({ id, orgId, factoryProjectId, ownerId }, now);
  return taken.map(({ decision }) => (decision as any).skillName ?? decision.type).join();
};
const newCard = async (title: string, branch: string) => {
  const { item } = await cards.upsert({ orgId, userId, factoryProjectId, input: { board: 'work', title, stages: ['execute'], externalSource: { integrationId: 'linear', type: 'issue', externalId: title, url: null as never } } });
  return { id: item.id, ...(await start(item.id, 'work', branch)) };
};
const at = async (id: string) => (await cards.get({ orgId, id }))!;
type Chat = Awaited<ReturnType<typeof start>>;
/** The agent reports how its phase ended, and its run ends. */
const report = async (id: string, chat: Chat, key: string, result: { reason: string; details?: string; headSha?: string }, by = engine as DispatcherBoardEngine) => {
  const item = await at(id), stage = item.stages[0]!, board = boards.get('work')!;
  const outcome = (board.phases[stage] as any).outcomes.find((one: any) => one.key === key);
  await recordPhaseOutcome({ storage: cards, binding: chat.binding, item, board, stage, outcome, ...result } as never);
  return end(chat, by);
};
const end = (chat: Chat, by = engine as DispatcherBoardEngine) => by.runEnded(chat.binding, by).then(moved => (moved ? 'moved' : 'stays'), error => String(error.message));
/** The agent calls Mastra's review tool, and its run ends. */
const review = async (id: string, event: string, body: string, commitId?: string) => {
  const item = await at(id);
  const number = String(item.metadata?.openPullRequestNumber);
  const target = await resolveRunRepository({ sourceControl: control, orgId, factoryProjectId, item });
  if (target.status !== 'resolved') return target.status;
  const project = await control.projectRepositories.get({ orgId, id: target.projectRepositoryId });
  const chat = await start(id, 'review', `factory/pr-${number}-${count}`, project!);
  const requestContext = new RequestContext();
  requestContext.set('user', { id: userId, organizationId: orgId, workosId: userId } as never);
  requestContext.set('controller', { sessionId: chat.sessionId, getState: () => ({}) } as never);
  const tools: any = await createSourceControlTools({
    requestContext, providers: [{ id: 'swe-factory', storage: control, versionControl: versionControl as never }], audit: { record: async () => {} } as never,
    workItem: { reviewedChangeRequestId: async () => number } as never,
  });
  const said = await tools.source_control_review_change_request.execute({ changeRequestId: number, event, body, reason: body.split('\n')[0], ...(commitId ? { commitId } : {}) });
  const result: any = readExitResult('source_control_review_change_request', 'success', said);
  if (result?.factoryExit !== 'outcome') return JSON.stringify(said);
  return report(id, chat, result.outcome, { reason: result.reason, details: result.details, headSha: result.headSha });
};

/** The owner moves the card by hand. */
const human = async (id: string, stage: string) => {
  await queued();
  const item = await at(id);
  return engine.requestMove({ orgId, factoryProjectId, workItemId: id, board: 'work', stage, expectedRevision: item.revision, actor: { type: 'human', id: userId }, ingress: { type: 'human', identity: `human-${++count}` }, cause: 'board_move' } as never);
};

// What went wrong before: Mastra's own engine refuses the move, because nothing attached the pull request.
rows = [row(7, BRANCH, first)];
const card = await newCard('Card 1', BRANCH);
const before = await report(card.id, card, 'review', { reason: 'Pull request opened.' }, plain);
ok('without the fix the card cannot enter Review', /holds only cards with a pull request/.test(before) && (await at(card.id)).stages[0] === 'execute', before);

// The same report again, now with the fix.
let answer = await end(card);
let now = await at(card.id);
ok('Execute goes to Review, also after an earlier refusal', answer === 'moved' && now.stages[0] === 'pr-review', { answer, stages: now.stages });
let runs = await queued();
ok('and a review starts there', /factory-review/.test(runs), runs);
ok('the pull request is attached to the card', now.metadata?.openPullRequestNumber === 7 && now.metadata?.pullRequestHeadSha === first && now.workItem.sources?.some((one: any) => one.sourceType === 'pull-request'), now.metadata);
ok("the reviewer's copy can load the pull request", lent.get(7) === first);

const findings = 'Verdict: request changes\n\n1. a.txt needs a second line.';
answer = await review(card.id, 'request-changes', findings);
now = await at(card.id);
ok('requested changes send the card back to Execute', answer === 'moved' && now.stages[0] === 'execute', { answer, stages: now.stages });
runs = await queued();
ok('and the builder starts there', /factory-build/.test(runs), runs);
ok('the findings are on the card for the builder', (now.metadata?.outcomeRecords as any)?.['pr-review']?.details === findings, now.metadata?.outcomeRecords);

rows = [row(7, BRANCH, second)];
let builder = await start(card.id, 'work', BRANCH);
answer = await report(card.id, builder, 'review', { reason: 'Fixed.' });
now = await at(card.id);
ok('the fixed work goes to Review again', answer === 'moved' && now.stages[0] === 'pr-review', { answer, stages: now.stages });
ok('the card knows the new commit', now.metadata?.pullRequestHeadSha === second, now.metadata);
ok("the reviewer's copy gets the new commit", lent.get(7) === second);

answer = await review(card.id, 'approve', 'Verdict: approve\n\nGood.');
now = await at(card.id);
ok('a good review leaves the card approved in Review', answer === 'stays' && now.stages[0] === 'pr-review' && (now.metadata?.outcomeRecords as any)?.['pr-review']?.outcome === 'approve', { answer, metadata: now.metadata });
const verdicts = () => reviews.approved().find(one => one.pullRequestId === '7')!.verdicts;
const mergeable = () => engine.approved('github:11:pull-request:7', verdicts());
ok('the approved card may be merged, at the commit that was reviewed', (await mergeable()) === second, verdicts());
ok('but not when the verdict is about a commit that the reviewer was not given', !(await engine.approved('github:11:pull-request:7', verdicts().map(one => ({ ...one, commitId: third })))));
await new Promise(done => setTimeout(done, 5));
const later = (state: string) => engine.approved('github:11:pull-request:7', [...verdicts(), { state, commitId: third, at: new Date().toISOString() }]);
ok("a builder's later approval changes nothing", (await later('approved')) === second);
ok('later requested changes stop it', !(await later('changes-requested')));
working = true;
ok('but not while an agent works on it', !(await mergeable()));
working = false;
ok('nor for an unknown pull request', !(await engine.approved('github:11:pull-request:99', verdicts())));
ok('both reviews are kept on this Mac', reviews.list({ sourceId: GITHUB, pullRequestId: '7' }).map(one => one.state).join() === 'changes-requested,approved' && readdirSync(join(data, 'reviews')).length === 1);
ok('nothing was written to GitHub', published.length === 0, published);

lookups.length = 0;
await engine.retry();
await engine.retry();
ok('an approved card does not poll GitHub again', lookups.length === 0, lookups);

// A later round must not review what the pull request was before.
await human(card.id, 'execute');
builder = await start(card.id, 'work', BRANCH);
down = 99;
answer = await report(card.id, builder, 'review', { reason: 'Fixed.' });
ok('GitHub is away in a later round: no review of the old commit', /did not answer/.test(answer) && (await at(card.id)).stages[0] === 'execute', answer);
down = 0;
missing.add(second);
ok('the new commit is not here in a later round: the same', (await human(card.id, 'pr-review')).status === 'rejected' && (await at(card.id)).stages[0] === 'execute');
missing.delete(second);
rows = [];
ok('the pull request was closed or merged: no review', (await human(card.id, 'pr-review')).status === 'rejected' && (await at(card.id)).stages[0] === 'execute');
rows = [row(7, BRANCH, second)];
ok('when all is well again the card enters Review', (await human(card.id, 'pr-review')).status === 'accepted');

ok('an approval from before the card came back to Review does not count', !(await mergeable()));
reviews.create({ sourceId: GITHUB, pullRequestId: '7', event: 'approve', body: 'By the builder itself.', commitId: second } as never);
ok('nor does an approval that no reviewer reported', !(await mergeable()));

// Cards that must not enter Review.
for (const [name, list] of [
  ['no pull request', []],
  ["a pull request of another card's branch", [row(8, 'factory/linear-card-9', first)]],
  ['a pull request from a fork with the same branch name', [row(8, 'factory/linear-card-2', first, { head: { ref: 'factory/linear-card-2', sha: first, repo: { id: 99 } } })]],
  ['a closed pull request', [row(8, 'factory/linear-card-2', first, { state: 'closed' })]],
] as const) {
  rows = [...list];
  const other = await newCard(`Card with ${name}`, 'factory/linear-card-2');
  answer = await report(other.id, other, 'review', { reason: 'Done.' });
  ok(`${name}: the card stays in Execute`, /holds only cards with a pull request/.test(answer) && (await at(other.id)).stages[0] === 'execute', answer);
}

// GitHub is away for a moment, and then for long.
rows = [row(7, 'factory/linear-card-3', second)];
await (async () => {
  const other = await newCard('Card with a short outage', 'factory/linear-card-3');
  down = 1;
  answer = await report(other.id, other, 'review', { reason: 'Done.' });
  // Pull request 7 belongs to the first card, so this one is refused, but only after GitHub was asked again.
  ok("another card's pull request is not taken over", (await at(other.id)).stages[0] === 'execute', answer);
})();
rows = [{ ...row(9, 'factory/linear-card-4', second) }];
const late = await newCard('Card with an outage', 'factory/linear-card-4');
down = 99;
asked = 0;
answer = await report(late.id, late, 'review', { reason: 'Done.' });
ok('a long outage of GitHub: the card stays in Execute after three tries', asked === 3 && (await at(late.id)).stages[0] === 'execute', { asked, answer });
down = 1;
const moved = await human(late.id, 'pr-review');
ok('the owner can then move it to Review by hand, also over a short outage', moved.status === 'accepted' && (await at(late.id)).stages[0] === 'pr-review', moved);

// A commit that is not on this Mac yet.
rows = [row(10, 'factory/linear-card-5', third)];
const absent = await newCard('Card with a missing commit', 'factory/linear-card-5');
await report(absent.id, absent, 'review', { reason: 'Done.' });
ok('a commit that is not on this Mac: the card stays in Execute', (await at(absent.id)).stages[0] === 'execute' && (await at(absent.id)).metadata?.openPullRequestNumber === undefined);
missing.clear();
ok('once it is here, the owner can move the card to Review', (await human(absent.id, 'pr-review')).status === 'accepted' && lent.get(10) === third);

// Stuck cards go to Review by themselves.
rows = [];
const stuck = await newCard('Stuck card', 'factory/linear-card-6');
await report(stuck.id, stuck, 'review', { reason: 'Done.' });
const stage = async () => (await at(stuck.id)).stages[0];
await engine.retry();
ok('a later try without a pull request changes nothing', (await stage()) === 'execute');
rows = [row(12, 'factory/linear-card-6', second)];
working = true;
await engine.retry();
ok('nor while an agent works on the card', (await stage()) === 'execute');
working = false;
down = 99;
await queued();
await engine.retry();
ok('nor while GitHub is away', (await stage()) === 'execute');
down = 0;
lookups.length = 0;
await engine.retry();
ok('successful recovery reads the matching branch once', lookups.filter(b => b === 'factory/linear-card-6').length === 1, lookups);
ok('a stuck card goes to Review by itself', (await stage()) === 'pr-review' && (await at(stuck.id)).metadata?.openPullRequestNumber === 12);
ok('and one review starts there', (await queued()).split(',').filter(one => /factory-review/.test(one)).length === 1);
await human(stuck.id, 'execute');
await queued();
await engine.retry();
ok('a card that the owner moved back stays there', (await stage()) === 'execute');

// GitHub may accept the pull request before its list endpoint shows it.
const visible = await newCard('Slow to show up', 'factory/visible');
rows = [];
let hits = 0;
duringLookup = async branch => {
  if (branch === 'factory/visible' && ++hits === 2) rows = [row(17, branch, second)];
};
await report(visible.id, visible, 'review', { reason: 'Just opened.' });
duringLookup = undefined;
ok('a delayed PR is attached on a short retry without waiting for the sweep', hits === 2 && (await at(visible.id)).stages[0] === 'pr-review', hits);
await queued();

// Simulate both writes landing in one millisecond, as permitted by Mastra.
const equal = await newCard('Same timestamp', 'factory/equal');
rows = [];
await report(equal.id, equal, 'review', {reason: 'Done.'}, plain);
const same = await at(equal.id);
const entered = same.stageHistory.filter(e => e.stage === 'execute').at(-1)!.enteredAt;
const metadata = { phaseOutcome: { ...(same.metadata?.phaseOutcome as object), at: entered } };
await cards.update({orgId, id: same.id, userId, expectedRevision: same.revision, patch: { metadata }});
rows = [row(18, 'factory/equal', second)];
await Promise.all([engine.retry(), engine.retry()]);
ok('a report in the entry millisecond is recovered once', (await at(equal.id)).stages[0] === 'pr-review' &&
  (await queued()).split(',').filter(one => /factory-review/.test(one)).length === 1);

// A manual round trip must not revive a previous report, even at clock resolution.
const roundTrip = await newCard('Previous visit', 'factory/previous');
mock.timers.enable({ apis: ['Date'], now: Date.now() + 10 });
try {
  await report(roundTrip.id, roundTrip, 'review', {reason: 'Done.'}, plain);
  const left = await human(roundTrip.id, 'planning');
  const back = await human(roundTrip.id, 'execute');
  const current = await at(roundTrip.id);
  const stamp = (current.metadata?.phaseOutcome as { at: string } | undefined)?.at;
  const visit = current.stageHistory.filter(e => e.stage === 'execute').at(-1);
  ok('the owner entered the same stage in the millisecond of the previous report',
    left.status === 'accepted' && back.status === 'accepted' && !!stamp && stamp === visit?.enteredAt,
    { stamp, visit });
} finally {
  mock.timers.reset();
}
rows = [row(20, 'factory/previous', second)];
await queued();
await engine.retry();
ok('an owner re-entry in the report millisecond does not revive a prior visit',
  (await at(roundTrip.id)).stages[0] === 'execute' && !lent.has(20));
await end(roundTrip);
ok('a late run-end also respects the owner re-entry', (await at(roundTrip.id)).stages[0] === 'execute' && !lent.has(20));

// The owner's move is newer than the report, even if it happened while GitHub answered.
const movedDuring = await newCard('Owner intervenes', 'factory/moved');
rows = [];
await report(movedDuring.id, movedDuring, 'review', {reason: 'Done.'}, plain);
rows = [row(19, 'factory/moved', second)];
duringLookup = async branch => {
  if (branch !== 'factory/moved') return;
  duringLookup = undefined;
  const result = await human(movedDuring.id, 'planning');
  ok('the owner moved it during the lookup', result.status === 'accepted', result);
};
await engine.retry();
duringLookup = undefined;
const saved = await at(movedDuring.id);
ok('recovery yields to the owner without attaching a stale PR', saved.stages[0] === 'planning' && !saved.metadata?.openPullRequestNumber && !lent.has(19));
await queued();

// A new run taking over the same phase invalidates the previous binding's report.
const replaced = await newCard('Reassigned', 'factory/reassigned');
await report(replaced.id, replaced, 'review', { reason: 'Done.' }, plain);
await start(replaced.id, 'work', 'factory/reassigned');
rows = [row(21, 'factory/reassigned', second)];
await engine.retry();
ok('recovery ignores an outcome from a previous binding', (await at(replaced.id)).stages[0] === 'execute' && !lent.has(21));
await queued();

// A slow lookup should not serialize an entire sweep or fan out into one request per card.
const burst = [];
rows = [];
for (let i = 0; i < 6; i++) {
  const branch = 'factory/burst-' + i;
  const job = await newCard('Burst ' + i, branch);
  await report(job.id, job, 'review', {reason: 'Done.'}, plain);
  burst.push(job.id);
  rows.push(row(30 + i, branch, second));
}
await queued();
let concurrent = 0, peak = 0, total = 0;
duringLookup = async branch => {
  if (!branch.startsWith('factory/burst-')) return;
  total++;
  peak = Math.max(peak, ++concurrent);
  await new Promise(resolve => setTimeout(resolve, 30));
  concurrent--;
};
await Promise.all([engine.retry(), engine.retry()]);
duringLookup = undefined;
const recovered = await Promise.all(burst.map(at));
ok('bounded recovery runs multiple lookups, at most three, once per waiting card', peak > 1 && peak <= 3 && total === 6, {peak,total});
ok('six waiting cards queue exactly six reviews', recovered.every(item => item.stages[0] === 'pr-review') &&
  (await queued()).split(',').filter(one => /factory-review/.test(one)).length === 6);

// The loop has an end.
rows = [row(7, BRANCH, second)];
const again = await human(card.id, 'execute');
ok('the owner can send an approved card back to Execute', again.status === 'accepted', again);
for (let round = 1; round <= MOST_REVIEWS; round++) {
  builder = await start(card.id, 'work', BRANCH);
  await report(card.id, builder, 'review', { reason: `Round ${round}.` });
  answer = await review(card.id, 'request-changes', `Verdict: request changes\n\nRound ${round}.`);
  const { stages } = await at(card.id);
  if (round < MOST_REVIEWS) ok(`round ${round} goes back to Execute`, answer === 'moved' && stages[0] === 'execute', { answer, stages });
  else ok(`round ${round} waits in Review for the owner`, /until the owner/.test(answer) && stages[0] === 'pr-review', { answer, stages });
}
ok('the owner can still send it back', (await human(card.id, 'execute')).status === 'accepted' && (await at(card.id)).stages[0] === 'execute');
builder = await start(card.id, 'work', BRANCH);
await report(card.id, builder, 'review', { reason: 'After the owner.' });
answer = await review(card.id, 'request-changes', 'Verdict: request changes\n\nOnce more.');
ok('and the count starts again after that', answer === 'moved' && (await at(card.id)).stages[0] === 'execute', answer);
ok('still nothing was written to GitHub', published.length === 0, published);

const target = await newCard('Two bases', 'factory/two-bases');
const release = row(40, 'factory/two-bases', first, { base: { ref: 'release', repo: { id: 11 } } });
const main = row(41, 'factory/two-bases', first);
rows = [release];
await report(target.id, target, 'review', { reason: 'PR for main.' });
ok('a PR against another base is not lent or attached', !lent.has(40) && (await at(target.id)).stages[0] === 'execute');
rows = [release, main];
await engine.retry();
ok('recovery chooses the session base even if it is listed second', (await at(target.id)).metadata?.openPullRequestNumber === 41 && lent.has(41));
ok('two matching PRs are ambiguous', !pickOpen([main, { ...main, number: 42 }], 'factory/two-bases', 'main'));

const recorded = await newCard('Session PR', 'factory/recorded');
await control.sessionRepositories.upsert({ sessionId: recorded.sessionId, projectRepositoryId: link.id, branch: 'factory/recorded', changeRequestId: '45' });
rows = [row(46, 'factory/recorded', first)];
ok('a different PR on the same branch cannot replace the publishing session’s PR',
  (await human(recorded.id, 'pr-review')).status === 'rejected' && !lent.has(46));
await human(target.id, 'execute');
rows = [row(44, 'factory/two-bases', second)];
previous = { ...main, state: 'closed', merged: false, merged_at: null };
ok('an unrecorded replacement stays out of Review', (await human(target.id, 'pr-review')).status === 'rejected' && !lent.has(44));
await control.sessionRepositories.upsert({ sessionId: target.sessionId, projectRepositoryId: link.id, branch: 'factory/two-bases', changeRequestId: '44' });
for (previous of [null, main, { ...main, state: 'closed', merged: true }, { ...release, number: 41, state: 'closed', merged: false, merged_at: null }]) {
  ok('a missing, open, merged or retargeted selection cannot be displaced', (await human(target.id, 'pr-review')).status === 'rejected' && !lent.has(44));
}
previous = { ...main, state: 'closed', merged: false, merged_at: null };
ok('a confirmed closure lets the publishing session replace its own PR',
  (await human(target.id, 'pr-review')).status === 'accepted' && lent.has(44) && (await at(target.id)).metadata?.openPullRequestNumber === 44);

// One card can have two sessions with separate open PRs. Listing order is not a choice.
const multi = await newCard('Two branches', 'factory/first');
await start(multi.id, 'plan', 'factory/selected');
rows = [row(42, 'factory/first', first), row(43, 'factory/selected', first)];
ok('two candidate PRs wait for a selection', (await human(multi.id, 'pr-review')).status === 'rejected' && !lent.has(42));
for (const number of [42, 43]) {
  await cards.attachSource({
    orgId, id: multi.id, expectedRevision: (await at(multi.id)).revision,
    source: { integrationId: 'github', type: 'pull-request', externalId: `github:11:pull-request:${number}`, url: rows[number - 42].html_url },
    metadata: { githubRepositoryId: 11, githubPullRequestNumber: number, state: 'open', headBranch: rows[number - 42].head.ref },
    cardMetadata: metadata => ({ ...metadata, openPullRequestNumber: number }),
  });
}
const select = async (number: number) => {
  await cards.update({ orgId, id: multi.id, userId, expectedRevision: (await at(multi.id)).revision, patch: { metadata: { openPullRequestNumber: number } } });
};
for (const where of ['lookup', 'lend']) {
  if (where === 'lookup') duringLookup = async () => { duringLookup = undefined; await select(42); };
  else duringLend = async () => { duringLend = undefined; await select(42); };
  const switched = await human(multi.id, 'pr-review');
  ok(`an owner switch during ${where} survives an already attached source`, switched.status === 'rejected' &&
    (await at(multi.id)).metadata?.openPullRequestNumber === 42 && (where === 'lend' || !lent.has(43)), switched);
  duringLookup = duringLend = undefined;
  if (switched.status === 'accepted') await human(multi.id, 'execute');
  await select(43);
}
const selection = await human(multi.id, 'pr-review');
ok('the explicit working PR wins over the first session', selection.status === 'accepted' && lent.has(43) && !lent.has(42) &&
  (await at(multi.id)).metadata?.openPullRequestNumber === 43, selection);
const reviewer = await start(multi.id, 'review', 'factory/pr-43');
const shared = [{ state: 'approved', at: new Date().toISOString(), commitId: first }];
await report(multi.id, reviewer, 'approve', { reason: 'Approved PR 43.', headSha: first });
ok('a shared SHA does not share approval with another attached PR',
  await engine.approved('github:11:pull-request:43', shared) === first && !(await engine.approved('github:11:pull-request:42', shared)));
const current = await at(multi.id);
const records = current.metadata?.outcomeRecords as Record<string, object>;
for (const mismatch of [{ changeRequestNumber: 42 }, { headSha: second }]) {
  const outcomeRecords = { ...records, 'pr-review': { ...records['pr-review'], ...mismatch } };
  await cards.update({ orgId, id: multi.id, userId, expectedRevision: (await at(multi.id)).revision, patch: { metadata: { outcomeRecords } } });
  ok('the recorded approval must cover this PR and head', !(await engine.approved('github:11:pull-request:43', shared)), mismatch);
}

// Re-enter Review at precisely the instant of approval. The earlier visit cannot count.
rows = [row(7, BRANCH, second)];
await human(card.id, 'pr-review');
mock.timers.enable({ apis: ['Date'], now: Date.now() + 100 });
try {
  await review(card.id, 'approve', 'Good.');
  ok('a new approval counts before a move', (await mergeable()) === second);
  const left = await human(card.id, 'execute'), back = await human(card.id, 'pr-review');
  ok('a round trip in the approval millisecond requires another review',
    left.status === 'accepted' && back.status === 'accepted' && !(await mergeable()));
} finally {
  mock.timers.reset();
}

// Approval can change during any of the asynchronous parts of a merge round.
await new Promise(done => setTimeout(done, 110));
writeFileSync(join(data, 'merge.json'), '{"mode":"on"}');
for (const point of ['facts', 'second', 'refresh', 'active run', 'board read', 'unchanged']) {
  await review(card.id, 'approve', 'Good.');
  ok(`approved at the start of the round (${point})`, (await mergeable()) === second);
  const act: string[] = [];
  let reads = 0;
  const revoke = () => reviews.create({ sourceId: GITHUB, pullRequestId: '7', event: 'request-changes', commitId: second, body: 'Stop.' } as never);
  await new Merger({
    data, reviews,
    commit: async (id, recorded) => {
      const approved = await engine.approved(id, recorded);
      if (++reads === 2 && point === 'board read') revoke();
      return approved;
    },
    facts: async () => {
      if (point === 'facts' || (point === 'refresh' && reads === 1)) revoke();
      return { repositoryId: 11, open: true, own: true, draft: point === 'second' || point === 'refresh', author: 'owner', title: 'OK', body: '', labels: [],
        headSha: second, state: 'clean', files: ['a.ts'], checks: [{ name: 'test', state: 'green' }], objections: [], moved: [] };
    },
    owner: async () => 'owner',
    second: async () => {
      if (point === 'second') revoke();
      if (point === 'active run') working = true;
      return { state: 'approved' } as never;
    },
    ready: async () => void act.push('ready'), merge: async () => void act.push('merge'),
  }).round();
  working = false;
  ok(`only an unchanged approval reaches GitHub (${point})`, act.join() === (point === 'unchanged' ? 'merge' : ''), act);
}

duringRunCheck = async () => {
  duringRunCheck = undefined;
  ok('the owner intervened during the last active-run check', (await human(card.id, 'execute')).status === 'accepted');
};
ok('the earlier board read no longer counts', !(await mergeable()));

for (const damaged of ['[', '{}', '[null]', '[{"state":"approved"}]']) {
  writeFileSync(join(data, 'reviews', 'made-up__sample-8.json'), damaged);
  ok('one damaged review does not hide healthy PRs', reviews.approved().map(one => one.pullRequestId).join() === '7');
}

// The Mac worker can open a draft with gh from any copy. Its session stays
// filed under the first repository, even if the PR belongs to the third one.
const connect = async (name: string, branch: string) => {
  const repo = await control.repositories.upsert({ orgId, input: {
    installationId: installation.id, externalId: name, slug: 'this-mac/' + name, defaultBranch: 'main',
  } });
  return control.projectRepositories.link({ orgId, connectionId: connection.id, repositoryId: repo.id, branch });
};
await connect('app', 'main');
const extra = await connect('extra', 'release');
const locations: string[] = [], borrowed: string[] = [];
const otherBranch = 'factory/on-third';
const byBranch = new Map([[otherBranch, 81], ['factory/two-repos', 82], ['factory/chosen', 83], ['factory/retry-extra', 84]]);
let offline = true;
const wide = new ReviewBoardEngine(context, { lend: async name => { borrowed.push(name); },
  projectsOf: (id, card) => integration.reviewProjects(id, card), wait: 1, closed: async () => false,
  find: async (github, branch, base) => {
    const number = byBranch.get(branch);
    if (!number) return;
    locations.push(github);
    if (github === 'made-up/app' && number === 84 && offline) throw new Error('Unavailable');
    if (github === GITHUB && (number === 82 || number === 83)) return pickOpen([row(number, branch, second)], branch, base);
    if (github !== 'made-up/extra') return;
    return pickOpen([row(number, branch, first, {
      html_url: `https://github.invalid/made-up/extra/pull/${number}`,
      base: { ref: 'release', repo: { id: 81 } }, head: { ref: branch, sha: first, repo: { id: 81 } },
    })], branch, base);
  },
});
const extraCard = await newCard('Uses a third repository', otherBranch);
const routed = await report(extraCard.id, extraCard, 'review', { reason: 'Ready in extra.' }, wide);
const routedCard = await at(extraCard.id);
const resolved = await resolveRunRepository({ sourceControl: control, orgId, factoryProjectId, item: routedCard });
ok('a PR in the third repository is attached and lent using its pinned base', routed === 'moved' &&
  routedCard.metadata?.pullRequestHeadSha === first && borrowed.join() === 'extra', { routed, locations, borrowed });
ok('Mastra starts Review in the chosen repository and can reuse the original builder',
  resolved.status === 'resolved' && resolved.projectRepositoryId === extra.id && repositoryChosenByRun(routedCard, 'this-mac/extra') &&
  (await control.sessions.getBySessionId(extraCard.sessionId))?.projectRepositoryId === link.id, resolved);
rows = [row(81, otherBranch, first)];
await review(extraCard.id, 'approve', 'Good.');
const signed = reviews.approved().find(one => one.sourceId === 'made-up/extra' && one.pullRequestId === '81');
ok('the bound review approves only that repository and its actual commit',
  signed && await wide.approved('github:81:pull-request:81', signed.verdicts) === first &&
  !(await wide.approved('github:11:pull-request:81', signed.verdicts)) && !published.length, signed);
borrowed.length = 0;
const tie = await newCard('Two repositories, same number', 'factory/two-repos');
await report(tie.id, tie, 'review', { reason: 'Which repository?' }, wide);
ok('two repositories with the same PR number and branch need a choice', !(await at(tie.id)).metadata?.openPullRequestNumber &&
  (await at(tie.id)).stages[0] === 'execute' && !borrowed.length, borrowed);
await cards.update({ orgId, id: tie.id, userId, expectedRevision: (await at(tie.id)).revision, patch: { metadata: { openPullRequestNumber: 82 } } });
await end(tie, wide);
ok('a PR number alone cannot choose a repository', (await at(tie.id)).stages[0] === 'execute' && !borrowed.length);
await control.sessionRepositories.upsert({ sessionId: tie.sessionId, projectRepositoryId: extra.id, branch: 'factory/two-repos', changeRequestId: '82' });
await end(tie, wide);
ok('the publishing session identifies the repository as well as the PR number',
  (await at(tie.id)).metadata?.repository === 'this-mac/extra' && borrowed.join() === 'extra', borrowed);

borrowed.length = locations.length = 0;
const chosen = await newCard('Owner choice', 'factory/chosen');
await cards.update({ orgId, id: chosen.id, userId, expectedRevision: (await at(chosen.id)).revision, patch: { metadata: { repository: 'this-mac/extra' } } });
await report(chosen.id, chosen, 'review', { reason: 'Ready.' }, wide);
ok('an explicit card repository limits discovery without claiming an agent chose it', locations.join() === 'made-up/extra' &&
  borrowed.join() === 'extra' && !repositoryChosenByRun(await at(chosen.id), 'this-mac/extra'), { locations, borrowed });

borrowed.length = 0;
const delayed = await newCard('One repository unavailable', 'factory/retry-extra');
await report(delayed.id, delayed, 'review', { reason: 'Check again.' }, wide);
ok('an incomplete lookup cannot establish a unique match', (await at(delayed.id)).stages[0] === 'execute' && !borrowed.length);
offline = false;
await wide.retry();
ok('recovery attaches the third repository once all are available',
  (await at(delayed.id)).stages[0] === 'pr-review' && borrowed.join() === 'extra', borrowed);

// Replay and revision validation must precede the attachment write, including when GitHub has moved.
const replayCard = await newCard('Replay review entry', 'factory/replay-entry');
rows = [row(91, 'factory/replay-entry', first)];
const replayRequest = { orgId, factoryProjectId, workItemId: replayCard.id, board: 'work', stage: 'pr-review',
  expectedRevision: (await at(replayCard.id)).revision, actor: { type: 'human', id: userId },
  ingress: { type: 'human', identity: 'replayed-review-entry' }, cause: 'board_move' } as const;
const enteredReview = await engine.requestMove(replayRequest);
await queued();
const beforeReplay = JSON.stringify(await at(replayCard.id));
rows = [row(91, 'factory/replay-entry', second)];
const replayed = await engine.requestMove(replayRequest);
ok('a replay returns its original result without replacing the reviewed head', enteredReview.status === 'accepted' &&
  JSON.stringify(replayed) === JSON.stringify(enteredReview) && JSON.stringify(await at(replayCard.id)) === beforeReplay &&
  lent.get(91) === first && !(await queued()), replayed);
await human(replayCard.id, 'pr-review');
ok('a fresh request to the current Review stage cannot refresh its head', (await at(replayCard.id)).metadata?.pullRequestHeadSha === first && lent.get(91) === first);
await review(replayCard.id, 'approve', 'Good.');
const replayVerdicts = reviews.verdicts({ sourceId: GITHUB, pullRequestId: '91' });
ok('a verdict inferred from the new GitHub head cannot credit the old review', !(await engine.approved('github:11:pull-request:91', replayVerdicts)));
const revisit = await engine.requestMove({ ...replayRequest, reenter: true, expectedRevision: (await at(replayCard.id)).revision,
  ingress: { type: 'human', identity: 'after-inferred-verdict' } });
const revisitQueue = await queued();
ok('refreshing the head for a rerun cannot turn the earlier verdict into an approval', revisit.status === 'accepted' &&
  revisitQueue === 'factory-review' && (await at(replayCard.id)).metadata?.pullRequestHeadSha === second &&
  !(await engine.approved('github:11:pull-request:91', replayVerdicts)), revisit);

const rerunCard = await newCard('Rerun review', 'factory/rerun');
rows = [row(95, 'factory/rerun', first)];
await human(rerunCard.id, 'pr-review');
const beforeRerun = await at(rerunCard.id);
const rerunRequest = { ...replayRequest, workItemId: rerunCard.id, reenter: true, expectedRevision: beforeRerun.revision,
  ingress: { type: 'human', identity: 'rerun-review' } } as const;
rows = [row(95, 'factory/rerun', second)];
const pending = await engine.requestMove({ ...rerunRequest, ingress: { type: 'human', identity: 'still-queued' } });
const originalQueue = await queued();
ok('a queued review keeps its original head', pending.status === 'rejected' && pending.code === 'card_busy' &&
  (await at(rerunCard.id)).revision === beforeRerun.revision && lent.get(95) === first && originalQueue === 'factory-review', pending);
working = true;
const running = await engine.requestMove({ ...rerunRequest, ingress: { type: 'human', identity: 'still-running' } });
working = false;
ok('a running review keeps its original head', running.status === 'rejected' && running.code === 'card_busy' &&
  (await at(rerunCard.id)).revision === beforeRerun.revision && lent.get(95) === first && !(await queued()), running);
rows = [];
const unavailable = await engine.requestMove({ ...rerunRequest, ingress: { type: 'human', identity: 'missing-pr' } });
ok('a rerun cannot fall back to a stale attachment when the PR is gone', unavailable.status === 'rejected' &&
  (await at(rerunCard.id)).revision === beforeRerun.revision && lent.get(95) === first && !(await queued()), unavailable);
rows = [row(95, 'factory/rerun', second)];
const rerun = await engine.requestMove(rerunRequest);
const rerunQueue = await queued();
const refreshed = await at(rerunCard.id);
ok('an explicit rerun lends and records the current head before starting one reviewer', rerun.status === 'accepted' &&
  rerunQueue === 'factory-review' && refreshed.metadata?.pullRequestHeadSha === second && lent.get(95) === second, { rerun, rerunQueue });
rows = [row(95, 'factory/rerun', first)];
const repeated = await engine.requestMove(rerunRequest);
ok('replaying a rerun cannot change the head or start a second reviewer', JSON.stringify(repeated) === JSON.stringify(rerun) &&
  (await at(rerunCard.id)).revision === refreshed.revision && lent.get(95) === second && !(await queued()), repeated);
rows = [row(95, 'factory/rerun', second)];
await review(rerunCard.id, 'approve', 'Approved the refreshed commit.');
const rerunVerdicts = reviews.verdicts({ sourceId: GITHUB, pullRequestId: '95' });
ok('the rerun can approve the new commit', await engine.approved('github:11:pull-request:95', rerunVerdicts) === second, rerunVerdicts);

const staleCard = await newCard('Stale review entry', 'factory/stale-entry');
rows = [row(92, 'factory/stale-entry', first)];
const beforeStale = JSON.stringify(await at(staleCard.id));
const stale = await engine.requestMove({ ...replayRequest, workItemId: staleCard.id,
  expectedRevision: (await at(staleCard.id)).revision - 1, ingress: { type: 'human', identity: 'stale-entry' } });
ok('a stale request neither attaches a PR nor lends its commit', stale.status !== 'accepted' &&
  JSON.stringify(await at(staleCard.id)) === beforeStale && !lent.has(92), stale);

const upper = await newCard('Uppercase review commit', 'factory/uppercase');
rows = [row(93, 'factory/uppercase', 'a'.repeat(40))];
await human(upper.id, 'pr-review');
await review(upper.id, 'approve', 'Good.', 'A'.repeat(40));
const canonical = reviews.verdicts({ sourceId: GITHUB, pullRequestId: '93' });
ok('uppercase SHA input is stored and approved in canonical form', canonical[0]?.commitId === 'a'.repeat(40) &&
  await engine.approved('github:11:pull-request:93', canonical) === 'a'.repeat(40), canonical);
ok('historical uppercase verdicts still refer to the same commit',
  await engine.approved('github:11:pull-request:93', canonical.map(one => ({ ...one, commitId: one.commitId?.toUpperCase() ?? null }))) === 'a'.repeat(40));

const handoffContext = new RequestContext();
handoffContext.set('user', { id: userId, organizationId: orgId, workosId: userId } as never);
handoffContext.set('controller', { sessionId: replayCard.sessionId, getState: () => ({}) } as never);
let fork = false;
const githubReads: string[] = [];
const reads = mock.method(programs, 'run', (async (command: string, args: string[]) => {
  if (command !== 'gh' || args.slice(0, 3).join() !== 'api,--method,GET') throw new Error('This fixture only permits GitHub reads.');
  const path = args.at(-1)!;
  githubReads.push(path);
  const pr = row(94, 'factory/replay-entry', second);
  if (fork) pr.head.repo.id = 12;
  const answer = path.includes('/issues/94/comments') ? [] : path.includes('/pulls?') ? [pr] : pr;
  return { stdout: JSON.stringify(answer), stderr: '' };
}) as never);
try {
  const tools: any = await createSourceControlTools({ requestContext: handoffContext,
    providers: [{ id: 'swe-factory', storage: control, versionControl: integration.versionControl }], audit: { record: async () => {} } as never });
  const handed = await tools.source_control_hand_off_change_request.execute({ title: 'Existing PR', summary: 'Fixed the review feedback.', headSha: second });
  const notes = await integration.versionControl.listComments({ sourceId: GITHUB, pullRequestId: '94' } as never);
  const recorded = await control.sessionRepositories.listBySession({ sessionId: replayCard.sessionId });
  ok('native handoff recognizes the existing local-repository PR', handed.handedOff === 'commented' && handed.changeRequestId === '94' &&
    recorded.some(item => item.changeRequestId === '94') && githubReads.some(path => path.includes('/pulls?')), handed);
  ok('handoff persists a local summary without granting approval or a GitHub write', notes.comments.length === 1 &&
    notes.comments[0]?.body.includes('Fixed the review feedback.') && notes.comments[0]?.author === 'factory-handoff (this Mac)' &&
    !reviews.verdicts({ sourceId: GITHUB, pullRequestId: '94' }).length, notes);
  fork = true;
  const foreign = await integration.versionControl.getPullRequest({ sourceId: GITHUB, pullRequestId: '94' } as never);
  ok('a fork cannot claim this local repository identity', foreign && foreign.headRepositoryExternalId !== 'sample', foreign);
} finally { reads.mock.restore(); }

console.log(bad ? `${bad} FAILED` : 'All passed.');
process.exit(bad ? 1 : 0);
