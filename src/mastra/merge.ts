/**
 * Merges a pull request that a review on this Mac approved, when nothing speaks against it.
 *
 * The rules come from the retired SWE factory: only the exact commit that was reviewed, every check green,
 * no code that changed underneath it, one merge at a time, and a second reviewer from another company who
 * agrees (`second.ts`). What can reach the real database, the servers,
 * the secrets or the checks themselves always waits for the owner.
 *
 * It is off until the data folder's merge.json says otherwise: `try` only logs what it would do, `on` does it.
 * `./merge.sh` shows and changes that.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { LocalReviews, Verdict } from './review.js';
import { blocking, type Second } from './second.js';

export type MergeFacts = {
  repositoryId: number;
  open: boolean;
  draft: boolean;
  /** Whether its branch is in the same repository, and it goes into the main branch. */
  own: boolean;
  author: string | null;
  title: string;
  body: string;
  labels: string[];
  headSha: string;
  /** GitHub's own answer, such as `clean`, `blocked`, `dirty` or `unknown`. */
  state: string;
  /** Every file it changes, with old names too. Nothing when the list is not complete. */
  files?: string[];
  checks: { name: string; state: 'green' | 'pending' | 'failed' }[];
  /** Stable identities of the reported jobs, statuses and workflow attempts. */
  ciRevision?: string[];
  /** People who asked for changes on GitHub and have not taken that back. */
  objections?: string[];
  /** The files that changed in the main branch since this branch left it. Nothing when the list is not complete. */
  moved?: string[];
};
export type Check = { id: number; name: string; conclusion: string | null; app?: { id: number } | null };
export type MergeOptions = {
  data: string;
  reviews: Pick<LocalReviews, 'approved' | 'verdicts'>;
  /** The commit that the reviewer approved, when its card waits in Review and nobody works on it. */
  commit: (externalId: string, verdicts: Verdict[]) => Promise<string | undefined>;
  facts: (sourceId: string, number: string, confirming?: boolean) => Promise<MergeFacts | undefined>;
  owner: () => Promise<string>;
  /** What the second reviewer says about this commit. It does not wait for a review that still runs. */
  second: (sourceId: string, number: string, commit: string) => Promise<Second>;
  ready: (sourceId: string, number: string) => Promise<void>;
  merge: (sourceId: string, number: string, commit: string) => Promise<void>;
};
type Answer = { act: 'merge' | 'ready' | 'wait' | 'owner'; why: string };

/** A merge of these changes more than the code: the real database, servers, secrets, checks, or the agents' own rules. */
const OWNERS = [
  /(^|\/)(migrations?|alembic|supabase|prisma)\//i,
  /\.(sql|sh)$/i,
  // Every hidden file or folder at the top holds settings of some tool.
  /^\./,
  /^(payload|codex|infrastructure|deployment|config|nginx|monitoring)\//i,
  /(^|\/)(terraform|helm|kubernetes|k8s|charts|ci|deploy|docker|hooks|skills|secrets?)\//i,
  /(^|\/)(Dockerfile[^/]*|[^/]*\.dockerfile|(docker-)?compose[^/]*\.ya?ml|docker-bake\.hcl|Makefile|CODEOWNERS|vercel\.json|trigger\.config\.\w+|codecov\.yml|AGENTS(\.override)?\.md|CLAUDE(\.local)?\.md|SKILL\.md|hooks\.json)$/i,
  /(^|\/)\.(env|infisical|gitleaks|pre-commit|npmrc|argocd|coderabbit)[^/]*$/i,
  /(^|\/)[^/]*(secret|credential|deploy)[^/]*\.(sh|ya?ml|json|toml|env)$/i,
];
/** Text that makes GitHub skip the checks of the commit it is in. */
const SKIPS = /\[(skip ci|ci skip|no ci|skip actions|actions skip)\]|^skip-checks\s*:\s*true\b/im;

const GREEN = /^(success|skipped|neutral)$/;
const FAILED = /^(failure|error|timed_out|startup_failure|action_required|cancelled|stale)$/;
export const judge = (result: unknown): MergeFacts['checks'][number]['state'] =>
  typeof result !== 'string' ? 'pending' : GREEN.test(result) ? 'green' : FAILED.test(result) ? 'failed' : 'pending';

/** A cancelled check does not count when the same one ran again later. */
export const replaced = (check: Check, checks: Check[]) =>
  check.conclusion === 'cancelled' && check.app != null &&
  checks.some(({ name, app, id }) => name === check.name && app?.id === check.app?.id && id > check.id);

