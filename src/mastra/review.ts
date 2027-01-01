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
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { DispatcherBoardEngine } from '@mastra/factory';
import type { FactoryBoardEngineContext, FactoryTransitionRequest, FactoryTransitionResult } from '@mastra/factory';
import {
  CHANGE_REQUEST_AUTHOR_METADATA_KEY, isOpenPullRequestSource, pullRequestReviewPhase, pullRequestSourceNumber,
  pullRequestSources, reviewedPullRequest, sourceExternalId,
} from '@mastra/factory/boards';
import { OUTCOME_RECORDS_METADATA_KEY, reportedPhaseOutcome, storedOutcomeRecords } from '@mastra/factory/boards/phase-outcomes';
import { applyPhaseOutcome } from '@mastra/factory/rules/phase-outcome-move';
import { isRunBearingDecision } from '@mastra/factory/rules/run-bearing';
import { REPOSITORY_CHOICE_KEY } from '@mastra/factory/session/work-item-repository';
import { toBoardSource } from '@mastra/factory/boards/project-boards';
import type { FactoryIntegration } from '@mastra/factory/integrations/base';
import type { WorkItemsStorage } from '@mastra/factory/storage/domains/work-items/base';

type VersionControl = NonNullable<FactoryIntegration['versionControl']>;
type Card = NonNullable<Awaited<ReturnType<WorkItemsStorage['get']>>>;
type Project = { name: string; choice?: string; github?: string; base: string; branch: string; changeRequestId?: string | null };
type Match = { name: string; choice?: string; pull: OpenPullRequest };
type Binding = Awaited<ReturnType<WorkItemsStorage['listActiveRunBindings']>>[number];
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
  /** Repositories this chat can have published to for this card. */
  projectsOf: (sessionId: string, card: Card) => Promise<Project[]>;
  /** The open pull request of exactly this branch of this repository. */
  find: (github: string, branch: string, base: string) => Promise<OpenPullRequest | undefined>;
  /** True only if GitHub confirms the previous PR was closed without merging. */
  closed: (github: string, number: number, replacement: OpenPullRequest) => Promise<boolean>;
  /** For tests: the wait between tries. */
  wait?: number;
};

/** After this many reviews that ask for changes, the card waits for the owner. A move by the owner starts the count again. */
export const MOST_REVIEWS = 3;
const TRIES = 3;
const RETRY_WORKERS = 3;
/** Mastra hands at most this much of a review to the builder. */
const LONGEST = 19_000;
const pullId = (pull: OpenPullRequest) => `github:${pull.repositoryId}:pull-request:${pull.number}`;

/** A bare PR number carries no repository identity. */
export function selectedSources(card: Card) {
  const pointer = card.metadata?.openPullRequestNumber;
  return typeof pointer === 'number' ? pullRequestSources(card).filter(source => pullRequestSourceNumber(source) === pointer) : [];
}

