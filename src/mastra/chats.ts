/**
 * The chats that Mastra has open in this server: which agents work, and which questions wait for the owner.
 *
 * Mastra keeps a chat open while it works or waits, and only this process can finish it. So what is listed
 * here is what a restart would lose. Questions from before the last restart are not listed: they lost their
 * agent then, and another restart changes nothing for them.
 */
import type { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';

type Controller = ReturnType<Mastra['listAgentControllers']>[string];
type Session = NonNullable<Awaited<ReturnType<Controller['getSession']>>>;
type About = (session: string) => Promise<{ orgId: string; userId: string; title: string } | undefined>;
export type ChatLine = { kind: 'agent' | 'question'; since: number; title: string; session?: string };

const WAITS: Record<string, string> = { ask_user: 'a question', submit_plan: 'a plan to approve', pull_request_ask_owner: 'a pull request to allow' };

export class Chats {
  readonly #about: About;
  readonly #background: () => ChatLine[];
  /** Mastra does not say since when something runs or waits, so the times are noted here. */
  readonly #open = new Map<string, { session: Session; since: number; asked: Map<string, number> }>();

  constructor(controllers: Controller[], about: About, background: () => ChatLine[] = () => []) {
    this.#about = about;
    this.#background = background;
    for (const controller of controllers) {
      controller.onSessionCreated(session => {
        const chat = { session, since: Date.now(), asked: new Map<string, number>() };
        this.#open.set(session.identity.getId(), chat);
        session.subscribe(event => {
          if (event.type === 'agent_start') chat.since = Date.now();
          if (event.type === 'tool_suspended' || event.type === 'tool_approval_required') chat.asked.set(event.toolCallId, Date.now());
        });
      });
      controller.onSessionDeleted(session => {
        const id = session.identity.getId();
        if (this.#open.get(id)?.session === session) this.#open.delete(id);
      });
    }
  }

  /**
   * Ends a question that nobody answered, the way the owner's page answers one, so that the chat goes on and the
   * page stops showing it as open. `words` is all that is said for the owner, and the caller has refused the action.
   * False when the question is not open here, for example because the owner's answer got there first, and `gone` when
   * the chat was deleted.
   */
  async close(id: string, call: string, words: string): Promise<boolean | 'gone'> {
    const about = await this.#about(id);
    if (!about) return 'gone';
    const session = this.#open.get(id)?.session;
    if (!session) return false;
    const claim = session.claimToolSuspension(call);
    if (!claim.accepted) return false;
    const requestContext = new RequestContext();
    // The chat goes on as its own owner, as after any answer.
    requestContext.set('user', { workosId: about.userId, organizationId: about.orgId });
    // This ends only when the agent stops again, so it is not waited for.
    void session
      .respondToToolSuspension({ address: claim.address, resumeData: words, requestContext })
      .catch(error => console.warn(`[chats] A question could not be closed. ${error instanceof Error ? error.message : error}`))
      .finally(() => session.releaseToolResponse(claim.claimKey));
    return true;
  }

  /** Whether the chat's turn goes on. Not after Stop, but still when Mastra only cuts a request off to add a message to it. */
  runs(id: string, thread: string): boolean {
    const session = this.#open.get(id)?.session;
    return session?.thread.getId() === thread && session.run.isRunning();
  }

  /**
   * Calls `came` when a message of the owner waits for the model's next step, also when it already does. Mastra gives such a
   * message to the model only when the step it is in ends. The answer stops the listening.
   */
  listen(id: string, thread: string, came: () => void): () => void {
    let stop = () => {};
    let over = false;
    const end = () => {
      over = true;
      stop();
    };
    const session = this.#open.get(id)?.session;
    if (!session) return end;
    void (async () => {
      const { stream, unsubscribe } = await session.machinery.getAgent().subscribeToThread({ resourceId: session.identity.getResourceId(), threadId: thread });
      stop = unsubscribe;
      if (over) return stop();
      for await (const part of stream as AsyncIterable<{ type: string; data?: { metadata?: { status?: string } } }>) {
        if (over) return;
        // One that is `queued` waits for the end of the whole turn, so the end of a step does not bring it.
        if (part.type !== 'data-user-message-pending' || part.data?.metadata?.status !== 'pending') continue;
        end();
        came();
      }
    })().catch(error => console.warn(`[chats] Messages of the owner are not seen while work goes on in the background. ${error instanceof Error ? error.message : error}`));
    return end;
  }

  async status(): Promise<ChatLine[]> {
    const lines: ChatLine[] = [];
    for (const [id, { session, since, asked }] of this.#open) {
      const waits = [...session.displayState.get().pendingSuspensions.values(), ...session.approval.list()];
      if (!waits.length && !session.run.isRunning() && !session.stream.isActive()) continue;
      // A title that cannot be read must not hide that something is going on.
      const title = (await this.#about(id).catch(() => undefined))?.title ?? 'A chat without a title';
      if (!waits.length) lines.push({ kind: 'agent', since, title, session: id });
      for (const { toolCallId, toolName } of waits) {
        lines.push({ kind: 'question', since: asked.get(toolCallId) ?? since, title: `${title}: ${WAITS[toolName] ?? `${toolName} to allow`}`, session: id });
      }
    }
    return lines.concat(this.#background());
  }
}