/** What to do with an approved pull request. Anything unclear waits. */
export function decide(facts: MergeFacts, commit: string, owner: string): Answer {
  const wait = (why: string): Answer => ({ act: 'wait', why });
  const ask = (why: string): Answer => ({ act: 'owner', why });
  if (facts.headSha.toLowerCase() !== commit.toLowerCase()) return ask('It has commits that were not reviewed.');
  if (!facts.own) return ask('It comes from another repository or does not go into the main branch.');
  if (facts.author?.toLowerCase() !== owner.toLowerCase()) return ask('Someone else opened it.');
  if (facts.labels.some(label => /^(hold|do[ -]not[ -]merge|wip)$/i.test(label))) return ask('A label holds it.');
  if (!facts.objections) return wait('The GitHub reviews could not be read in full.');
  if (facts.objections.length) return ask(`${facts.objections.join(', ')} asked for changes on GitHub.`);
  if (SKIPS.test(`${facts.title}\n${facts.body}`)) return ask('Its text would make GitHub skip the checks.');
  if (!facts.files?.length) return ask('The list of changed files could not be read in full.');
  const sensitive = facts.files.find(file => OWNERS.some(pattern => pattern.test(file)));
  if (sensitive) return ask(`It changes ${sensitive}.`);
  const failed = facts.checks.filter(({ state }) => state === 'failed').map(({ name }) => name);
  if (failed.length) return ask(`Failed checks: ${failed.join(', ')}.`);
  if (!facts.checks.length) return wait('No check has reported yet.');
  if (facts.checks.some(({ state }) => state === 'pending')) return wait('Checks still run.');
  if (facts.state === 'dirty') return ask('It has conflicts.');
  if (!facts.moved) return ask('What changed in the main branch since could not be read in full.');
  const touched = facts.files.find(file => facts.moved!.includes(file));
  if (touched) return ask(`The main branch changed ${touched} too since the checks ran. Update the branch first.`);
  // Marking it ready can start more checks, so the merge waits for the next round.
  if (facts.draft) return { act: 'ready', why: 'Approved and green.' };
  if (facts.state !== 'clean') return wait(`GitHub does not allow it yet (${facts.state}).`);
  return { act: 'merge', why: 'Approved and green.' };
}

const AGAIN = 60 * 60_000;

/** What the second reviewer's opinion means for a pull request that is otherwise ready. */
export function agreed(second: Second): Answer | undefined {
  if (second.state === 'approved') return undefined;
  if (second.state === 'running') return { act: 'wait', why: 'The second review still runs.' };
  if (second.state === 'failed') return { act: 'owner', why: `The second review did not work: ${second.why}` };
  const problems = second.opinion.findings.filter(blocking).map(({ severity, file, line, problem }) => `[${severity}] ${file}:${line} ${problem}`);
  return { act: 'owner', why: `${second.opinion.model} found ${problems.length === 1 ? 'a problem' : `${problems.length} problems`}: ${problems.join(' ')}` };
}

/** Read each time, so that `merge.sh off` counts at once. */
export function mergeMode(data: string): 'off' | 'try' | 'on' {
  try {
    const { mode } = JSON.parse(readFileSync(join(data, 'merge.json'), 'utf8'));
    return mode === 'on' || mode === 'try' ? mode : 'off';
  } catch {
    return 'off';
  }
}

/** merge.sh replaces the settings file. A round interrupted by off must stay stopped even after on. */
export function mergeSetting(data: string) {
  const path = join(data, 'merge.json');
  const revision = () => {
    try {
      const { dev, ino, ctimeNs, mtimeNs } = statSync(path, { bigint: true });
      return `${dev}:${ino}:${ctimeNs}:${mtimeNs}`;
    } catch {
      return undefined;
    }
  };
  const initial = revision();
  if (!initial) return;
  const mode = mergeMode(data);
  if (mode === 'off') return;
  return { mode, current: () => revision() === initial };
}

export class Merger {
  readonly #options: MergeOptions;
  /** What was last said about each pull request, so that the log has each thing once. */
  readonly #said = new Map<string, string>();
  /** When a pull request was seen closed. It is looked at again after an hour, in case it was opened again. */
  readonly #closed = new Map<string, number>();
  /** Try unfailed PRs first, then the least recently failed one. */
  readonly #failed = new Map<string, number>();
  #failureOrder = 0;
  #busy = false;

  constructor(options: MergeOptions) {
    this.#options = options;
  }