/** The open pull request from exactly this branch, out of GitHub's list. One from a fork does not count. */
export function pickOpen(rows: Record<string, any>[], branch: string, target: string): OpenPullRequest | undefined {
  const matches = rows.filter(({ state, head, base }) =>
    state === 'open' && head.ref === branch && base.ref === target && head.repo?.id === base.repo.id);
  if (matches.length !== 1) return undefined;
  const raw = matches[0];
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

// A report may share the timestamp of entry. If the *previous* visit to that
// same stage also ended at this instant, the stamp cannot distinguish the visits.
// Respect the intervening move and wait for a new report.
function tiedWithPreviousVisit(card: Card, phase: string, at: string) {
  return card.stageHistory.some(entry =>
    entry.stage === phase && entry.exitedAt !== undefined && Date.parse(entry.exitedAt) === Date.parse(at));
}

const refusal = (code: 'forbidden' | 'invalid_transition' | 'stale' | 'card_busy', reason: string) =>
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
      const phase = card.stages[0];
      const report = request.actor.type === 'agent' && reportedPhaseOutcome(card, phase);
      if (report && tiedWithPreviousVisit(card, phase, report.at)) {
        return refusal('invalid_transition', 'The card left and returned in the millisecond of this report. A new report is needed.');
      }
      return this.#enterReview(request, card);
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
      // A slow GitHub request on one card must not hold up all the others.
      const pending = (await this.#cards.listActiveRunBindings()).values();
      const worker = async () => {
        for (const binding of pending) {
          try {
            await this.#recover(binding);
          } catch (error) {
            console.warn(`[review] A later try failed. ${error instanceof Error ? error.message : error}`);
          }
        }
      };
      await Promise.all(Array.from({ length: RETRY_WORKERS }, worker));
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
    const source = { integrationId: 'github', type: 'pull-request', externalId } as const;
    const card = await this.#cards.getBySource(source);
    const stage = card?.stages[0];
    if (!card?.board || !stage || !this.#runs) return undefined;
    const { orgId, factoryProjectId, id: workItemId } = card;
    const board = (await toBoardSource(this.#boards).load(card)).get(card.board);
    const record = storedOutcomeRecords(card.metadata)[stage];
    if (!board || pullRequestReviewPhase(board) !== stage || record?.outcome !== 'approve' || !record.at) return undefined;
    // Multiple PRs can share both a card and a commit. Only the selected PR was reviewed.
    const selected = reviewedPullRequest(card);
    if (selected ? sourceExternalId(selected) !== externalId : card.externalSource?.externalId !== externalId) return undefined;
    const number = Number(externalId.split(':').at(-1));
    if (card.metadata?.openPullRequestNumber != null && card.metadata.openPullRequestNumber !== number) return undefined;
    if (record.changeRequestNumber !== undefined && record.changeRequestNumber !== number) return undefined;
    if (tiedWithPreviousVisit(card, stage, record.at)) return undefined;
    const entered = Date.parse(card.stageHistory.filter(one => one.stage === stage).at(-1)?.enteredAt ?? '');
    const reported = Date.parse(record.at);
    const verdict = verdicts.filter(({ at }) => Date.parse(at) <= reported).at(-1);
    if (verdict?.state !== 'approved' || !(Date.parse(verdict.at) >= entered)) return undefined;
    if (verdicts.some(({ state, at }) => state === 'changes-requested' && !(Date.parse(at) <= reported))) return undefined;
    const commit = verdict.commitId?.toLowerCase();
    if (!commit || commit !== String(card.metadata?.pullRequestHeadSha).toLowerCase()) return undefined;
    if (record.headSha && record.headSha.toLowerCase() !== commit) return undefined;
    if (await this.#runs.inFlight({ orgId, factoryProjectId, workItemId })) return undefined;
    const current = await this.#cards.getBySource(source);
    return current?.id === card.id && current.revision === card.revision ? commit : undefined;
  }

  async #recover(binding: Binding) {
    const { orgId, factoryProjectId, workItemId } = binding;
    const card = await this.#cards.get({ orgId, id: workItemId });
    if (!this.#runs || !card?.board || card.externalSource?.type === 'pull-request' || card.stages.length !== 1) return;
    const phase = card.stages[0];
    // Use Mastra's current-visit check, including reports in the millisecond of entry.
    const said = reportedPhaseOutcome(card, phase);
    if (!said || said.source !== 'reported' || said.bindingId !== binding.id || said.to === phase) return;
    if (tiedWithPreviousVisit(card, phase, said.at)) return;
    const board = (await toBoardSource(this.#boards).load(card)).get(card.board);
    if (!board || said.to !== pullRequestReviewPhase(board)) return;
    const scope = { orgId, factoryProjectId, workItemId };
    if (await this.#runs.inFlight(scope)) return;
    const match = await this.#find(card);
    if (!match || await this.#runs.inFlight(scope)) return;

    // Recheck the binding and phase after I/O. Only this revision can use the lookup.
    const moved = await applyPhaseOutcome({
      storage: this.#cards,
      boards: this.#boards,
      boardEngine: {
        requestMove: async request => {
          if (request.expectedRevision !== card.revision || request.stage !== said.to) {
            return refusal('invalid_transition', 'The card changed while its pull request was being checked.');
          }
          return this.#enterReview(request, card, match);
        },
      },
    }, binding, { phase });
    if (moved) console.log(`[review] ${card.title}: went to Review on a later try.`);
  }

  async #enterReview(request: FactoryTransitionRequest, card: Card, match?: Match) {
    // Attachment is a write. Honor the completed transition before any lookup
    // can replace the commit that the already-running reviewer was given.
    for (const source of pullRequestSources(card)) {
      const number = pullRequestSourceNumber(source);
      if (number === undefined) continue;
      const replay = await this.#cards.getTransitionResultByIngress(request.orgId, request.factoryProjectId,
        `${request.ingress.identity}:pull-request-${number}`);
      if (replay) return replay as unknown as FactoryTransitionResult;
    }
    if (request.expectedRevision !== card.revision) return refusal('stale', 'The card changed before its pull request could be attached.');
    // An ordinary move to the current stage is a no-op. An explicit rerun
    // starts a reviewer, so it needs the same fresh PR lookup as first entry.
    if (card.stages.includes(request.stage) && !request.reenter) return super.requestMove(request);
    const ready = await this.#withPullRequest(request, card, match);
    if (typeof ready !== 'string') return 'status' in ready ? ready : super.requestMove(ready);
    // Mastra itself refuses a card that never had a pull request. Never reuse an old attachment.
    return pullRequestSources(card).length || typeof card.metadata?.openPullRequestNumber === 'number'
      ? refusal('invalid_transition', ready) : super.requestMove(request);
  }

  /** The request, after the card's pull request was attached with its newest commit. Otherwise the reason why not. */
  async #withPullRequest(request: FactoryTransitionRequest, card: Card, match?: Match): Promise<FactoryTransitionRequest | FactoryTransitionResult | string> {
    const rerun = request.reenter && card.stages.includes(request.stage);
    for (let attempt = 1; ; attempt++) {
      try {
        const found = match ?? await this.#find(card);
        if (!found) {
          // A just-opened PR may take a moment to appear. A manual move should answer immediately.
          if (request.actor.type !== 'agent' || attempt === TRIES) return 'The card has no open pull request.';
          throw new Error('Waiting for the open pull request to appear.');
        }
        const { name, pull } = found;
        // Mastra checks for busy cards when it commits the move. Check before
        // lending, too, so a refused rerun cannot move a current reviewer's ref.
        if (rerun) {
          const pending = await this.#cards.listDeferredDecisions(card.orgId, card.factoryProjectId, {
            statuses: ['pending', 'retry', 'leased'], workItemId: card.id,
          });
          if (pending.some(({ decision }) => isRunBearingDecision(decision)) || await this.#runs?.inFlight(request)) {
            return refusal('card_busy', 'Wait for the current review to finish before starting another.');
          }
        }
        const current = await this.#cards.get({ orgId: card.orgId, id: card.id });
        if (current?.revision !== card.revision) return 'The card changed while looking for the pull request.';
        await this.#options.lend(name, pull);
        const revision = await this.#attach(card, found, rerun);
        return {
          ...request,
          // Attaching changes the card's revision. A card that someone else changed meanwhile still counts as changed.
          expectedRevision: request.expectedRevision === card.revision ? revision : request.expectedRevision,
          // Mastra repeats its first answer to a request it knows, also a refusal from before the pull request was there.
          ingress: { ...request.ingress, identity: `${request.ingress.identity}:pull-request-${pull.number}` },
        };
      } catch (error) {
        if (match || attempt === TRIES) {
          const reason = `The pull request could not be attached. ${error instanceof Error ? error.message : error}`;
          console.warn(`[review] ${card.title}: ${reason}`);
          return reason;
        }
        await new Promise(done => setTimeout(done, this.#options.wait ?? 2_000));
        const current = await this.#cards.get({ orgId: card.orgId, id: card.id });
        if (current?.revision !== card.revision) return 'The card changed while waiting for the pull request.';
      }
    }
  }

  /** The open pull request from a branch that this card's own chats work on. Another branch or a fork never counts. */
  async #find(card: Card) {
    const pointer = card.metadata?.openPullRequestNumber;
    const linked = selectedSources(card);
    if (linked.length > 1) return undefined;
    const selected = typeof pointer === 'number' && (!linked[0] || isOpenPullRequestSource(linked[0]));
    const author = card.metadata?.[CHANGE_REQUEST_AUTHOR_METADATA_KEY];
    const seen = new Set<string>();
    let match: Match | undefined;
    for (const [role, { sessionId, branch }] of Object.entries(card.sessions)) {
      if (!branch) continue;
      if (!selected && typeof author === 'string' && author && role !== author) continue;
      if (selected && linked[0]?.metadata?.headBranch && linked[0].metadata.headBranch !== branch) continue;
      for (const project of await this.#options.projectsOf(sessionId, card)) {
        if (!project.github || !project.base || project.branch !== branch) continue;
        const key = `${project.github} ${branch} ${project.base} ${project.changeRequestId ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const pull = await this.#options.find(project.github, branch, project.base);
        if (!pull) continue;
        const recorded = project.changeRequestId;
        if ((!selected || !linked[0]) && recorded && recorded !== String(pull.number)) continue;
        if (selected) {
          if (linked[0] && sourceExternalId(linked[0]) !== `github:${pull.repositoryId}:pull-request:${pointer}`) continue;
          // Without webhooks a closed PR stays open on the card. A branch match alone
          // cannot displace the owner's choice. Check the publisher's record and GitHub.
          if (pull.number !== pointer && (!linked[0] || recorded !== String(pull.number) ||
            !(await this.#options.closed(project.github, pointer, pull)))) continue;
        }
        if (match && pullId(match.pull) !== pullId(pull)) return undefined;
        match = { name: project.name, choice: project.choice, pull };
      }
    }
    return match;
  }

  /** Writes what a GitHub App's "pull request opened" and "new commits" events would have written. */
  async #attach(card: Card, { pull, choice }: Match, rerun = false) {
    // Reentry does not start a new stage-history interval. An earlier verdict
    // (even one inferred from the new GitHub head) cannot approve this run.
    const records = rerun ? storedOutcomeRecords(card.metadata) : {};
    const reset = records[card.stages[0]] !== undefined;
    if (reset) delete records[card.stages[0]];
    const facts = {
      ...(reset ? { [OUTCOME_RECORDS_METADATA_KEY]: records } : {}),
      // Same fields Mastra writes on a source-control tool push. The reviewer
      // starts in this repository and the original builder can still resume.
      ...(choice ? { repository: choice, [REPOSITORY_CHOICE_KEY]: { slug: choice } } : {}),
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
        externalId: pullId(pull),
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
    // An already attached source returns the latest card without testing expectedRevision.
    if (!result.attached && revision !== card.revision) throw new Error('The card changed while attaching the pull request.');
    if ((!reset || result.attached) && metadata?.openPullRequestNumber === pull.number && metadata.pullRequestHeadSha === facts.pullRequestHeadSha &&
        (!choice || metadata.repository === choice)) return revision;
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
    if (!existsSync(file)) return [];
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(saved) || !saved.every(row => row &&
      ['approved', 'changes-requested', 'commented'].includes(row.state) &&
      typeof row.submittedAt === 'string' && Number.isFinite(Date.parse(row.submittedAt)) &&
      (row.commitId === null || typeof row.commitId === 'string'))) {
      throw new Error('Invalid review history.');
    }
    return saved;
  }

  verdicts(pullRequest: PullRequest): Verdict[] {
    return this.list(pullRequest)
      .filter(({ state }) => state !== 'commented')
      .map(({ state, commitId, submittedAt }) => ({ state, commitId, at: submittedAt ?? '' }));
  }

  /** Each pull request that was approved here at some time, with all its verdicts, oldest first. */
  approved() {
    const folder = join(this.#data, 'reviews');
    return (existsSync(folder) ? readdirSync(folder) : []).flatMap(file => {
      const [, owner, repository, pullRequestId] = /^([A-Za-z0-9-]+)__([A-Za-z0-9._-]+)-([1-9]\d*)\.json$/.exec(file) ?? [];
      if (!owner || !repository || !pullRequestId) return [];
      const sourceId = `${owner}/${repository}`;
      try {
        const verdicts = this.verdicts({ sourceId, pullRequestId });
        return verdicts.some(({ state }) => state === 'approved') ? [{ sourceId, pullRequestId, verdicts }] : [];
      } catch {
        console.warn(`[review] Cannot read reviews/${file}. This pull request will wait until the file is repaired.`);
        return [];
      }
    });
  }

  /** Adds the second reviewer's findings where later reviewers and builders see them. A comment is no verdict. */
  note(input: PullRequest, commitId: string, author: string, body: string) {
    const before = this.list(input);
    if (before.some(one => one.author === author && one.commitId === commitId)) return;
    this.#add(input, { id: `this-mac-${before.length + 1}`, url: null, author, body, state: 'commented', commitId, submittedAt: new Date().toISOString() });
  }

  /** Handoff notes are visible locally and carry no approval. */
  comments(input: PullRequest) {
    return this.list(input).filter(review => review.state === 'commented' && review.author === 'factory-handoff (this Mac)').map(review => ({
      id: review.id, url: '', author: review.author, body: review.body ?? '', createdAt: review.submittedAt!, updatedAt: review.submittedAt!,
    }));
  }

  comment(input: PullRequest & { body: string }) {
    this.#add(input, { id: `this-mac-${this.list(input).length + 1}`, url: null, author: 'factory-handoff (this Mac)',
      body: input.body, state: 'commented', commitId: null, submittedAt: new Date().toISOString() });
    return this.comments(input).at(-1)!;
  }

  #add(input: PullRequest, review: Review) {
    mkdirSync(join(this.#data, 'reviews'), { recursive: true });
    const file = this.#file(input);
    const temp = `${file}.new`;
    try {
      writeFileSync(temp, JSON.stringify([...this.list(input), review], null, 2), { mode: 0o600 });
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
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
      commitId: input.commitId?.toLowerCase() ?? null,
      submittedAt: new Date().toISOString(),
    };
    this.#add(input, review);
    const body = input.body?.trim();
    return body ? { ...review, details: body.length > LONGEST ? `${body.slice(0, LONGEST)}…` : body } : review;
  }
}
