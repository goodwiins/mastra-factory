/** The bridge and worktree preparation run in the same Factory process. */
export class CopyBusy extends Error {
  constructor() {
    super('Another session of this card is working in the same copy. Wait until it is done. Or open its chat, and answer its question or press Stop while it works. Then send the message again.');
  }
}

/** Reserve the entire set before changing any files. Side chats of the same
 * session can share a copy, and each holds it until its own worker finishes. */
export class CopyUse {
  static readonly #active = new Set<CopyUse>();
  readonly #paths = new Set<string>();

  constructor(readonly session: string) {}

  static busy(paths: string[], session?: string) {
    for (const other of CopyUse.#active) {
      if (other.session !== session && paths.some(path => other.#paths.has(path))) return true;
    }
    return false;
  }

  reserve(paths: string[]) {
    if (CopyUse.busy(paths, this.session)) throw new CopyBusy();
    for (const path of paths) this.#paths.add(path);
    CopyUse.#active.add(this);
  }

  release() {
    CopyUse.#active.delete(this);
  }
}
