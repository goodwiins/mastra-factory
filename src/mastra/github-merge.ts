/**
 * What merge.ts needs from GitHub: the facts about a pull request, and the only two things this server
 * changes there by itself. Both go through the owner's own `gh` command, which keeps its login to itself.
 */
import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';
import { promisify } from 'node:util';

import { list, pull, read } from './github.js';
import { judge, replaced, type Check, type MergeFacts } from './merge.js';
import { NotNow } from './second.js';

type Raw = Record<string, any>;
const run = promisify(execFile);

/** All pages of a list, or nothing when it is longer than `most`. */
async function all(sourceId: string, path: string, most: number, get: typeof read) {
  const found: Raw[] = [];
  for (let cursor: string | null = '1'; cursor; ) {
    const page: Awaited<ReturnType<typeof list>> = await list(sourceId, path, cursor, get);
    if (page.missing) return undefined;
    found.push(...page.rows);
    if (found.length > most) return undefined;
    cursor = page.nextCursor;
  }
  return found;
}

const names = (files: Raw[]) => files.flatMap(file => [file.filename, file.previous_filename].filter(Boolean) as string[]);

export async function mergeFacts(sourceId: string, number: string, get = read): Promise<MergeFacts | undefined> {
  const [repository, id] = pull({ sourceId, pullRequestId: number });
  const raw = await get(repository, `pulls/${id}`);
  if (!raw) return undefined;
  const sha = raw.head.sha as string;
  const facts: MergeFacts = {
    repositoryId: raw.base.repo.id,
    open: raw.state === 'open',
    draft: Boolean(raw.draft),
    own: raw.head.repo?.id === raw.base.repo.id && raw.base.ref === raw.base.repo.default_branch,
    author: raw.user?.login ?? null,
    title: raw.title ?? '',
    body: raw.body ?? '',
    labels: raw.labels.map((label: Raw) => label.name),
    headSha: sha,
    state: raw.mergeable_state ?? 'unknown',
    checks: [],
    objections: [],
  };
  if (!facts.open) return facts;
  const base = encodeURIComponent(raw.base.ref);
  const [files, runs, status, workflows, reviews, between] = await Promise.all([
    all(repository, `pulls/${id}/files`, 1_000, get),
    get(repository, `commits/${sha}/check-runs?filter=latest&per_page=100`),
    get(repository, `commits/${sha}/status?per_page=100`),
    get(repository, `actions/runs?head_sha=${sha}&per_page=100`),
    all(repository, `pulls/${id}/reviews`, 1_000, get),
    get(repository, `compare/${base}...${sha}`),
  ]);
  if (files && files.length === raw.changed_files) facts.files = names(files);
  const checks: Raw[] = runs?.check_runs ?? [], states: Raw[] = status?.statuses ?? [];
  facts.checks = [
    ...checks.filter(check => !replaced(check as Check, checks as Check[])).map(check => ({ name: check.name, state: check.status === 'completed' ? judge(check.conclusion) : ('pending' as const) })),
    ...states.map(check => ({ name: check.context, state: judge(check.state) })),
  ];
  // A list that is cut off or missing counts as a check that still runs.
  if (checks.length !== runs?.total_count || states.length !== status?.total_count) facts.checks.push({ name: 'the rest of the checks', state: 'pending' });
  // Jobs that wait for another job are in no list yet, so each workflow has to be done as a whole.
  const flows: Raw[] = workflows?.workflow_runs ?? [];
  if (flows.length !== workflows?.total_count) facts.checks.push({ name: 'the rest of the workflows', state: 'pending' });
  for (const flow of flows) {
    // A rerun supersedes an earlier attempt of that run only. Different events
    // may share a workflow name and a commit, and must count independently.
    if (flow.id != null && flows.some(other => other.id === flow.id && other.run_attempt > flow.run_attempt)) continue;
    const state = flow.status === 'completed' ? judge(flow.conclusion) : 'pending';
    // A workflow alone cannot replace the requirement for a reported check.
    if (state !== 'green') facts.checks.push({ name: flow.name ?? 'workflow', state });
  }
  // The last word of each reviewer counts. A plain comment takes nothing back.
  const last = new Map<string, string>();
  for (const { user, state } of reviews ?? []) if (/^(APPROVED|CHANGES_REQUESTED|DISMISSED)$/.test(state)) last.set(user?.login ?? 'someone', state);
  facts.objections = reviews ? [...last].filter(([, state]) => state === 'CHANGES_REQUESTED').map(([who]) => who) : undefined;
  if (between?.behind_by === 0) facts.moved = [];
  else if (between?.merge_base_commit?.sha) {
    const since = await get(repository, `compare/${between.merge_base_commit.sha}...${base}`);
    // GitHub names at most 300 files here.
    if (since?.files && since.files.length < 300) facts.moved = names(since.files);
  }
  return facts;
}

/** What the second reviewer needs to know about this commit of a pull request. */
export async function changeOf(sourceId: string, number: string, commit: string) {
  const [repository, id] = pull({ sourceId, pullRequestId: number });
  const raw = await read(repository, `pulls/${id}`);
  if (!raw || raw.state !== 'open') throw new NotNow('The pull request is not open.');
  if (raw.head.sha.toLowerCase() !== commit) throw new NotNow('The pull request has newer commits.');
  // An opinion on what it changes over another branch would not cover what a merge into the main branch brings.
  if (raw.base.ref !== raw.base.repo.default_branch) throw new NotNow('The pull request does not go into the main branch.');
  const between = await read(repository, `compare/${encodeURIComponent(raw.base.ref)}...${commit}`);
  const baseId = between?.merge_base_commit?.sha as string | undefined;
  if (!baseId) throw new Error('GitHub did not say where the change starts.');
  return { baseId, title: String(raw.title ?? ''), body: String(raw.body ?? '') };
}

async function change(sourceId: string, number: string, verb: string, options: string[] = []) {
  const [repository, id] = pull({ sourceId, pullRequestId: number });
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repository)) throw new Error('This project has no GitHub repository.');
  try {
    await run('gh', ['pr', verb, id, '--repo', repository, ...options], {
      env: { HOME: userInfo().homedir, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}`, GH_PROMPT_DISABLED: '1' },
      timeout: 60_000,
    });
  } catch (error) {
    throw new Error(`GitHub refused or did not answer. ${String((error as { stderr?: string }).stderr ?? '').split('\n')[0]}`);
  }
}

export const markReady = (sourceId: string, number: string) => change(sourceId, number, 'ready');

/** Squash merges exactly this commit. GitHub refuses when someone pushed since. */
export async function squashMerge(sourceId: string, number: string, commit: string) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('Unknown commit.');
  await change(sourceId, number, 'merge', ['--squash', '--match-head-commit', commit]);
}
