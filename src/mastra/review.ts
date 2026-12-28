/**
 * Lets a card go through Review without a GitHub App.
 *
 * Mastra lets a card into Review only when its pull request is attached to it. A GitHub App's events
 * normally do that, and this server has none. So when a card asks for Review, this file looks for the
 * open pull request of the card's own branch through the owner's `gh`, attaches it, and lends its
 * commits to the reviewer's copy. Without such a pull request the card stays where it is.
 *
 * The verdict stays on this Mac: on the card, and in the data folder. GitHub is only read.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { DispatcherBoardEngine } from '@mastra/factory';
import type { FactoryBoardEngineContext, FactoryTransitionRequest, FactoryTransitionResult } from '@mastra/factory';
import { pullRequestReviewPhase, pullRequestSources } from '@mastra/factory/boards';
import { toBoardSource } from '@mastra/factory/boards/project-boards';
import type { FactoryIntegration } from '@mastra/factory/integrations/base';
import type { WorkItemsStorage } from '@mastra/factory/storage/domains/work-items/base';

type VersionControl = NonNullable<FactoryIntegration['versionControl']>;
type Card = NonNullable<Awaited<ReturnType<WorkItemsStorage['get']>>>;
type Project = { name: string; github?: string };
export type OpenPullRequest = {
  repositoryId: number;
  number: number;
  url: string;
  title: string;
  draft: boolean;
  author: string | null;
  headBranch: string;
  headSha: string;
  baseBranch: string;
  createdAt: string;
  updatedAt: string;
};
export type ReviewOptions = {
  /** Makes the pull request's newest commit available to the reviewer's copy. */
  lend: (project: string, pull: OpenPullRequest) => Promise<void>;
  /** The project a chat works on. */
  projectOf: (sessionId: string) => Promise<Project | undefined>;
  /** The open pull request of exactly this branch of this repository. */
  find: (github: string, branch: string) => Promise<OpenPullRequest | undefined>;
  /** For tests: the wait between tries. */
  wait?: number;
};

/** After this many reviews that ask for changes, the card waits for the owner. A move by the owner starts the count again. */
export const MOST_REVIEWS = 3;
const TRIES = 3;
/** Mastra hands at most this much of a review to the builder. */
const LONGEST = 19_000;

