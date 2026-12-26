/**
 * Local entry for the factory: one person, this Mac, one local account.
 *
 * Based on Mastra's self-hosted template (Apache 2.0). Changed: email and
 * password instead of WorkOS, no GitHub App, and a local database file. start.sh gives it a home folder of its
 * own, so it finds no login, repository or job of this Mac's user.
 */
import { join } from 'node:path';

import { MastraAuthBetterAuth } from '@mastra/auth-better-auth';
import { Mastra } from '@mastra/core/mastra';
import { createFactorySecretEncryption, MastraFactory } from '@mastra/factory';
import { LibSQLFactoryStorage } from '@mastra/libsql';

import { ClaudeCode } from './claude-code.js';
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
  projects: session => engine.projectsOf(session),
});
const engine: SweFactory = new SweFactory({
  data,
  profiles: process.env.ENGINE_PROFILES,
  dashboard: process.env.ENGINE_DASHBOARD,
  factories: [
    { name: 'NOUS', projects: ['nous'], linear: 'NOUS' },
    { name: 'SWE Factory', projects: ['swe-factory', 'swe-factory-app'], linear: 'SWE Factory' },
  ],
  folders: [
    {
      name: 'swe-factory-app',
      path: '~/development/swe-factory-app',
      base: 'main',
      github: 'goodwiins/swe-factory-app',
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
        engineIssues: () => engine.issues(),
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
  integrations: [engine, ...linear],
  tools: engine.tools(),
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

await factory.finalize();
await claude.start();
await engine.start(factory);
