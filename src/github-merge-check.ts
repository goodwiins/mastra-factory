/** Exercise the GitHub response handling and the decision together. No network or real PRs. */
import { strict as assert } from 'node:assert';

import { mergeFacts } from './mastra/github-merge.js';
import { decide } from './mastra/merge.js';

const sha = 'a'.repeat(40);
const repo = { id: 11, default_branch: 'main' };
const request = {
  state: 'open', changed_files: 1, head: { repo, sha }, base: { repo, ref: 'main' },
  user: { login: 'owner' }, labels: [], mergeable_state: 'clean',
};
const success = { id: 42, name: 'Build', run_attempt: 1, status: 'completed', conclusion: 'success' };
const failed = { ...success, conclusion: 'failure' };
const objection = { user: { login: 'reader' }, state: 'CHANGES_REQUESTED' };
const fullPage = Array(100).fill({ user: { login: 'someone' }, state: 'COMMENTED' });
type Scenario = { pages?: unknown[]; flows?: object[]; draft?: boolean; noJobs?: boolean };

async function check(label: string, expected: string, { pages = [[]], flows = [success], draft = false, noJobs }: Scenario) {
  const facts = await mergeFacts('made-up/sample', '7', async (_, path) => {
    const { pathname, searchParams } = new URL(path, 'https://example.invalid/');
    switch (pathname) {
      case '/pulls/7': return { ...request, draft };
      case '/pulls/7/files': return [{ filename: 'src/app.ts' }];
      case '/pulls/7/reviews': return pages[Number(searchParams.get('page')) - 1];
      case `/commits/${sha}/check-runs`: return { total_count: noJobs ? 0 : 1, check_runs: noJobs ? [] : [success] };
      case `/commits/${sha}/status`: return { total_count: 0, statuses: [] };
      case '/actions/runs': return { total_count: flows.length, workflow_runs: flows };
      case `/compare/main...${sha}`: return { behind_by: 0 };
      default: throw new Error(`Unexpected read: ${path}`);
    }
  });
  assert.ok(facts);
  const answer = decide(facts, sha, 'owner');
  assert.equal(answer.act, expected, `${label}: ${answer.act} (${answer.why})`);
  console.log('PASS', label);
}

await check('empty review list', 'merge', {});
await check('first review page missing', 'wait', { pages: [null] });
await check('last review page missing on a draft', 'wait', { pages: [fullPage, null], draft: true });
await check('invalid page shape', 'wait', { pages: [{}] });
await check('last review page empty', 'merge', { pages: [fullPage, []] });
await check('changes requested on page two', 'owner', { pages: [fullPage, [objection]] });
await check('a later approval clears an objection', 'merge', { pages: [[objection, { ...objection, state: 'APPROVED' }]] });
await check('failed workflow with green jobs', 'owner', { flows: [failed] });
await check('cancelled workflow cannot mark a draft ready', 'owner', { flows: [{ ...failed, conclusion: 'cancelled' }], draft: true });
await check('unrecognized conclusion', 'wait', { flows: [{ ...failed, conclusion: 'unknown' }] });
await check('unfinished workflow', 'wait', { flows: [{ ...success, status: 'queued' }] });
await check('a rerun of the same run can pass', 'merge', { flows: [{ ...success, run_attempt: 2 }, failed] });
await check('a different run of the same name cannot clear a failure', 'owner', { flows: [failed, { ...success, id: 43, run_attempt: 2 }] });
await check('a passing workflow alone cannot replace checks', 'wait', { noJobs: true });
