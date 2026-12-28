/**
 * Give Git a head and its shallow object pack for new local clones. Git still talks to the
 * mirror, owns the checkout and writes a separate index and origin for each session. Neither
 * a session nor the user's working tree is ever the source of a template.
 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const env = {
  PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1',
};
const git = async (...args: string[]) => (await run('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
  env, timeout: 60_000,
})).stdout.trim();

async function build(mirror: string, folder: string, base: string, head: string) {
  const ref = join('refs', 'heads', base);
  const pack = join(folder, 'objects', 'pack');
  if (existsSync(join(folder, ref)) && readFileSync(join(folder, ref), 'utf8').trim() === head &&
      existsSync(join(folder, 'shallow')) && readFileSync(join(folder, 'shallow'), 'utf8').trim() === head &&
      !existsSync(join(folder, 'objects/info/alternates')) && existsSync(pack) &&
      readdirSync(pack).some(file => file.endsWith('.pack') && existsSync(join(pack, file.slice(0, -5) + '.idx')))) return;
  // One version per mirror. Only server-generated objects and refs reach Git's template
  // directory. In particular it contains no hooks, config, index, credentials or alternates.
  const temp = await mkdtemp(join(mirror, 'factory-build-'));
  try {
    // The head is the shallow boundary. Pack that commit, its trees and blobs directly
    // from the read-only mirror. No index or working tree is needed for this snapshot.
    const source = join(temp, 'snapshot.git');
    await git('init', '-q', '--bare', '--template=', source);
    await writeFile(join(source, 'shallow'), head + '\n');
    const child = run('/usr/bin/git', ['--git-dir', source, '-c', 'core.hooksPath=/dev/null', 'pack-objects',
      '--quiet', '--revs', '--window=0', '--compression=1', join(source, 'objects/pack/pack')], {
      env: { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES: join(mirror, 'objects') }, timeout: 60_000,
    });
    const stdin = child.child.stdin!;
    const written = finished(stdin);
    stdin.end(head + '\n');
    await Promise.all([child, written]);
    // Check the complete snapshot without access to the original object store.
    await git('--git-dir', source, 'fsck', '--connectivity-only', '--no-reflogs', '--no-dangling', head);
    const next = join(temp, 'new');
    await mkdir(join(next, 'refs', 'heads'), { recursive: true });
    // The validated snapshot is a Git template, not the temporary repo's ref database.
    // Supply its single loose branch ref even when Git defaults to reftable.
    await writeFile(join(next, ref), head + '\n');
    for (const part of ['objects', 'shallow']) await rename(join(source, part), join(next, part));
    await rm(folder, { recursive: true, force: true });
    await rename(next, folder);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

// Keep the template stable until the last Git child has finished reading it. A concurrent
// clone of a newer head can always take the normal path, without waiting for the old one.
type Lease = { key: string; ready: Promise<void>; readers: number };
const leases = new Map<string, Lease>();

export async function withCloneTemplate<T>(mirror: string, base: string, clone: (template?: string) => Promise<T>): Promise<T> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(base)) return clone();
  const head = await git('--git-dir', mirror, 'rev-parse', '--verify', `refs/heads/${base}^{commit}`).catch(() => '');
  if (!/^[a-f0-9]{40}$/.test(head)) return clone();
  const folder = join(mirror, 'factory-template');
  const key = `${base}:${head}`;
  let lease = leases.get(folder);
  if (lease && lease.key !== key) return clone();
  if (!lease) {
    lease = { key, ready: build(mirror, folder, base, head), readers: 0 };
    leases.set(folder, lease);
  }
  lease.readers++;
  try {
    const ready = await lease.ready.then(() => true, () => false);
    return await clone(ready ? folder : undefined);
  } finally {
    if (--lease.readers === 0) leases.delete(folder);
  }
}
