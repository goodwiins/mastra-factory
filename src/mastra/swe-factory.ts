/**
 * Connects this server to the owner's SWE Factory engine on this Mac.
 *
 * Reads two things and writes neither: the engine's project profiles, which name a local
 * folder each, and the job list of its read-only dashboard. Each factory gets its own
 * projects as repositories and their jobs as cards on its Jobs board.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { MastraFactory } from '@mastra/factory';
import type { FactoryIntegration, IntegrationContext } from '@mastra/factory/integrations/base';

import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { pullRequest, pullRequestReads } from './github.js';
import { Publisher } from './publish.js';
import { localCloneUrl } from './locked-sandbox.js';

type VersionControl = NonNullable<FactoryIntegration['versionControl']>;
type Scope = { orgId: string; userId: string; factoryProjectId: string };
export type Profile = { name: string; path: string; base: string; github?: string };
/** `linear` names the Linear project whose new issues come to this factory. */
export type Group = { name: string; projects: string[]; linear?: string };
type Source = { id: string; name: string; type: string };
/** Kept in factories.json, so the owner can rename a factory or change its Linear project. */
type Saved = Record<string, { id: string; linear?: boolean }>;
type Place = Scope & { group: Group };
type Job = {
  id: string;
  repo?: string | null;
  phase?: string | null;
  title?: string | null;
  linear?: string | null;
  linear_url?: string | null;
  pr_url?: string | null;
  owner_status?: string | null;
  lease_state?: string | null;
};

const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const EVERY = 15_000;

/** No column has a runner and no card can be dragged: the engine alone moves its jobs. */
const BOARD = {
  key: 'jobs',
  name: 'Jobs',
  description: 'Jobs of the SWE Factory engine. This board only shows them.',
  phases: [
    { key: 'needs-you', name: 'Needs you', kind: 'resting' as const, nextPhases: [] },
    { key: 'working', name: 'Working', kind: 'resting' as const, nextPhases: [] },
    { key: 'waiting', name: 'Waiting', kind: 'resting' as const, nextPhases: [] },
    { key: 'merged', name: 'Merged', kind: 'terminal' as const },
    { key: 'closed', name: 'Closed', kind: 'terminal' as const },
  ],
};

export function column(job: Job) {
  if (job.phase === 'merged') return 'merged';
  if (job.phase === 'closed' || job.phase === 'abandoned') return 'closed';
  if (job.owner_status === 'decision') return 'needs-you';
  if (job.phase === 'escalated' || job.phase === 'blocked') return 'waiting';
  return job.lease_state ? 'working' : 'waiting';
}

const refuse = async (): Promise<never> => {
  throw new Error('This server opens draft pull requests only, after the owner allowed it. The owner does everything else on GitHub.');
};

export class SweFactory implements FactoryIntegration {
  readonly id = 'swe-factory';
  readonly #data: string;
  readonly #profiles: string;
  readonly #dashboard: string;
  readonly #folders: Profile[];
  readonly #groups: Group[];
  readonly #linear?: (owner: { orgId: string; userId: string }) => Promise<Source[]>;
  readonly #shown = new Map<string, string>();
  #context?: IntegrationContext;
  #places?: Place[];
  #problem = '';
  readonly #connected?: (owner: { orgId: string; userId: string }) => Promise<void>;
  #issues?: ReadonlySet<string>;
  readonly #publisher: Publisher;

  constructor(options: {
    data: string;
    profiles?: string;
    dashboard?: string;
    /** One factory each, the first being the one that already existed. Other projects get their own. */
    factories?: Group[];
    /** Projects the engine does not know. */
    folders?: Profile[];
    /** The Linear projects this server can read. */
    linear?: (owner: { orgId: string; userId: string }) => Promise<Source[]>;
    /** Called once the owner's account exists. */
    connected?: (owner: { orgId: string; userId: string }) => Promise<void>;
    /** For tests: a made-up GitHub. */
    publisher?: Publisher;
  }) {
    this.#publisher = options.publisher ?? new Publisher({ data: options.data });
    this.#connected = options.connected;
    this.#data = options.data;
    this.#groups = options.factories ?? [];
    this.#folders = options.folders ?? [];
    this.#linear = options.linear;
    // HOME is this server's own folder, so ask the system for the owner's.
    this.#profiles = options.profiles ?? join(userInfo().homedir, '.claude/factory/repos');
    this.#dashboard = options.dashboard ?? 'http://127.0.0.1:9417';
  }

