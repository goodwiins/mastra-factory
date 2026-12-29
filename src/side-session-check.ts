/**
 * Checks that a chat can start side sessions: from a repository that is no longer in its factory's environment, and
 * with a model named without its provider. Both come from `patches/@mastra__factory@0.35.1.patch`, so this also fails
 * when a new version of Mastra drops the patch. Everything is made up. No network, no login.
 *
 * Usage: node side-session-check.mjs
 */
import { SourceControlStorageInMemory } from '@mastra/factory/storage/domains/source-control/inmemory';
import { createSourceControlSessionLookup } from '@mastra/factory/session/factory-session';
import { createFactorySessionTools } from '@mastra/factory/tools/session-tools';

let bad = 0;
const ok = (name: string, good: unknown, detail: unknown = '') => {
  if (!good) bad++;
  console.log(good ? 'PASS' : 'FAIL', name, good ? '' : JSON.stringify(detail));
};

const orgId = 'org', userId = 'owner', factoryProjectId = 'factory', chat = 'chat';
const OWN = 'anthropic/claude-opus-5-6', MAC = 'claude-code/opus-my-mac';
const model = (id: string) => ({ id, provider: id.split('/')[0]!, modelName: id.split('/').slice(1).join('/'), hasApiKey: true });

/** A factory with two repositories, and a chat that was opened in the second one. */
async function factory({ inEnvironment, models = [OWN, MAC], tenantCatalog }: { inEnvironment: boolean; models?: string[]; tenantCatalog?: object }) {
  const control = new SourceControlStorageInMemory('swe-factory');
  const installation = await control.installations.upsert({ orgId, connectedByUserId: userId, externalId: 'this-mac' });
  const connection = await control.connections.create({ orgId, factoryProjectId, installationId: installation.id, createdByUserId: userId });
  const link = async (name: string, defaultBranch: string) => {
    const { id } = await control.repositories.upsert({ orgId, input: { installationId: installation.id, externalId: name, slug: `this-mac/${name}`, defaultBranch } });
    return control.projectRepositories.link({ orgId, connectionId: connection.id, repositoryId: id });
  };
  const first = await link('first', 'develop'), second = await link('second', 'main');
  if (!inEnvironment) await control.projectRepositories.update({ orgId, id: second.id, input: { inEnvironment: false } });
  await control.sessions.create({ sessionId: chat, projectRepositoryId: second.id, factoryProjectId, orgId, userId, branch: 'user/chat', baseBranch: 'main', visibility: 'private' });

  const used: string[] = [];
  const live = {
    model: { get: () => MAC, switch: async (id: string) => void used.push(id) },
    subagents: { model: { set: async () => {} } },
    state: { get: () => ({}), set: async () => {} },
    thread: { getId: () => chat, requireId: () => 'side', rename: async () => {}, setSetting: async () => {} },
    sendSignal: () => ({ accepted: Promise.resolve() }),
  };
  const controller = {
    // Otherwise Mastra asks the internet for its own models too.
    gatewayServedByHost: true,
    listAvailableModels: async () => models.map(model),
    getSession: async () => live,
    createSession: async () => live,
    queryThreadById: async () => ({ resourceId: chat }),
    setThreadModel: async ({ modelId }: { modelId: string }) => (used.push(modelId), { live: true }),
  };
  const tools = createFactorySessionTools(
    { orgId, userId, factoryProjectId, sessionId: chat, threadId: chat, interactive: true } as never,
    {
      sessions: createSourceControlSessionLookup([control] as never),
      sessionModel: { projects: { getById: async () => ({ id: factoryProjectId, orgId, modelScope: 'hybrid' }) }, tenantCatalog },
      messaging: async () => ({ controller }),
      workItems: { findActiveRunBindingForSession: async () => null, findRunBindingByThread: async () => null },
    } as never,
  ) as unknown as Record<string, { execute: (input: object, context: object) => Promise<unknown> }>;
  const call = async (name: string, input: object) => {
    try {
      return { result: await tools[name]!.execute(input, {}), error: '' };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  };
  const started = () => control.sessionsRows.filter(({ originSessionId }) => originSessionId === chat);
  return { call, started, used, first, second };
}

const normal = await factory({ inEnvironment: true });
const plain = await normal.call('factory_start_session', { prompt: 'look' });
ok('a chat in an environment repository starts a side session there', !plain.error && normal.started()[0]?.projectRepositoryId === normal.second.id, plain);
ok("and it gets the chat's own model", normal.used.at(-1) === MAC, normal.used);

const removed = await factory({ inEnvironment: false });
const side = await removed.call('factory_start_session', { prompt: 'look', model: OWN });
ok('so does a chat whose repository left the environment', !side.error && removed.started()[0]?.projectRepositoryId === removed.second.id, side);
ok("on that repository's own base branch", removed.started()[0]?.baseBranch === 'main', removed.started());

const bare = await factory({ inEnvironment: true });
const short = await bare.call('factory_start_session', { prompt: 'look', model: 'claude-opus-5-6' });
ok('a model without its provider is found', !short.error && bare.used.at(-1) === OWN, { short, used: bare.used });
bare.used.length = 0;
const moved = await bare.call('factory_switch_session_model', { sessionId: chat, modelId: 'claude-opus-5-6' });
ok('also when a session switches models', !moved.error && bare.used.at(-1) === OWN, moved);

const before = bare.started().length;
const unknown = await bare.call('factory_start_session', { prompt: 'look', model: 'claude-opus-9' });
ok('a model that nobody has is still refused', /^Unknown model claude-opus-9\./.test(unknown.error), unknown);
ok('and starts nothing', bare.started().length === before, bare.started());

const two = await factory({ inEnvironment: true, models: [OWN, 'other/claude-opus-5-6'] });
const either = await two.call('factory_start_session', { prompt: 'look', model: 'claude-opus-5-6' });
ok('a model that two providers have is refused, not guessed', /^Several providers have claude-opus-5-6\..*anthropic\/claude-opus-5-6, other\/claude-opus-5-6/.test(either.error) && !two.started().length, either);

// Some providers sell another one's models, under names such as `openrouter/anthropic/claude-opus-5-6`.
const resold = await factory({ inEnvironment: true, models: [`openrouter/${OWN}`, MAC] });
for (const [name, input] of [['factory_start_session', { prompt: 'look', model: OWN }], ['factory_switch_session_model', { sessionId: chat, modelId: OWN }]] as const) {
  const other = await resold.call(name, input);
  ok(`${name} does not take a named provider's model from another provider`, other.error.startsWith(`Unknown model ${OWN}.`) && !resold.used.length && !resold.started().length, { other, used: resold.used });
}

// The running factory makes its list in another way: from the owner's stored keys, and from custom providers such as `claude-code`.
const stored = await factory({
  inEnvironment: false,
  models: [OWN, 'openai/gpt-made-up'],
  tenantCatalog: {
    credentials: { listCredentials: async () => [{ scope: 'user', provider: 'anthropic', credential: { type: 'api_key', key: 'made-up' } }] },
    customProviders: { ensureReady: async () => {}, list: async () => [{ providerId: 'claude-code', url: 'http://127.0.0.1:1/v1', userId, models: ['opus-my-mac'] }] },
  },
});
const listed = await stored.call('factory_switch_session_model', { sessionId: chat });
ok('with stored keys, the list has the models of those keys and of custom providers', JSON.stringify((listed.result as { models?: string[] })?.models) === JSON.stringify([OWN, MAC]), listed);
for (const [wanted, id] of [['claude-opus-5-6', OWN], ['opus-my-mac', MAC], [MAC, MAC], [undefined, MAC]] as const) {
  stored.used.length = 0;
  const one = await stored.call('factory_start_session', { prompt: 'look', model: wanted });
  ok(`there ${wanted ?? 'no model'} starts a side session on ${id}`, !one.error && stored.used.at(-1) === id, { one, used: stored.used });
}
const keyless = await stored.call('factory_start_session', { prompt: 'look', model: 'openai/gpt-made-up' });
ok('and a model without a key is refused', /^Model openai\/gpt-made-up exists, but/.test(keyless.error), keyless);

console.log(bad ? `${bad} FAILED` : 'all passed');
process.exit(bad ? 1 : 0);
