/**
 * Reads pull requests from GitHub through the owner's own `gh` command.
 *
 * Every request is a GET. `gh` keeps its login to itself: this server never sees the token.
 */
import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';
import { promisify } from 'node:util';

import type { FactoryIntegration } from '@mastra/factory/integrations/base';

import { pickOpen, type OpenPullRequest } from './review.js';

type VersionControl = NonNullable<FactoryIntegration['versionControl']>;
type Reads = Pick<
  VersionControl,
  'listPullRequests' | 'getPullRequest' | 'listComments' | 'listReviews' | 'listReviewComments' | 'listRequestedReviewers'
>;
type Raw = Record<string, any>;
type Ref = { sourceId: string; pullRequestId: string; cursor?: string };

/** Starts a program and waits for it. `gh-check.ts` answers in its place, so that no check reaches GitHub. */
export const programs = { run: promisify(execFile) };
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/;
const PAGE = 100;

export async function read(sourceId: string, path: string): Promise<any> {
  if (!REPOSITORY.test(sourceId)) throw new Error('This project has no GitHub repository.');
  return get(`repos/${sourceId}/${path}`);
}

async function get(path: string): Promise<any> {
  const home = userInfo().homedir;
  try {
    const { stdout } = await programs.run('gh', ['api', '--method', 'GET', path], {
      env: { HOME: home, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}`, GH_PROMPT_DISABLED: '1' },
      timeout: 20_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch (error) {
    const said = String((error as { stderr?: string }).stderr ?? '');
    if (said.includes('HTTP 404')) return null;
    throw new Error(`GitHub did not answer. ${said.split('\n')[0] || 'Check `gh auth status`.'}`);
  }
}

export async function list(sourceId: string, path: string, cursor = '1', fetchPage = read) {
  const page = Number(cursor);
  if (!Number.isInteger(page) || page < 1) throw new Error('Unknown page.');
  const result = await fetchPage(sourceId, `${path}${path.includes('?') ? '&' : '?'}per_page=${PAGE}&page=${page}`);
  const rows: Raw[] = Array.isArray(result) ? result : [];
  return { rows, missing: !Array.isArray(result), nextCursor: rows.length === PAGE ? String(page + 1) : null };
}

export function pull({ sourceId, pullRequestId }: Ref) {
  if (!/^[1-9]\d{0,9}$/.test(pullRequestId)) throw new Error('A pull request is a number.');
  return [sourceId, pullRequestId] as const;
}

export const pullRequest = (raw: Raw, repositoryExternalId?: string) => ({
  id: String(raw.number),
  title: raw.title,
  url: raw.html_url,
  author: raw.user?.login ?? null,
  assignees: raw.assignees.map((user: Raw) => user.login),
  requestedReviewers: raw.requested_reviewers.map((user: Raw) => user.login),
  labels: raw.labels.map((label: Raw) => label.name),
  body: raw.body,
  state: raw.state,
  draft: Boolean(raw.draft),
  merged: Boolean(raw.merged_at),
  mergeable: raw.mergeable ?? null,
  baseBranch: raw.base.ref,
  headBranch: raw.head.ref,
  headRepositoryExternalId: raw.head.repo?.id != null && raw.head.repo.id === raw.base.repo?.id
    ? repositoryExternalId ?? String(raw.head.repo.id) : undefined,
  headSha: raw.head.sha,
  createdAt: raw.created_at,
  updatedAt: raw.updated_at,
});

const comment = (raw: Raw) => ({
  id: String(raw.id),
  url: raw.html_url,
  author: raw.user?.login ?? null,
  body: raw.body ?? '',
  createdAt: raw.created_at,
  updatedAt: raw.updated_at,
});

export async function openPullRequest(sourceId: string, branch: string, base: string): Promise<OpenPullRequest | undefined> {
  const [owner] = sourceId.split('/');
  const { rows, nextCursor, missing } = await list(sourceId, `pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}&base=${encodeURIComponent(base)}`);
  // A failed lookup must not make a PR in a different repository look unique.
  if (missing || nextCursor) throw new Error(`Could not read all open pull requests for ${branch} in ${sourceId}.`);
  const match = pickOpen(rows, branch, base);
  if (!match && rows.length > 1) throw new Error(`Cannot identify a unique pull request for ${branch} in ${sourceId}.`);
  return match;
}

/** A missing PR, a merged PR, or a different branch is no evidence for replacing the card's selection. */
export async function closedForReplacement(sourceId: string, number: number, replacement: OpenPullRequest, get = read) {
  const old = await get(sourceId, `pulls/${number}`);
  return old?.number === number && old.state === 'closed' && old.merged === false && old.merged_at === null &&
    old.head?.repo?.id === replacement.repositoryId && old.base?.repo?.id === replacement.repositoryId &&
    old.head.ref === replacement.headBranch && old.base.ref === replacement.baseBranch;
}

let login: Promise<string> | undefined;
/** The owner's name on GitHub. The pull requests of this server's agents carry it. */
export function ownerLogin() {
  login ??= get('user').then(user => {
    if (typeof user?.login !== 'string') throw new Error('GitHub did not say whose login `gh` has.');
    return user.login;
  });
  // Asked again next time when it failed.
  login.catch(() => (login = undefined));
  return login;
}

export const pullRequestReads: Reads = {
  async listPullRequests({ sourceId, state = 'open', includeDrafts = true, cursor }) {
    const { rows, nextCursor } = await list(sourceId, `pulls?state=${state}`, cursor);
    return { pullRequests: rows.map(raw => pullRequest(raw, sourceId)).filter(({ draft }) => includeDrafts || !draft), nextCursor };
  },
  async getPullRequest(ref) {
    const [repository, number] = pull(ref);
    const raw = await read(repository, `pulls/${number}`);
    return raw && pullRequest(raw, repository);
  },
  async listComments(ref) {
    const [repository, number] = pull(ref);
    const { rows, nextCursor } = await list(repository, `issues/${number}/comments`, ref.cursor);
    return { comments: rows.map(comment), nextCursor };
  },
  async listReviews(ref) {
    const [repository, number] = pull(ref);
    const { rows, nextCursor } = await list(repository, `pulls/${number}/reviews`, (ref as Ref).cursor);
    return {
      reviews: rows.map(raw => ({
        id: String(raw.id),
        url: raw.html_url ?? null,
        author: raw.user?.login ?? null,
        body: raw.body ?? null,
        state: raw.state.toLowerCase().replace('_', '-'),
        commitId: raw.commit_id ?? null,
        submittedAt: raw.submitted_at ?? null,
      })),
      nextCursor,
    };
  },
  async listReviewComments(ref) {
    const [repository, number] = pull(ref);
    const { rows, nextCursor } = await list(repository, `pulls/${number}/comments`, ref.cursor);
    return {
      comments: rows.map(raw => ({
        ...comment(raw),
        path: raw.path,
        line: raw.line ?? null,
        side: raw.side ? raw.side.toLowerCase() : null,
        commitId: raw.commit_id,
        replyToId: raw.in_reply_to_id ? String(raw.in_reply_to_id) : null,
      })),
      nextCursor,
    };
  },
  async listRequestedReviewers(ref) {
    const [repository, number] = pull(ref);
    const raw = await read(repository, `pulls/${number}/requested_reviewers`);
    return {
      users: (raw?.users ?? []).map((user: Raw) => user.login),
      teams: (raw?.teams ?? []).map((team: Raw) => team.slug),
    };
  },
};