/** The open pull request from exactly this branch, out of GitHub's list. One from a fork does not count. */
export function pickOpen(rows: Record<string, any>[], branch: string): OpenPullRequest | undefined {
  const raw = rows.find(({ state, head, base }) => state === 'open' && head.ref === branch && head.repo?.id === base.repo.id);
  return raw && {
    repositoryId: raw.base.repo.id,
    number: raw.number,
    url: raw.html_url,
    title: raw.title,
    draft: Boolean(raw.draft),
    author: raw.user?.login ?? null,
    headBranch: raw.head.ref,
    headSha: raw.head.sha,
    baseBranch: raw.base.ref,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

/** How often a review asked for changes since a person last moved the card. */
function sentBack(card: Card, phase: string) {
  const counts = card.metadata?.outcomeCounts as Record<string, Record<string, number>> | undefined;
  return counts?.[phase]?.['request-changes'] ?? 0;
}

const refusal = (code: 'forbidden' | 'invalid_transition', reason: string) =>
  ({ status: 'rejected', code, reason, transitionId: crypto.randomUUID() }) as FactoryTransitionResult;

export class ReviewBoardEngine extends DispatcherBoardEngine {
  readonly #options: ReviewOptions;
  readonly #cards: WorkItemsStorage;
  readonly #boards: FactoryBoardEngineContext['boards'];
  readonly #runs: FactoryBoardEngineContext['runs'];
  #retrying = false;

  constructor(context: FactoryBoardEngineContext, options: ReviewOptions) {
    super(context);
    this.#options = options;
    // Mastra passes its whole card storage and names only a part of it in the type.
    this.#cards = context.workItems as WorkItemsStorage;
    this.#boards = context.boards;
    this.#runs = context.runs;
  }

  override async requestMove(request: FactoryTransitionRequest): Promise<FactoryTransitionResult> {
    const boards = await toBoardSource(this.#boards).load(request);
    const review = pullRequestReviewPhase(boards.get(request.toBoard ?? request.board));
    const card = review && (await this.#cards.get({ orgId: request.orgId, id: request.workItemId }));
    if (!card || card.externalSource?.type === 'pull-request') return super.requestMove(request);
    if (request.stage === review) {
      const ready = await this.#withPullRequest(request, card);
      if (typeof ready !== 'string') return super.requestMove(ready);
      // Mastra itself refuses a card that never had a pull request. One from an earlier round must not be reviewed as it was then.
      return pullRequestSources(card).length ? refusal('invalid_transition', ready) : super.requestMove(request);
    }
    if (request.actor.type === 'agent' && card.stages[0] === review && sentBack(card, review) >= MOST_REVIEWS) {
      return refusal('forbidden', `${MOST_REVIEWS} reviews asked for changes. The card waits in Review until the owner has read the findings and moves it.`);
    }
    return super.requestMove(request);
  }

  /**
   * Tries again for cards whose agent asked for Review but which did not get there, for example because
   * GitHub was away or the server restarted. The board itself offers no such move without a pull request.
   */
  async retry() {
    if (this.#retrying) return;
    this.#retrying = true;
    try {
      for (const binding of await this.#cards.listActiveRunBindings()) {
        try {
          const card = await this.#cards.get({ orgId: binding.orgId, id: binding.workItemId });
          if (!card || !(await this.#waits(card, binding.id))) continue;
          if (await this.runEnded(binding, this)) console.log(`[review] ${card.title}: went to Review on a later try.`);
        } catch (error) {
          console.warn(`[review] A later try failed. ${error instanceof Error ? error.message : error}`);
        }
      }
    } finally {
      this.#retrying = false;
    }
  }

  /**
   * The commit that the reviewer approved, when the card with this pull request waits in Review as approved
   * and nobody works on it. A builder can give a verdict too, so only the last one before the reviewer's run
   * reported counts, and only for the commit that the reviewer's copy was given.
   */
  async approved(externalId: string, verdicts: Verdict[]) {
    const card = await this.#cards.getBySource({ integrationId: 'github', type: 'pull-request', externalId });
    const stage = card?.stages[0];
    if (!card?.board || !stage || !this.#runs) return undefined;
    const { orgId, factoryProjectId, id: workItemId } = card;
    const board = (await toBoardSource(this.#boards).load(card)).get(card.board);
    const records = card.metadata?.outcomeRecords as Record<string, { outcome?: string; at?: string }> | undefined;
    const record = records?.[stage];
    if (!board || pullRequestReviewPhase(board) !== stage || record?.outcome !== 'approve') return undefined;
    const entered = Date.parse(card.stageHistory.filter(one => one.stage === stage).at(-1)?.enteredAt ?? '');
    const reported = Date.parse(record.at ?? '');
    const verdict = verdicts.filter(({ at }) => Date.parse(at) <= reported).at(-1);
    if (verdict?.state !== 'approved' || !(Date.parse(verdict.at) >= entered)) return undefined;
    if (verdicts.some(({ state, at }) => state === 'changes-requested' && !(Date.parse(at) <= reported))) return undefined;
    if (!verdict.commitId || verdict.commitId !== card.metadata?.pullRequestHeadSha) return undefined;
    return (await this.#runs.inFlight({ orgId, factoryProjectId, workItemId })) ? undefined : verdict.commitId;
  }

  /** Whether this chat's report "review" still waits, nobody works on the card, and its pull request is open. */
  async #waits(card: Card, bindingId: string) {
    const said = card.metadata?.phaseOutcome as { phase?: string; to?: string; at?: string; bindingId?: string } | undefined;
    const stage = card.stages[0];
    if (said?.bindingId !== bindingId || said.phase !== stage || !said.at) return false;
    // A card that came back to this phase after the report was moved on purpose.
    const entered = card.stageHistory.filter(entry => entry.stage === stage).at(-1)?.enteredAt;
    if (!entered || Date.parse(entered) >= Date.parse(said.at)) return false;
    const board = card.board && (await toBoardSource(this.#boards).load(card)).get(card.board);
    if (!board || said.to !== pullRequestReviewPhase(board)) return false;
    const { orgId, factoryProjectId, id: workItemId } = card;
    if (!this.#runs || (await this.#runs.inFlight({ orgId, factoryProjectId, workItemId }))) return false;
    return Boolean(await this.#find(card));
  }

  /** The request, after the card's pull request was attached with its newest commit. Otherwise the reason why not. */
  async #withPullRequest(request: FactoryTransitionRequest, card: Card): Promise<FactoryTransitionRequest | string> {
    for (let attempt = 1; ; attempt++) {
      try {
        const found = await this.#find(card);
        if (!found) return 'The card has no open pull request.';
        const { name, pull } = found;
        await this.#options.lend(name, pull);
        const revision = await this.#attach(card, pull);
        return {
          ...request,
          // Attaching changes the card's revision. A card that someone else changed meanwhile still counts as changed.
          expectedRevision: request.expectedRevision === card.revision ? revision : request.expectedRevision,
          // Mastra repeats its first answer to a request it knows, also a refusal from before the pull request was there.
          ingress: { ...request.ingress, identity: `${request.ingress.identity}:pull-request-${pull.number}` },
        };
      } catch (error) {
        if (attempt === TRIES) {
          const reason = `The pull request could not be attached. ${error instanceof Error ? error.message : error}`;
          console.warn(`[review] ${card.title}: ${reason}`);
          return reason;
        }
        await new Promise(done => setTimeout(done, this.#options.wait ?? 2_000));
        card = (await this.#cards.get({ orgId: card.orgId, id: card.id })) ?? card;
      }
    }
  }

  /** The open pull request from a branch that this card's own chats work on. Another branch or a fork never counts. */
  async #find(card: Card) {
    const seen = new Set<string>();
    for (const { sessionId, branch } of Object.values(card.sessions)) {
      const project = await this.#options.projectOf(sessionId);
      if (!project?.github || !branch || seen.has(`${project.github} ${branch}`)) continue;
      seen.add(`${project.github} ${branch}`);
      const pull = await this.#options.find(project.github, branch);
      if (pull) return { name: project.name, pull };
    }
    return undefined;
  }

  /** Writes what a GitHub App's "pull request opened" and "new commits" events would have written. */
  async #attach(card: Card, pull: OpenPullRequest) {
    const facts = {
      openPullRequestNumber: pull.number,
      pullRequestHeadSha: pull.headSha.toLowerCase(),
      pullRequestHeadAt: Date.parse(pull.updatedAt),
    };
    const result = await this.#cards.attachSource({
      orgId: card.orgId,
      id: card.id,
      source: {
        integrationId: 'github',
        type: 'pull-request',
        externalId: `github:${pull.repositoryId}:pull-request:${pull.number}`,
        url: pull.url,
      },
      metadata: {
        githubRepositoryId: pull.repositoryId,
        githubPullRequestNumber: pull.number,
        title: pull.title,
        state: 'open',
        draft: pull.draft,
        merged: false,
        headBranch: pull.headBranch,
        baseBranch: pull.baseBranch,
        author: pull.author,
        sourceCreatedAt: pull.createdAt,
      },
      cardMetadata: metadata => ({ ...metadata, ...facts }),
      expectedRevision: card.revision,
    });
    if (!result) throw new Error('The card is gone.');
    const { metadata, revision } = result.item;
    if (metadata?.openPullRequestNumber === pull.number && metadata.pullRequestHeadSha === facts.pullRequestHeadSha) return revision;
    // It was attached before: record the new commits.
    const updated = await this.#cards.update({
      orgId: card.orgId,
      id: card.id,
      userId: 'factory-rule-dispatcher',
      patch: { metadata: facts },
      expectedRevision: revision,
    });
    if (!updated) throw new Error('The card is gone.');
    return updated.item.revision;
  }
}

type Review = Awaited<ReturnType<VersionControl['createReview']>>;
type PullRequest = { sourceId: string; pullRequestId: string };

export type Verdict = { state: string; commitId: string | null; at: string };

/** Reviews by this server's agents. They are kept in the data folder and never sent to GitHub. */
export class LocalReviews {
  readonly #data: string;

  constructor(data: string) {
    this.#data = data;
  }

  #file({ sourceId, pullRequestId }: PullRequest) {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(sourceId) || !/^[1-9]\d{0,9}$/.test(pullRequestId)) throw new Error('Unknown pull request.');
    return join(this.#data, 'reviews', `${sourceId.replace('/', '__')}-${pullRequestId}.json`);
  }

  list(pullRequest: PullRequest): Review[] {
    const file = this.#file(pullRequest);
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
  }

  /** Each pull request that was approved here at some time, with all its verdicts, oldest first. */
  approved() {
    const folder = join(this.#data, 'reviews');
    return (existsSync(folder) ? readdirSync(folder) : []).flatMap(file => {
      const [, owner, repository, pullRequestId] = /^([A-Za-z0-9-]+)__([A-Za-z0-9._-]+)-([1-9]\d*)\.json$/.exec(file) ?? [];
      if (!owner || !repository || !pullRequestId) return [];
      const sourceId = `${owner}/${repository}`;
      const verdicts = this.list({ sourceId, pullRequestId })
        .filter(({ state }) => state !== 'commented')
        .map(({ state, commitId, submittedAt }): Verdict => ({ state, commitId, at: submittedAt ?? '' }));
      return verdicts.some(({ state }) => state === 'approved') ? [{ sourceId, pullRequestId, verdicts }] : [];
    });
  }

  /** `details` is what Mastra keeps on the card and gives to the builder. */
  create(input: Parameters<VersionControl['createReview']>[0]): Review & { details?: string } {
    if (!input.event) throw new Error('Give the review with its verdict: approve, request-changes or comment.');
    const before = this.list(input);
    const states = { approve: 'approved', 'request-changes': 'changes-requested', comment: 'commented' } as const;
    const review: Review = {
      id: `this-mac-${before.length + 1}`,
      url: null,
      author: 'factory-review (this Mac)',
      body: input.body ?? null,
      state: states[input.event],
      commitId: input.commitId ?? null,
      submittedAt: new Date().toISOString(),
    };
    mkdirSync(join(this.#data, 'reviews'), { recursive: true });
    writeFileSync(this.#file(input), JSON.stringify([...before, review], null, 2), { mode: 0o600 });
    const body = input.body?.trim();
    return body ? { ...review, details: body.length > LONGEST ? `${body.slice(0, LONGEST)}…` : body } : review;
  }
}
