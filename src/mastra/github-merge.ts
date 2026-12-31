/**
 * What merge.ts needs from GitHub: the facts about a pull request, and the only two things this server
 * changes there by itself. Both go through the owner's own `gh` command, which keeps its login to itself.
 */
import { userInfo } from 'node:os';

import { list, programs, pull, read } from './github.js';
import { judge, replaced, type Check, type MergeFacts } from './merge.js';
import { NotNow } from './second.js';

type Raw = Record<string, any>;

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

const named = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const positive = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;

/** Counted GitHub collections use pages too. A missing, shifting or repeated page is not green CI. */
async function collection(sourceId: string, path: string, key: string, get: typeof read) {
  const rows: Raw[] = [], seen = new Set<string>();
  let total: number | undefined;
  for (let page = 1; ; page++) {
    const result = await get(sourceId, path + (page === 1 ? '' : `&page=${page}`));
    const count = result?.total_count, batch = result?.[key];
    if (!Number.isSafeInteger(count) || count < 0 || count > 10_000 ||
        (total !== undefined && total !== count) || !Array.isArray(batch) ||
        batch.length !== Math.min(100, count - rows.length)) return null;
    total = count;
    for (const row of batch) {
      if (!row || !positive(row.id)) return null;
      const id = key === 'workflow_runs' ? `${row.id}:${row.run_attempt}` : String(row.id);
      if (seen.has(id)) return null;
      seen.add(id);
      rows.push(row);
    }
    if (rows.length === total) return { total_count: total, [key]: rows };
  }
}

function names(files: Raw[]) {
  if (!Array.isArray(files)) return undefined;
  const seen = new Set<string>(), paths: string[] = [];
  for (const file of files) {
    if (!named(file?.filename) || seen.has(file.filename)) return undefined;
    seen.add(file.filename);
    paths.push(file.filename);
    if (file.status === 'renamed' || file.previous_filename != null) {
      if (!named(file.previous_filename) || file.previous_filename === file.filename) return undefined;
      paths.push(file.previous_filename);
    }
  }
  return paths;
}

/** A later approval must come from the same person. Deleted accounts have no shared identity. */
function objections(reviews?: Raw[]) {
  if (!reviews) return undefined;
  const open = new Map<string, string>();
  let anonymous = false;
  for (const review of reviews) {
    const state = review?.state;
    if (state === 'COMMENTED' || state === 'PENDING') continue;
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(state)) return undefined;
    const user = review.user;
    if (user?.id !== undefined && !positive(user.id)) return undefined;
    const login = named(user?.login) ? user.login.trim() : '';
    const key = user?.id ? `id:${user.id}` : login && `login:${login.toLowerCase()}`;
    if (state === 'CHANGES_REQUESTED') {
      if (key) open.set(key, login || 'someone');
      else anonymous = true;
    } else if (key) open.delete(key);
  }
  return [...open.values(), ...(anonymous ? ['someone'] : [])];
}

function details(raw: Raw | null) {
  if (!raw || (raw.state !== 'open' && raw.state !== 'closed')) return undefined;
  if (!positive(raw.base?.repo?.id) || !named(raw.base.ref) || !named(raw.head?.sha) || typeof raw.draft !== 'boolean' ||
      !Array.isArray(raw.labels) || !raw.labels.every((label: Raw) => named(label?.name))) return undefined;
  return {
    repositoryId: raw.base.repo.id,
    open: raw.state === 'open',
    draft: raw.draft,
    own: raw.head.repo?.id === raw.base.repo.id && raw.base.ref === raw.base.repo.default_branch,
    author: raw.user?.login ?? null,
    title: raw.title ?? '',
    body: raw.body ?? '',
    labels: raw.labels.map((label: Raw) => label.name),
    headSha: raw.head.sha,
    state: raw.mergeable_state ?? 'unknown',
  };
}

