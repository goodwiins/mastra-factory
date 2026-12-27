/** Linear as a read-only source of new work. */
import { LinearIntegration } from '@mastra/factory/integrations/linear/integration';

type Options = { clientId: string; clientSecret: string; engineIssues: () => ReadonlySet<string> };

export class ReadOnlyLinear extends LinearIntegration {
  constructor({ engineIssues, ...credentials }: Options) {
    super(credentials);
    const { listItems, listIssues } = this.intake;
    // Issues the engine already has are on the Jobs board. Showing them here invites doing them twice.
    this.intake.listItems = async input => {
      const known = engineIssues();
      const page = await listItems(input);
      return { ...page, items: page.items.filter(({ metadata }) => !known.has(String(metadata?.identifier))) };
    };
    // The import that runs every few minutes uses this call.
    this.intake.listIssues = async input => {
      const known = engineIssues();
      const page = await listIssues(input);
      return { ...page, issues: page.issues.filter(({ identifier }) => !known.has(identifier)) };
    };
  }

  /** Mastra also asks to write comments and issues. Linear refuses both for a read-only token. */
  override buildAuthorizeUrl(state: string, redirectUri: string) {
    const url = new URL(super.buildAuthorizeUrl(state, redirectUri));
    url.searchParams.set('scope', 'read');
    return url.toString();
  }
}
