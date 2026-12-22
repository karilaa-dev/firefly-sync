import { Database } from "bun:sqlite";
import {
  mkdirSync,
  chmodSync,
  writeFileSync,
  renameSync,
  existsSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { type Group } from "./shared/firefly";

export function initialHash(groups: Group[]) {
  const pairs = groups
    .flatMap((g) => g.attributes.transactions)
    .filter((j) => /^(mercury|paypal):/.test(j.external_id ?? ""))
    .map((j) => [j.external_id, String(j.transaction_journal_id)])
    .sort(([a], [b]) => (a! < b! ? -1 : a === b ? 0 : 1));
  return createHash("sha256").update(JSON.stringify(pairs)).digest("hex");
}

export class State {
  db: Database;
  private lock: Database;
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.lock = new Database(join(dir, "worker.lock.sqlite"), { create: true });
    try {
      this.lock.exec("BEGIN EXCLUSIVE");
      this.db = new Database(join(dir, "worker.sqlite"), { create: true });
      this.db.exec("CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
    } catch (error) {
      this.lock.close();
      throw error;
    }
  }
  get<T>(key: string): T | undefined {
    const result = this.db.query<{ value: string }, [string]>("SELECT value FROM state WHERE key=?").get(key);
    return result ? JSON.parse(result.value) : undefined;
  }
  set(key: string, value: unknown) {
    this.db.run("INSERT OR REPLACE INTO state VALUES (?,?)", [key, JSON.stringify(value)]);
  }
  // Only called between scans. Keep local daily snapshots on the state volume.
  snapshot(now: number) {
    const prefix = new Date(now).toISOString().slice(0, 10);
    const out = join(this.dir, "snapshots");
    mkdirSync(out, { recursive: true, mode: 0o700 });
    for (const name of ["worker", "mercury", "paypal", "paypal-progress"]) {
      const src = join(this.dir, name + ".sqlite");
      const dst = join(out, prefix + "-" + name + ".sqlite");
      if (!existsSync(src) || existsSync(dst)) continue;
      const db = new Database(src, { readonly: true });
      const tmp = dst + "." + crypto.randomUUID() + ".tmp";
      try {
        db.query("VACUUM INTO ?").run(tmp);
      } finally {
        db.close();
      }
      chmodSync(tmp, 0o600);
      const copy = new Database(tmp, { readonly: true });
      try {
        if (copy.query<{ quick_check: string }, []>("PRAGMA quick_check").get()?.quick_check !== "ok")
          throw new Error("Bad snapshot");
      } finally {
        copy.close();
      }
      renameSync(tmp, dst);
      const prior = readdirSync(out)
        .filter((f) => /^\d{4}-\d\d-\d\d-/.test(f) && f.slice(11) === name + ".sqlite")
        .sort();
      for (const f of prior.slice(0, -14)) unlinkSync(join(out, f));
    }
  }
  status(report: object) {
    const dst = join(this.dir, "status.json");
    writeFileSync(dst + ".tmp", JSON.stringify(report) + "\n", { mode: 0o600 });
    renameSync(dst + ".tmp", dst);
  }
  close() {
    this.db.close();
    this.lock.close();
  }
}