export async function mergeFacts(sourceId: string, number: string, get = read, confirming = false): Promise<MergeFacts | undefined> {
  const [repository, id] = pull({ sourceId, pullRequestId: number });
  const raw = await get(repository, `pulls/${id}`);
  const initial = details(raw);
  if (!initial) return undefined;
  const facts: MergeFacts = { ...initial, checks: [], objections: [] };
  if (!facts.open) return facts;
  const sha = facts.headSha;
  const base = encodeURIComponent(raw.base.ref);
  const readCI = () => Promise.all([
    collection(repository, `commits/${sha}/check-runs?filter=latest&per_page=100`, 'check_runs', get),
    collection(repository, `commits/${sha}/status?per_page=100`, 'statuses', get),
    collection(repository, `actions/runs?head_sha=${sha}&per_page=100`, 'workflow_runs', get),
  ]);
  const readReviews = () => all(repository, `pulls/${id}/reviews`, 1_000, get);
  const [files, between, reviews, ci] = await Promise.all([
    all(repository, `pulls/${id}/files`, 1_000, get),
    get(repository, `compare/${base}...${sha}`),
    confirming ? undefined : readReviews(),
    confirming ? undefined : readCI(),
  ]);
  if (files && files.length === raw.changed_files) facts.files = names(files);
  if (between?.behind_by === 0) facts.moved = [];
  else if (between?.merge_base_commit?.sha) {
    const since = await get(repository, `compare/${between.merge_base_commit.sha}...${base}`);
    // GitHub names at most 300 files here.
    if (since?.files && since.files.length < 300) facts.moved = names(since.files);
  }
  // On confirmation, finish every paginated read before sampling CI. A rerun
  // can invalidate green checks without changing anything on the PR itself.
  facts.objections = objections(confirming ? await readReviews() : reviews);
  const [runs, status, workflows] = ci ?? await readCI();
  // A count of zero without the corresponding array is still an incomplete response.
  const complete = (page: Raw | null, key: string, valid: (row: Raw) => boolean): Raw[] => {
    const rows = page?.[key];
    if (Array.isArray(rows) && rows.length === page?.total_count && rows.every(one => one && valid(one))) return rows;
    facts.checks.push({ name: `incomplete ${key}`, state: 'pending' });
    return [];
  };
  const checks = complete(runs, 'check_runs', check =>
    positive(check.id) && named(check.name) && (check.app == null || positive(check.app.id)));
  const states = complete(status, 'statuses', check => positive(check.id) && named(check.context));
  for (const check of checks) {
    if (!replaced(check as Check, checks as Check[])) facts.checks.push({ name: check.name, state: check.status === 'completed' ? judge(check.conclusion) : 'pending' });
  }
  for (const check of states) facts.checks.push({ name: check.context, state: judge(check.state) });
  // Jobs that wait for another job are in no list yet, so each workflow has to be done as a whole.
  const flows = complete(workflows, 'workflow_runs', flow => positive(flow.id) && positive(flow.run_attempt));
  for (const flow of flows) {
    // A rerun supersedes an earlier attempt of that run only. Different events
    // may share a workflow name and a commit, and must count independently.
    if (flows.some(other => other.id === flow.id && other.run_attempt > flow.run_attempt)) continue;
    const state = flow.status === 'completed' ? judge(flow.conclusion) : 'pending';
    // A workflow alone cannot replace the requirement for a reported check.
    if (state !== 'green') facts.checks.push({ name: flow.name ?? 'workflow', state });
  }
  facts.ciRevision = [
    ...checks.map(check => `job:${check.id}`),
    ...states.map(status => `status:${status.context}:${status.id}`),
    ...flows.map(flow => `run:${flow.id}:${flow.run_attempt}`),
  ].sort();
  if (confirming) {
    // Never combine evidence from different heads or bases.
    const last = await get(repository, `pulls/${id}`);
    const current = details(last);
    if (!current || current.headSha !== sha || current.repositoryId !== facts.repositoryId ||
        last.base.ref !== raw.base.ref || last.base.sha !== raw.base.sha || last.changed_files !== raw.changed_files) return undefined;
    return { ...facts, ...current };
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
    await programs.run('gh', ['pr', verb, id, '--repo', repository, ...options], {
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
