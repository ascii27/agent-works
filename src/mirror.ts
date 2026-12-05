import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Host } from "./host.ts";
import { KeyedMutex } from "./mutex.ts";

/**
 * Keeps a local copy of each agent's transcript so `readTimeline` can stay synchronous
 * when the transcript lives on the dev VM. Only whole lines are copied: a half-written
 * line (or half a multi-byte character) waits for the next sync.
 */
export class TranscriptMirror {
  private state = new Map<string, { remotePath: string; offset: number }>();
  private locks = new KeyedMutex();

  constructor(
    private host: Host,
    private dir: string,
  ) {}

  localPath(id: string): string {
    return join(this.dir, `${id}.jsonl`);
  }

  sync(id: string, remotePath: string | null): Promise<void> {
    if (!remotePath) return Promise.resolve();
    return this.locks.run(id, () => this.doSync(id, remotePath));
  }

  private async doSync(id: string, remotePath: string): Promise<void> {
    const size = await this.host.size(remotePath);
    if (size === null) return;
    let st = this.state.get(id);
    let restart = false;
    if (!st || st.remotePath !== remotePath || size < st.offset) {
      st = { remotePath, offset: 0 };
      restart = true;
    }
    if (size === st.offset && !restart) return;
    const text = await this.host.readFrom(remotePath, st.offset);
    const complete = text.slice(0, text.lastIndexOf("\n") + 1);
    const file = this.localPath(id);
    mkdirSync(this.dir, { recursive: true });
    if (restart) writeFileSync(file, complete);
    else if (complete) appendFileSync(file, complete);
    this.state.set(id, { remotePath, offset: st.offset + Buffer.byteLength(complete) });
  }
}
