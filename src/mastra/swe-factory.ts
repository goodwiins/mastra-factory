/**
 * Connects this server to the owner's project folders on this Mac.
 *
 * Each factory gets its own projects as repositories. The SWE Factory engine that worked on them
 * before is retired. Its old jobs stay as cards, and nothing here reads the engine any more.
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { FactoryBoardEngineContext } from '@mastra/factory';
import type { FactoryIntegration, IntegrationContext } from '@mastra/factory/integrations/base';
import { resolveSessionRepositories } from '@mastra/factory/session/environment-repositories';
import { resolveWorkItemRepository } from '@mastra/factory/session/work-item-repository';
import type { Card } from '@mastra/factory/storage/domains/work-items/base';

import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { closedForReplacement, openPullRequest, ownerLogin, pullRequest, pullRequestReads } from './github.js';
import { Publisher, type PublicationTarget } from './publish.js';
import { lendCommit, localCloneUrl, mirror } from './locked-sandbox.js';
import { codex } from './codex.js';
import { changeOf, markReady, mergeFacts, squashMerge } from './github-merge.js';
import { Merger, mergeMode, mergeSetting } from './merge.js';
import { LocalReviews, ReviewBoardEngine, selectedSources } from './review.js';
import type { CopyUse } from './copy-use.js';
import { copiesWithCheckouts, sweep } from './worktree.js';
import { report, ReviewOff, SecondReviews, type Reader } from './second.js';

type VersionControl = NonNullable<FactoryIntegration['versionControl']>;
type CreatePullRequest = Parameters<VersionControl['createPullRequest']>[0] & { publicationTarget?: PublicationTarget };
type Scope = { orgId: string; userId: string; factoryProjectId: string };
export type Profile = { name: string; path: string; base: string; github?: string };
/** `linear` names the Linear project whose new issues come to this factory. */
export type Group = { name: string; projects: string[]; linear?: string };
type Source = { id: string; name: string; type: string };
/** Kept in factories.json, so the owner can rename a factory or change its Linear project. */
type Saved = Record<string, { id: string; linear?: boolean }>;
type Place = Scope & { group: Group };
/** The board with the retired engine's jobs. */
const OLD_JOBS = 'jobs';
const EVERY = 15_000;
/** How often cards that wait for Review are tried again, and approved pull requests are looked at. */
const RETRY = 120_000;
/** How long to wait before Linear is asked again for a project it did not have. */
const AGAIN = 10 * 60_000;
/** How often the copies of deleted sessions are looked for. */
const SWEEP = 60 * 60_000;

const refuse = async (): Promise<never> => {
  throw new Error('This server opens draft pull requests only, after the owner allowed it. The owner does everything else on GitHub.');
};

export class SweFactory implements FactoryIntegration {
  readonly id = 'swe-factory';
  readonly #data: string;
  readonly #folders: Profile[];
  readonly #groups: Group[];
  readonly #linear?: (owner: { orgId: string; userId: string }) => Promise<Source[]>;
  #context?: IntegrationContext;
  #places?: Place[];
  #problem = '';
  readonly #connected?: (owner: { orgId: string; userId: string }) => Promise<void>;
  #issues?: ReadonlySet<string>;
  /** The Linear projects that were not found, by name, and when Linear was asked. */
  readonly #missing = new Map<string, number>();
  readonly #publisher: Publisher;
  readonly #reviews: LocalReviews;
  readonly #second: SecondReviews;

  constructor(options: {
    data: string;
    /** One factory each, the first being the one that already existed. Other projects get their own. */
    factories?: Group[];
    /** The projects: one folder on this Mac each. */
    folders?: Profile[];
    /** The Linear projects this server can read. */
    linear?: (owner: { orgId: string; userId: string }) => Promise<Source[]>;
    /** Called once the owner's account exists. */
    connected?: (owner: { orgId: string; userId: string }) => Promise<void>;
    /** For tests: a made-up GitHub. */
    publisher?: Publisher;
    /** For tests: a made-up second reviewer. */
    reader?: Reader;
  }) {
    this.#publisher = options.publisher ?? new Publisher({ data: options.data });
    this.#reviews = new LocalReviews(options.data);
    this.#second = new SecondReviews(options.data, options.reader ?? (one => this.#readWithCodex(one)));
    this.#connected = options.connected;
    this.#data = options.data;
    this.#groups = options.factories ?? [];
    this.#folders = options.folders ?? [];
    this.#linear = options.linear;
  }

