/** GitHub as a read-only source of new work. */
import { GithubIntegration, type GithubIntegrationConfig } from '@mastra/factory/integrations/github/integration';

const refuse = async (): Promise<never> => {
  throw new Error('This GitHub connection only reads. Publishing goes through the owner.');
};
const WRITES = [
  'createPullRequest', 'updatePullRequest', 'closePullRequest', 'mergePullRequest',
  'createComment', 'updateComment', 'deleteComment',
  'createReview', 'updateReview', 'submitReview', 'dismissReview', 'deletePendingReview',
  'createReviewComment', 'updateReviewComment', 'deleteReviewComment',
  'requestReviewers', 'removeRequestedReviewers', 'resolveReviewThread', 'publishCommitCheck',
] as const;

/** The GitHub App has read permissions only, so GitHub refuses writes too. This says so before anything is sent. */
export class ReadOnlyGithub extends GithubIntegration {
  constructor(config: GithubIntegrationConfig) {
    super(config);
    for (const name of WRITES) Object.assign(this.versionControl, { [name]: refuse });
    Object.assign(this.intake, { createComment: refuse, updateIssue: refuse });
    // Sessions work in this Mac's folders. Without this, a session could get a GitHub token.
    this.versionControl.getRepositoryAccess = async () => {
      throw new Error('Choose the "This Mac" repository. The GitHub connection only brings in issues.');
    };
  }

  override addIssueLabels = refuse;
  override removeIssueLabel = refuse;
  override upsertFactoryTriageComment = refuse;
  /** Agents get no tools from it. */
  override sessionTools() {
    return {};
  }
  override async postToolObserver() {}
}