  #say(name: string, text: string) {
    if (this.#said.get(name) === text) return;
    this.#said.set(name, text);
    const folder = join(this.#options.data, 'logs');
    if (!existsSync(folder)) mkdirSync(folder, { recursive: true });
    appendFileSync(join(folder, 'merges.log'), `${new Date().toISOString()} ${name} ${text.replace(/\s+/g, ' ')}\n`, { mode: 0o600 });
  }

  /** Looks at every approved pull request, and merges at most one: the next one is judged on the new main branch. */
  async round() {
    if (this.#busy) return;
    // Never upgrade a trial in flight. A changed setting starts with a fresh round.
    const setting = mergeSetting(this.#options.data);
    if (!setting) return;
    const { mode, current } = setting;
    this.#busy = true;
    try {
      const { reviews, commit, facts: read, owner, ready, merge, second } = this.#options;
      const all = reviews.approved().map(one => ({ ...one, name: `${one.sourceId}#${one.pullRequestId}` }));
      all.sort((a, b) => (this.#failed.get(a.name) ?? 0) - (this.#failed.get(b.name) ?? 0));
      for (const { sourceId, pullRequestId, verdicts, name } of all) {
        if (!current()) return;
        if (Date.now() - (this.#closed.get(name) ?? 0) < AGAIN) continue;
        let merging = false;
        try {
          const facts = await read(sourceId, pullRequestId);
          if (!current()) return;
          if (!facts) {
            this.#say(name, 'waits: GitHub did not return the pull request.');
            continue;
          }
          if (!facts.open) {
            this.#failed.delete(name);
            this.#closed.set(name, Date.now());
            continue;
          }
          const externalId = `github:${facts.repositoryId}:pull-request:${pullRequestId}`;
          const unchanged = () => isDeepStrictEqual(verdicts, reviews.verdicts({ sourceId, pullRequestId }));
          const commitId = unchanged() && await commit(externalId, verdicts);
          if (!current()) return;
          if (!commitId) {
            this.#say(name, 'waits: No approval by the reviewer counts now, or someone still works on it.');
            continue;
          }
          const login = await owner();
          let { act, why } = decide(facts, commitId, login);
          if (!current()) return;
          // Asked also when the merge waits for the owner anyway: both opinions help with that decision.
          if (facts.headSha.toLowerCase() === commitId.toLowerCase()) {
            const other = agreed(await second(sourceId, pullRequestId, commitId));
            if (!current()) return;
            if (other && (act === 'ready' || act === 'merge')) ({ act, why } = other);
            else if (act === 'owner') why += other ? ` ${other.why}` : ' Both reviewers approved it.';
          }
          if (act === 'wait') this.#say(name, `waits: ${why}`);
          if (act === 'owner') this.#say(name, `needs you: ${why}`);
          if (act !== 'ready' && act !== 'merge') continue;
          // A matching head alone cannot detect a new hold, review or check. Ready
          // has no head condition at all. Never change actions mid-round.
          if (mode === 'on') {
            const latest = await read(sourceId, pullRequestId, true);
            if (!current()) return;
            if (!latest?.open || latest.repositoryId !== facts.repositoryId) {
              this.#say(name, 'waits: Could not confirm the same open pull request on GitHub.');
              continue;
            }
            const fresh = decide(latest, commitId, login);
            if (fresh.act !== act) {
              if (fresh.act === 'owner') this.#say(name, `needs you: ${fresh.why}`);
              else this.#say(name, `waits: ${fresh.act === 'wait' ? fresh.why : 'Draft status changed during this round.'}`);
              continue;
            }
            if (!isDeepStrictEqual(latest.ciRevision, facts.ciRevision)) {
              this.#say(name, 'waits: The reported checks changed during this round.');
              continue;
            }
          }
          // A run may have started or the card moved during the other reads. Check
          // the verdict file synchronously after the last await, including for drafts.
          if (await commit(externalId, verdicts) !== commitId || !unchanged()) {
            this.#say(name, 'waits: The review changed or a run started during this round.');
            continue;
          }
          if (!current()) return;
          if (mode === 'try') {
            this.#say(name, act === 'ready' ? 'would be marked ready, then merged' : `would be merged at ${commitId}`);
            continue;
          }
          if (act === 'ready') {
            await ready(sourceId, pullRequestId);
            this.#say(name, 'marked ready for review');
            continue;
          }
          merging = true;
          await merge(sourceId, pullRequestId, commitId);
          this.#failed.delete(name);
          this.#say(name, `MERGED at ${commitId}`);
          return;
        } catch (error) {
          this.#say(name, `failed: ${error instanceof Error ? error.message : error}`);
          if (merging) {
            // GitHub may have merged it all the same, so nothing else is merged in this round.
            this.#failed.set(name, ++this.#failureOrder);
            return;
          }
        }
      }
    } finally {
      this.#busy = false;
    }
  }
}
