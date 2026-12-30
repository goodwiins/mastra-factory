/**
 * Local entry for the factory: one person, this Mac, one local account.
 *
 * Based on Mastra's self-hosted template (Apache 2.0). Changed: email and
 * password instead of WorkOS, a GitHub App that only reads, and a local database file. start.sh gives it a home folder of its
 * own, so it finds no login, repository or job of this Mac's user.
 */
import { join } from 'node:path';

import { MastraAuthBetterAuth } from '@mastra/auth-better-auth';
import { Mastra } from '@mastra/core/mastra';
import { createFactorySecretEncryption, MastraFactory } from '@mastra/factory';
import { LibSQLFactoryStorage } from '@mastra/libsql';

import { Chats } from './chats.js';
import { ClaudeCode } from './claude-code.js';
import { ReadOnlyGithub } from './github-app.js';
import { LockedSandbox } from './locked-sandbox.js';
import { ReadOnlyLinear } from './linear.js';
import { SweFactory } from './swe-factory.js';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing. Run ./start.sh. It keeps this server apart from your own logins.`);
  return value;
}
const data = setting('FACTORY_DATA');
const storage = new LibSQLFactoryStorage({ id: 'factory-storage', url: `file:${join(data, 'factory.db')}` });
const claude = new ClaudeCode({
  data,
  secret: setting('STATE_SECRET'),
  port: Number(process.env.CLAUDE_PORT ?? 4113),
  projects: (session, use) => engine.placesOf(session, use),
  chats: { close: (...question) => chats.close(...question), status: () => chats.status(), runs: (...chat) => chats.runs(...chat), listen: (...chat) => chats.listen(...chat) },
});
const engine: SweFactory = new SweFactory({
  data,
  factories: [
    { name: 'NOUS', projects: ['nous'], linear: 'NOUS' },
    { name: 'SWE Factory', projects: ['swe-factory', 'swe-factory-app', 'mastra-factory'], linear: 'SWE Factory' },
  ],
  folders: [
    {
      name: 'nous',
      path: '~/development/RAG_system',
      base: 'develop',
      github: 'goodwiins/NOUS-Research-Assistant',
    },
    {
      name: 'swe-factory',
      path: '~/development/swe-factory',
      base: 'main',
      github: 'goodwiins/swe-factory',
    },
    {
      name: 'swe-factory-app',
      path: '~/development/swe-factory-app',
      base: 'main',
      github: 'goodwiins/swe-factory-app',
    },
    // Keep session worktrees outside the running server and its private data folder.
    {
      name: 'mastra-factory',
      path: '~/development/mastra-factory-source',
      base: 'main',
      github: 'goodwiins/mastra-factory',
    },
  ],
  linear: async owner =>
    (await linear[0]?.intake.listSources(owner)) ?? [],
  connected: owner => claude.register(storage, owner),
});
// Present once connect-linear.sh has run.
const linear: ReadOnlyLinear[] = process.env.LINEAR_CLIENT_ID
  ? [
      new ReadOnlyLinear({
        clientId: process.env.LINEAR_CLIENT_ID,
        clientSecret: setting('LINEAR_CLIENT_SECRET'),
        taken: () => engine.issues(),
      }),
    ]
  : [];
// Present once connect-github.mjs has run.
const github = process.env.GITHUB_APP_ID
  ? [
      new ReadOnlyGithub({
        appId: process.env.GITHUB_APP_ID,
        slug: setting('GITHUB_APP_SLUG'),
        clientId: setting('GITHUB_APP_CLIENT_ID'),
        clientSecret: setting('GITHUB_APP_CLIENT_SECRET'),
        privateKey: setting('GITHUB_APP_PRIVATE_KEY'),
      }),
    ]
  : [];

export const factory = new MastraFactory({
  configVersion: 'factory-local-v1',
  auth: new MastraAuthBetterAuth({
    secret: setting('SESSION_SECRET'),
    signUpEnabled: process.env.FIRST_ACCOUNT === '1',
  }),
  secretEncryption: createFactorySecretEncryption({
    primary: { id: 'v1', key: Buffer.from(setting('ENCRYPTION_KEY'), 'base64') },
  }),
  storage,
  integrations: [engine, ...linear, ...github],
  tools: engine.tools(),
  boardEngine: context => engine.boardEngine(context),
  sandbox: new LockedSandbox({ data, projects: () => engine.projects() }),
  publicUrl: process.env.MASTRACODE_PUBLIC_URL,
  stateSecret: setting('STATE_SECRET'),
});

const prepared = await factory.prepare();

// `mastra build` needs this literal here.
export const mastra = new Mastra({
  ...prepared,
  storage: prepared.storage,
  pubsub: prepared.pubsub,
  workers: prepared.workers,
  workflows: prepared.workflows,
});

// Before any chat is opened, so that none is missed.
const chats: Chats = new Chats(Object.values(mastra.listAgentControllers()), session => engine.about(session), () => engine.reviewStatus());

await factory.finalize();
await claude.start();
await engine.start();