  /** Linear issues that already have a card from the retired engine. Refuses to guess before the first successful read. */
  issues() {
    if (!this.#issues) throw new Error('The cards have not been read yet.');
    return this.#issues;
  }

  routes(context: IntegrationContext) {
    this.#context = context;
    return [];
  }

  diagnostics() {
    return { connected: Boolean(this.#places) && !this.#problem };
  }

  reviewStatus() {
    return this.#second.status();
  }

  get #control() {
    if (!this.#context) throw new Error('The server is not ready.');
    return this.#context.storage.sourceControl;
  }

  /** Repositories are folders on this Mac. Sessions clone them into their own folder. */
  readonly versionControl: VersionControl = {
    initialize: () => {},
    registerInstallation: ({ orgId, userId, installation }) =>
      this.#control.installations.upsert({ orgId, connectedByUserId: userId, ...installation }),
    registerRepositories: ({ orgId, installationId, repositories }) =>
      Promise.all(
        repositories.map(repository =>
          this.#control.repositories.upsert({ orgId, input: { installationId, ...repository } }),
        ),
      ),
    getRepositoryTarget: async ({ orgId, repositoryId }) => {
      const repository = await this.#control.repositories.get({ orgId, id: repositoryId });
      const github = this.projects().find(({ name }) => name === repository?.externalId)?.github;
      if (!github) throw new Error('This project has no GitHub repository.');
      // Mastra insists on a token. This one opens nothing: reads go through the owner's `gh`.
      return { connection: { type: 'oauth', accessToken: 'local' }, sourceId: github };
    },
    getRepositoryAccess: async ({ orgId, repositoryId }) => {
      const repository = await this.#control.repositories.get({ orgId, id: repositoryId });
      const profile = this.projects().find(({ name }) => name === repository?.externalId);
      if (!profile) throw new Error('This server no longer has this project.');
      // Mastra insists on a token. This one opens nothing: the address leads to a local folder.
      return { cloneUrl: localCloneUrl(profile.name), authorization: { scheme: 'bearer', token: 'local' } };
    },
    ...pullRequestReads,
    listPullRequests: async input => {
      const page = await pullRequestReads.listPullRequests(input);
      return { ...page, pullRequests: page.pullRequests.map(pull => this.#localHead(input.sourceId, pull)) };
    },
    getPullRequest: async input => {
      const pull = await pullRequestReads.getPullRequest(input);
      return pull && this.#localHead(input.sourceId, pull);
    },
    // Publishes the one commit the owner allowed through `pull_request_ask_owner`, as a draft. Anything else is refused.
    createPullRequest: async ({ sourceId, title, body, baseBranch, headBranch, publicationTarget }: CreatePullRequest) =>
      pullRequest(await this.#publisher.publish({ github: sourceId, branch: headBranch, base: baseBranch, title, body,
        target: publicationTarget }), this.projects().find(project => project.github === sourceId)?.name),
    updatePullRequest: refuse,
    closePullRequest: refuse,
    mergePullRequest: refuse,
    // Handoff summaries stay here with the review; this does not authorize a GitHub write.
    createComment: async input => this.#reviews.comment(input),
    listComments: async input => {
      const page = await pullRequestReads.listComments(input);
      return input.cursor ? page : { ...page, comments: [...page.comments, ...this.#reviews.comments(input)] };
    },
    updateComment: refuse,
    deleteComment: refuse,
    getReview: refuse,
    // A review stays on this Mac. On GitHub nobody can approve or refuse their own pull request, and these are the owner's.
    createReview: async input => {
      // An approval counts for a merge only after a second reviewer read the same commit. The reviewer here gets its findings first.
      if (input.event === 'approve' && input.commitId && mergeMode(this.#data) !== 'off') {
        await this.#second.beforeApproval(input.sourceId, input.pullRequestId, input.commitId.toLowerCase(), () => mergeMode(this.#data) !== 'off');
      }
      return this.#reviews.create(input);
    },
    listReviews: async input => {
      const page = await pullRequestReads.listReviews(input);
      return input.cursor ? page : { ...page, reviews: [...page.reviews, ...this.#reviews.list(input)] };
    },
    // `gh` opens the agents' pull requests as the owner. Changes asked for in one of these go back to the builder.
    isFactoryAuthor: async ({ login }) => login.toLowerCase() === (await ownerLogin()).toLowerCase(),
    updateReview: refuse,
    submitReview: refuse,
    dismissReview: refuse,
    deletePendingReview: refuse,
    createReviewComment: refuse,
    updateReviewComment: refuse,
    deleteReviewComment: refuse,
    requestReviewers: refuse,
    removeRequestedReviewers: refuse,
  };

  #localHead(sourceId: string, pull: NonNullable<Awaited<ReturnType<VersionControl['getPullRequest']>>>) {
    return { ...pull, headRepositoryExternalId: pull.headRepositoryExternalId === sourceId
      ? this.projects().find(project => project.github === sourceId)?.name : undefined };
  }

  /** Full-access builders can finish without ever starting a locked checkout. */
  async lendForReview(name: string, number: number, head: string) {
    const project = this.projects().find(entry => entry.name === name);
    if (!project) throw new Error('This server no longer has this project.');
    // Lending an exact commit needs access to the objects, not a refresh of every
    // branch. Join the setup or prepare it now if the mirror is missing or moved.
    const folder = join(this.#data, 'mirrors', name + '.git');
    const objects = join(realpathSync(join(project.path, '.git')), 'objects');
    const alternate = join(folder, 'objects/info/alternates');
    if (!existsSync(join(folder, 'HEAD')) || !existsSync(alternate) || readFileSync(alternate, 'utf8') !== objects + '\n') {
      await mirror(this.#data, project);
    }
    await lendCommit(this.#data, name, number, head);
  }

  /** Codex reads the commit in a throw-away copy of the project's mirror, which has it since the card went to Review. */
  readonly #readWithCodex: Reader = async ({ sourceId, pullRequestId, commitId, earlier }) => {
    const setting = mergeSetting(this.#data);
    if (!setting) throw new ReviewOff();
    const project = this.projects().find(({ github }) => github === sourceId);
    if (!project) throw new Error('This server no longer has this project.');
    const change = await changeOf(sourceId, pullRequestId, commitId);
    return codex({
      repository: join(this.#data, 'mirrors', `${project.name}.git`),
      objects: join(project.path, '.git', 'objects'), commitId, earlier, ...change,
    }, setting.current);
  };

  /** Moves cards as Mastra does, and brings a card's pull request along when it goes to Review. */
  boardEngine(context: FactoryBoardEngineContext) {
    const engine = new ReviewBoardEngine(context, {
      lend: (name, { number, headSha }) => this.lendForReview(name, number, headSha),
      projectsOf: (sessionId, card) => this.reviewProjects(sessionId, card),
      find: openPullRequest,
      closed: closedForReplacement,
    });
    const merger = new Merger({
      data: this.#data,
      reviews: this.#reviews,
      commit: (externalId, verdicts) => engine.approved(externalId, verdicts),
      facts: (source, number, confirming) => mergeFacts(source, number, undefined, confirming),
      owner: ownerLogin,
      second: async (sourceId, pullRequestId, commitId) => {
        const second = await this.#second.now(sourceId, pullRequestId, commitId);
        if ('opinion' in second && second.opinion.findings.length) this.#reviews.note({ sourceId, pullRequestId }, commitId, second.opinion.model, report(second.opinion));
        return second;
      },
      ready: markReady,
      merge: squashMerge,
    });
    const round = async () => {
      await engine.retry();
      await merger.round();
    };
    setInterval(() => void round().catch(error => console.warn('[review]', error)), RETRY).unref();
    return engine;
  }

  /** The tool that asks the owner before anything is published. The answer comes from the owner's page, never from an agent. */
  tools() {
    return {
      pull_request_ask_owner: createTool({
        id: 'pull_request_ask_owner',
        description:
          "Asks the owner to publish this session's pushed branch to a new draft or an existing pull request. Call it after source_control_push_branch and before source_control_hand_off_change_request or source_control_create_change_request, with the title and description you will use. It shows the owner the repository, the commit and the changed files, and waits for the answer in the chat. Only the owner can allow it. Do not ask again after a Deny or supply the owner's answer yourself. Allow covers that one commit, title and description.",
        inputSchema: z.object({
          repository: z.string().trim().min(1).optional().describe('Repository slug (owner/name) from this session environment, as used for push and create_change_request. Defaults to the session repository.'),
          title: z.string().trim().min(1).max(300),
          body: z.string().max(3000).optional().describe('The description for the pull request, exactly as you will pass it on. The owner sees it.'),
        }),
        suspendSchema: z.object({ question: z.string(), options: z.array(z.object({ label: z.string(), description: z.string().optional() })) }),
        // No resume schema on purpose: the page then shows the question with its two choices, as it does for
        // ask_user, and other agents' approval tools, which only answer yes-or-no schemas, cannot answer it.
        execute: async ({ title, body, repository }, context: any) => {
          const sessionId = context?.requestContext?.get('controller')?.sessionId;
          const call = context?.agent?.toolCallId ?? context?.toolCallId;
          const current = sessionId && (await this.#sessionProject(sessionId, repository));
          if (!current || !call) throw new Error('This chat has no repository, so nothing can be published.');
          const { session, project } = current;
          if (!project) throw new Error('This server no longer has this project.');
          return this.#publisher.ask({
            key: `${session.id}:${call}`,
            sessionId: session.id,
            project,
            branch: session.branch,
            title,
            body,
            resume: context?.agent?.resumeData ?? context?.resumeData,
            suspend: context?.agent?.suspend ?? context?.suspend,
          });
        },
      }),
    };
  }

  /** Connects once the owner has an account, then keeps the list of taken issues up to date. */
  async start() {
    const tick = async () => {
      let problem = '';
      try {
        if (!this.#places) {
          const places = await this.#connect();
          if (places?.[0]) await this.#connected?.(places[0]);
          this.#places = places;
        }
        if (this.#places) {
          await this.#readOldJobs(this.#places);
          await this.#connectLinear(this.#places);
        }
      } catch (error) {
        // The last known list stays until the next successful read.
        problem = error instanceof Error ? error.message : String(error);
      }
      if (problem && problem !== this.#problem) console.warn(`[swe-factory] ${problem}`);
      this.#problem = problem;
      setTimeout(tick, EVERY).unref();
    };
    await tick();
    void this.#sweep();
    setInterval(() => void this.#sweep(), SWEEP).unref();
  }

  /** Publishing and review must agree on the primary repository and target branch. */
  async #sessionProject(sessionId: string, selected?: string) {
    if (selected !== undefined) {
      const found = await this.#repositoriesOf(sessionId);
      const project = found?.repositories.find(entry => entry.slug.toLowerCase() === selected.trim().toLowerCase())?.project;
      if (!found || !project) throw new Error(`Repository '${selected}' is not in this session's environment.`);
      return { session: found.session, project };
    }
    const session = await this.#control.sessions.getBySessionId(sessionId);
    if (!session?.projectRepositoryId) return;
    const linked = await this.#control.projectRepositories.get({ orgId: session.orgId, id: session.projectRepositoryId });
    const repository = linked && await this.#control.repositories.get({ orgId: session.orgId, id: linked.repositoryId });
    const project = this.projects().find(({ name }) => name === repository?.externalId);
    return { session, project: project && { ...project, base: session.baseBranch || project.base } };
  }

  /** Resolve the same links and pinned branches for the worker and PR discovery.
   * An existing chat always keeps its own link first, even after a reorder. */
  async #repositoriesOf(sessionId: string) {
    const session = await this.#control.sessions.getBySessionId(sessionId);
    if (!session?.factoryProjectId || !session.projectRepositoryId) return;
    const links = await resolveSessionRepositories({ sourceControl: this.#control, session });
    const own = links.find(({ link }) => link.id === session.projectRepositoryId);
    if (!own) return;
    const profiles = this.projects();
    const repositories = [own, ...links.filter(other => other !== own)].flatMap(entry => {
      const { link, repository } = entry;
      const profile = profiles.find(({ name }) => name === repository.externalId);
      if (!profile) return [];
      const base = (entry === own && session.baseBranch) || link.branch || profile.base;
      return [{ id: link.id, slug: repository.slug, project: { ...profile, base } }];
    });
    if (repositories[0]?.id !== session.projectRepositoryId) return;
    return { session, repositories };
  }

  /** The card's target, or all eligible repositories when the builder used git and gh directly. */
  async reviewProjects(sessionId: string, card: Card) {
    const found = await this.#repositoriesOf(sessionId);
    if (!found || found.session.orgId !== card.orgId || found.session.factoryProjectId !== card.factoryProjectId) return [];
    const { session, repositories } = found;
    const intake = typeof card.workItem.metadata?.linearProjectId === 'string' && await this.#context?.storage.intake?.getConfig({
      orgId: card.orgId, integrationIds: ['linear'],
    });
    const target = await resolveWorkItemRepository({
      sourceControl: this.#control, orgId: card.orgId, factoryProjectId: card.factoryProjectId, item: card,
      linearRepositoryMap: intake ? intake.linear?.repositoryByLinearProject : undefined,
    });
    if (target.status === 'unlinked') return [];
    const published = (await this.#control.sessionRepositories.listBySession({ sessionId }))
      .filter(row => row.branch === session.branch && row.changeRequestId);
    const recordedOnly = target.status === 'ambiguous' && published.length && !selectedSources(card).length;
    return repositories.flatMap(({ id, slug, project }) => {
      if (target.status === 'resolved' && id !== target.projectRepositoryId) return [];
      const recorded = published.find(row => row.projectRepositoryId === id);
      if (recordedOnly && !recorded) return [];
      return [{ ...project, branch: session.branch, changeRequestId: recorded?.changeRequestId,
        choice: target.status === 'ambiguous' ? slug : undefined }];
    });
  }

  /** The real folders of a chat: its own project first, then the factory's other pre-cloned ones. */
  async projectsOf(sessionId: string): Promise<Profile[]> {
    return (await this.#repositoriesOf(sessionId))?.repositories.map(({ project }) => project) ?? [];
  }

  /**
   * Where a `-my-mac` chat works: in its own copy of each of those projects. `main` is the project's real folder.
   * This makes the copies that are missing, so only starting an agent may call it.
   */
  async placesOf(sessionId: string, use?: CopyUse) {
    const found = await this.#repositoriesOf(sessionId);
    if (!found) return [];
    const { repositories, session: { orgId, userId, factoryProjectId, branch } } = found;
    const copies = await copiesWithCheckouts(repositories.map(({ project }) => project), { id: sessionId, branch }, realpathSync(this.#data), use);
    // Two sessions can share a copy. Bind recovery to the same records that selected it.
    return repositories.map(({ project, id }, i) => ({
      ...project, path: copies[i].path, main: project.path,
      identity: { orgId, userId, factoryProjectId, branch, projectRepositoryId: id, checkout: copies[i].checkout },
    }));
  }

  /** Removes the clean copies of deleted sessions, in every project. */
  async #sweep() {
    const places = this.#places;
    if (!places) return;
    // Looked up for each copy, not once: a card can get a new session at any moment, and it works in the same copy.
    const live = async ({ session, branch }: { session: string; branch?: string }) => {
      if (await this.#control.sessions.getBySessionId(session)) return true;
      for (const { orgId, factoryProjectId } of places) {
        const sessions = await this.#control.sessions.listSharedByProject({ orgId, factoryProjectId });
        if (sessions.some(other => other.branch === branch)) return true;
      }
      return false;
    };
    for (const project of this.projects()) {
      try {
        for (const path of await sweep(project, live, realpathSync(this.#data))) console.info(`[swe-factory] Removed the copy of a deleted session: ${path}`);
      } catch (error) {
        console.warn(`[swe-factory] Could not look for old copies of ${project.name}: ${error instanceof Error ? error.message : error}`);
      }
    }
  }

  /** Whose session this is, and what it is about: its card's title, or its own. */
  async about(sessionId: string) {
    const session = await this.#control.sessions.getBySessionId(sessionId);
    if (!session) return undefined;
    const { orgId, userId, factoryProjectId } = session;
    const cards = factoryProjectId ? await this.#context?.runtime?.workItems?.list({ orgId, factoryProjectId }) : undefined;
    const card = cards?.find(({ sessions }) => Object.values(sessions).some(one => one.sessionId === sessionId));
    return { orgId, userId, title: card?.title ?? session.title ?? session.branch };
  }

  projects(): Profile[] {
    // HOME is this server's own folder, so ask the system for the owner's.
    return this.#folders.map(project => ({ ...project, path: project.path.replace(/^~(?=\/)/, userInfo().homedir) }));
  }

  async #connect(): Promise<Place[] | undefined> {
    const db = new DatabaseSync(join(this.#data, 'factory.db'), { readOnly: true });
    let owner;
    try {
      owner = db.prepare("select organizationId as orgId, userId from member where role = 'owner' limit 1").get();
    } finally {
      db.close();
    }
    if (!owner || !this.#context) return;
    const { orgId, userId } = owner as { orgId: string; userId: string };
    const { projects } = this.#context.storage;
    const all = this.projects().map(({ name }) => name);
    const groups = [
      ...this.#groups,
      ...all
        .filter(name => !this.#groups.some(group => group.projects.includes(name)))
        .map(name => ({ name, projects: [name] })),
    ];
    const saved = this.#saved();
    const existing = await projects.list({ orgId });
    const places: Place[] = [];
    for (const [index, group] of groups.entries()) {
      const key = group.projects[0]!;
      let project = existing.find(({ id }) => id === saved[key]?.id);
      if (!project && index === 0 && existing[0] && Object.keys(saved).length === 0) {
        project = (await projects.update({ orgId, id: existing[0].id, input: { name: group.name } })) ?? undefined;
      }
      // Mastra's setup page needs GitHub or GitLab. Creating the factory here skips that page.
      project ??= await projects.create({
        orgId,
        userId,
        input: { name: group.name, defaultModelId: existing[0]?.defaultModelId, modelScope: existing[0]?.modelScope },
      });
      if (saved[key]?.id !== project.id) this.#save({ ...this.#saved(), [key]: { id: project.id } });
      places.push({ orgId, userId, factoryProjectId: project.id, group });
    }
    for (const place of places) await this.#linkRepositories(place);
    return places;
  }

  #saved(): Saved {
    const file = join(this.#data, 'factories.json');
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  }

  #save(saved: Saved) {
    writeFileSync(join(this.#data, 'factories.json'), JSON.stringify(saved, null, 2), { mode: 0o600 });
  }

  /** Sends each Linear project's new issues to its factory. Done once: later changes are the owner's. */
  async #connectLinear(places: Place[]) {
    const intake = this.#context?.storage.intake;
    const waiting = places.filter(({ group }) => group.linear && !this.#saved()[group.projects[0]!]?.linear);
    // A factory that the owner marked as done in factories.json is no longer a problem.
    for (const name of [...this.#missing.keys()]) if (!waiting.some(({ group }) => group.linear === name)) this.#missing.delete(name);
    if (!intake || !this.#linear || waiting.length === 0) return;
    const { orgId, userId } = waiting[0]!;
    const due = waiting.filter(({ group }) => Date.now() - (this.#missing.get(group.linear!) ?? 0) >= AGAIN);
    const sources = due.length ? (await this.#linear({ orgId, userId })).filter(({ type }) => type === 'project') : [];
    if (due.length && sources.length === 0) return; // Linear is not connected yet.
    for (const { factoryProjectId, group } of due) {
      const source = sources.find(({ name }) => name === group.linear);
      if (!source) {
        // One wrong name must not keep the other factories waiting. It is reported at the end.
        this.#missing.set(group.linear!, Date.now());
        continue;
      }
      this.#missing.delete(group.linear!);
      await intake.setBinding({ orgId, integrationId: 'linear', sourceId: source.id, factoryProjectId, userId, adminApproved: true });
      await intake.addSources({ orgId, integrationId: 'linear', sourceIds: [source.id] });
      const current = (await intake.getConfig({ orgId, integrationIds: ['linear'] })).linear;
      await intake.mergeConfig({ orgId, config: { linear: { ...current, enabled: true, sourceIds: current?.sourceIds ?? [source.id] } } });
      const saved = this.#saved();
      const key = group.projects[0]!;
      this.#save({ ...saved, [key]: { ...saved[key]!, linear: true } });
    }
    if (this.#missing.size) throw new Error(`Linear has no project named ${[...this.#missing.keys()].join(', ')}.`);
  }

  async #linkRepositories({ orgId, userId, factoryProjectId, group }: Place) {
    const installation = await this.versionControl.registerInstallation({
      orgId,
      userId,
      installation: { externalId: 'this-mac', accountName: 'This Mac' },
    });
    const repositories = await this.versionControl.registerRepositories({
      orgId,
      installationId: installation.id,
      repositories: this.projects().filter(({ name }) => group.projects.includes(name)).map(({ name, base }) => ({
        externalId: name,
        slug: `this-mac/${name}`,
        defaultBranch: base,
      })),
    });
    const control = this.#control;
    const connection =
      (await control.connections.list({ orgId, factoryProjectId })).find(c => c.installationId === installation.id) ??
      (await control.connections.create({
        orgId,
        factoryProjectId,
        installationId: installation.id,
        createdByUserId: userId,
      }));
    const linked = await control.projectRepositories.list({ orgId, connectionId: connection.id });
    for (const { id } of repositories) {
      if (linked.some(link => link.repositoryId === id)) continue;
      await control.projectRepositories.link({ orgId, connectionId: connection.id, repositoryId: id });
    }
    for (const link of linked) {
      if (repositories.some(({ id }) => id === link.repositoryId)) continue;
      // Mastra deletes the sessions of a project it unlinks, so one with sessions stays.
      const sessions = await control.sessions.listByProjectRepository({ projectRepositoryId: link.id });
      if (sessions.length === 0) await control.projectRepositories.unlink({ orgId, id: link.id });
    }
  }

  /**
   * An old job that the owner moved to another board stands for its Linear issue, so the issue must not come in as
   * a second card. Issues of the jobs left on the old board come in like any other.
   */
  async #readOldJobs(places: Place[]) {
    const cards = this.#context?.runtime?.workItems;
    if (!cards) throw new Error('The board is not ready.');
    const issues = new Set<string>();
    for (const { orgId, factoryProjectId } of places) {
      for (const { board, externalSource, metadata } of await cards.listShared({ orgId, factoryProjectId })) {
        const issue = metadata?.issue;
        if (externalSource?.integrationId === this.id && board !== OLD_JOBS && typeof issue === 'string') issues.add(issue);
      }
    }
    this.#issues = issues;
  }
}
