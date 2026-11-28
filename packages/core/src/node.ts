// Node.js file system storage. Separate entry point (`@wirewright/core/node`) so the
// main entry stays usable in the browser.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { ProjectStorage } from './storage.js';

let tempCounter = 0;

/** Reads and writes inside one project folder; paths that leave the folder are rejected. */
export class NodeProjectStorage implements ProjectStorage {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  async read(path: string): Promise<string | undefined> {
    try {
      return await readFile(this.#resolve(path), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  readonly #writing = new Map<string, Promise<void>>();

  /**
   * Writes to a temporary file first, so a watching editor never sees a half-written file.
   * Writes of the same file run one after the other: the last one called wins.
   */
  write(path: string, content: string): Promise<void> {
    let target: string;
    try {
      target = this.#resolve(path);
    } catch (error) {
      return Promise.reject(error as Error);
    }
    const previous = this.#writing.get(target) ?? Promise.resolve();
    const queued = previous.then(() => this.#write(target, content));
    const settled = queued.then(
      () => undefined,
      () => undefined,
    );
    this.#writing.set(target, settled);
    void settled.then(() => {
      if (this.#writing.get(target) === settled) this.#writing.delete(target);
    });
    return queued;
  }

  async #write(target: string, content: string): Promise<void> {
    await mkdir(dirname(target), { recursive: true });
    // Unique per write: two overlapping writes of the same file must not share a temp file.
    const temp = `${target}.${process.pid}.${++tempCounter}.tmp`;
    try {
      await writeFile(temp, content, 'utf8');
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async remove(path: string): Promise<void> {
    await rm(this.#resolve(path), { force: true });
  }

  #resolve(path: string): string {
    const full = resolve(this.root, path);
    const rel = relative(this.root, full);
    if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      throw new Error(`Path "${path}" is outside the project folder`);
    }
    return full;
  }
}

export * from './index.js';