  /** Linear issues that already have a job. Refuses to guess before the first successful read. */
  issues() {
    if (!this.#issues) throw new Error('The engine dashboard has not answered yet.');
    return this.#issues;
  }

  routes(context: IntegrationContext) {
    this.#context = context;
    return [];
  }

  diagnostics() {
    return { connected: Boolean(this.#places) && !this.#problem };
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
      if (!profile) throw new Error('The engine no longer has this project.');
      // Mastra insists on a token. This one opens nothing: the address leads to a local folder.
      return { cloneUrl: localCloneUrl(profile.name), authorization: { scheme: 'bearer', token: 'local' } };
    },
    ...pullRequestReads,
    // Publishes the one commit the owner allowed through `pull_request_ask_owner`, as a draft. Anything else is refused.
    createPullRequest: async ({ sourceId, title, body, baseBranch, headBranch }) =>
      pullRequest(await this.#publisher.publish({ github: sourceId, branch: headBranch, base: baseBranch, title, body })),
    updatePullRequest: refuse,
    closePullRequest: refuse,
    mergePullRequest: refuse,
    createComment: refuse,
    updateComment: refuse,
    deleteComment: refuse,
    getReview: refuse,
    createReview: refuse,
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

  /** The tool that asks the owner before anything is published. The answer comes from the owner's page, never from an agent. */
  tools() {
    return {
      pull_request_ask_owner: createTool({
        id: 'pull_request_ask_owner',
        description:
          "Asks the owner whether this session's pushed branch may be published to GitHub as a draft pull request. Call it after source_control_push_branch and before source_control_create_change_request, with the title and description you will use. It shows the owner the repository, the commit and the changed files, and waits for the answer in the chat. Only the owner can allow it: do not call it again after a Deny, and never tell the owner's answer yourself. Allow covers that one commit and title.",
        inputSchema: z.object({
          title: z.string().trim().min(1).max(300),
          body: z.string().max(3000).optional().describe('The description for the pull request, exactly as you will pass it on. The owner sees it.'),
        }),
        suspendSchema: z.object({ question: z.string(), options: z.array(z.object({ label: z.string(), description: z.string().optional() })) }),
        // No resume schema on purpose: the page then shows the question with its two choices, as it does for
        // ask_user, and other agents' approval tools, which only answer yes-or-no schemas, cannot answer it.
        execute: async ({ title, body }, context: any) => {
          const sessionId = context?.requestContext?.get('controller')?.sessionId;
          const call = context?.agent?.toolCallId ?? context?.toolCallId;
          const session = sessionId && (await this.#control.sessions.getBySessionId(sessionId));
          if (!session?.projectRepositoryId || !call) throw new Error('This chat has no repository, so nothing can be published.');
          const linked = await this.#control.projectRepositories.get({ orgId: session.orgId, id: session.projectRepositoryId });
          const repository = linked && (await this.#control.repositories.get({ orgId: session.orgId, id: linked.repositoryId }));
          const project = this.projects().find(({ name }) => name === repository?.externalId);
          if (!project) throw new Error('The engine no longer has this project.');
          return this.#publisher.ask({
            key: `${session.id}:${call}`,
            sessionId: session.id,
            project: { ...project, base: session.baseBranch ?? project.base },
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

  /** Connects once the owner has an account, then keeps the cards up to date. */
  async start(factory: MastraFactory) {
    const tick = async () => {
      let problem = '';
      try {
        if (!this.#places) {
          const places = await this.#connect(factory);
          if (places?.[0]) await this.#connected?.(places[0]);
          this.#places = places;
        }
        if (this.#places) {
          await this.#showJobs(this.#places);
          await this.#connectLinear(this.#places);
        }
      } catch (error) {
        // Cards keep their last known state until the next successful read.
        problem = error instanceof Error ? error.message : String(error);
      }
      if (problem && problem !== this.#problem) console.warn(`[swe-factory] ${problem}`);
      this.#problem = problem;
      setTimeout(tick, EVERY).unref();
    };
    await tick();
  }

  /** The real folders of a chat: its own project first, then the factory's other pre-cloned ones. */
  async projectsOf(sessionId: string): Promise<Profile[]> {
    const session = await this.#control.sessions.getBySessionId(sessionId);
    if (!session?.factoryProjectId) return [];
    const { orgId, factoryProjectId, projectRepositoryId } = session;
    const links = await this.#control.projectRepositories.listByProject({ orgId, factoryProjectId });
    const own = links.filter(({ id }) => id === projectRepositoryId);
    const found: Profile[] = [];
    for (const { repositoryId } of own.concat(links.filter(link => link.inEnvironment && !own.includes(link)))) {
      const repository = await this.#control.repositories.get({ orgId, id: repositoryId });
      const project = this.projects().find(({ name }) => name === repository?.externalId);
      // Never go on in another project's folder when the chat's own one is not here.
      if (!project && !found.length) return [];
      if (project) found.push(project);
    }
    return found;
  }

  projects(): Profile[] {
    const known = readdirSync(this.#profiles)
      .filter(file => file.endsWith('.json'))
      .map(file => {
        const { path, base, gh_repo } = JSON.parse(readFileSync(join(this.#profiles, file), 'utf8'));
        return { name: file.slice(0, -5), path, base, github: gh_repo };
      });
    return [...known, ...this.#folders.filter(({ name }) => !known.some(project => project.name === name))].map(
      project => ({ ...project, path: String(project.path).replace(/^~(?=\/)/, userInfo().homedir) }),
    );
  }

  async #connect(factory: MastraFactory): Promise<Place[] | undefined> {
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
    await factory.upsertBoard(BOARD, {
      projects: places.map(({ factoryProjectId }) => ({ orgId, factoryProjectId })),
    });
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
    if (!intake || !this.#linear || waiting.length === 0) return;
    const { orgId, userId } = waiting[0]!;
    const sources = (await this.#linear({ orgId, userId })).filter(({ type }) => type === 'project');
    if (sources.length === 0) return; // Linear is not connected yet.
    for (const { factoryProjectId, group } of waiting) {
      const source = sources.find(({ name }) => name === group.linear);
      if (!source) throw new Error(`Linear has no project named ${group.linear}.`);
      await intake.setBinding({ orgId, integrationId: 'linear', sourceId: source.id, factoryProjectId, userId, adminApproved: true });
      await intake.addSources({ orgId, integrationId: 'linear', sourceIds: [source.id] });
      const current = (await intake.getConfig({ orgId, integrationIds: ['linear'] })).linear;
      await intake.mergeConfig({ orgId, config: { linear: { ...current, enabled: true, sourceIds: current?.sourceIds ?? [source.id] } } });
      const saved = this.#saved();
      const key = group.projects[0]!;
      this.#save({ ...saved, [key]: { ...saved[key]!, linear: true } });
    }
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

  async #showJobs(places: Place[]) {
    const cards = this.#context?.runtime?.workItems;
    if (!cards) throw new Error('The board is not ready.');
    let rows: Job[];
    try {
      const response = await fetch(`${this.#dashboard}/api/jobs`, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`status ${response.status}`);
      ({ rows } = (await response.json()) as { rows: Job[] });
    } catch {
      throw new Error('The engine dashboard does not answer. Cards show the last known state.');
    }
    this.#issues = new Set(rows.flatMap(({ linear }) => linear ?? []));
    for (const [index, { orgId, userId, factoryProjectId, group }] of places.entries()) {
      // Jobs without a known project stay with the first factory.
      const here = (job: Job) =>
        places.some(place => place.group.projects.includes(job.repo ?? ''))
          ? group.projects.includes(job.repo ?? '')
          : index === 0;
      // The owner can move a card to another board. Leave it there.
      const moved = new Set<string | undefined>();
      const elsewhere = new Set(rows.filter(job => !here(job)).map(({ id }) => id));
      for (const card of await cards.list({ orgId, factoryProjectId })) {
        // An issue the engine took while its card still waited here is now a job.
        if (card.externalSource?.integrationId === 'linear') {
          const issue = /\/issue\/([A-Z0-9]+-\d+)(\/|$)/.exec(card.externalSource.url ?? '')?.[1];
          const untouched = card.stages.join() === 'intake' && Object.keys(card.sessions).length === 0;
          if (issue && untouched && this.#issues.has(issue)) await cards.delete({ orgId, id: card.id });
        }
        if (card.externalSource?.integrationId !== this.id) continue;
        if (card.board !== BOARD.key) moved.add(card.externalSource.externalId);
        else if (elsewhere.has(card.externalSource.externalId)) await cards.delete({ orgId, id: card.id });
      }
      for (const job of rows) {
        if (!job.phase || !JOB_ID.test(job.id) || !here(job)) continue;
        const input = {
          board: BOARD.key,
          title: (job.title || job.id).slice(0, 500),
          stages: [column(job)],
          externalSource: {
            integrationId: this.id,
            type: 'job',
            externalId: job.id,
            url: job.pr_url || job.linear_url || undefined,
          },
          metadata: { job: job.id, project: job.repo, issue: job.linear, phase: job.phase },
        };
        const shown = JSON.stringify(input);
        if (this.#shown.get(job.id) === shown) continue;
        const reuseMode = moved.has(job.id) ? 'non-stage' : 'update';
        await cards.upsert({ orgId, userId, factoryProjectId, input, reuseMode });
        this.#shown.set(job.id, shown);
      }
    }
  }
}
