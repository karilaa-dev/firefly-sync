import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";

type Observation = { key: string; signature: string; status: string; components: string[] };
type Bindings = Map<string, string | null>;
function bindings(path: string): Bindings {
  if (!existsSync(path)) return new Map();
  const db = new Database(path, { readonly: true });
  try {
    if (!db.query("SELECT name FROM sqlite_master WHERE name='imports'").get()) return new Map();
    return new Map(
      db
        .query<{ key: string; journal_id: string | null }, []>("SELECT key,journal_id FROM imports")
        .all()
        .map((r) => [r.key, r.journal_id]),
    );
  } finally {
    db.close();
  }
}

function precheck(path: string, observations: Observation[], known: Bindings) {
  const db = existsSync(path) ? new Database(path, { readonly: true }) : undefined;
  try {
    // Older runs wrote source_events before submitting any journal. Treat those rows as
    // evidence only if the destination state also has a submitted or uncertain component.
    const has = (table: string) => db?.query("SELECT name FROM sqlite_master WHERE name=?").get(table);
    const legacy = has("source_events")
      ? db!.query<{ signature: string }, [string]>("SELECT signature FROM source_events WHERE key=?")
      : undefined;
    const verified = has("verified_events")
      ? db!.query<{ signature: string }, [string]>("SELECT signature FROM verified_events WHERE key=?")
      : undefined;
    for (const e of observations) {
      const principal = e.key + ":principal",
        fee = e.key + ":fee";
      const hasIntent = known.has(principal) || known.has(fee) || e.components.some((k) => known.has(k));
      const saved = verified?.get(e.key) ?? (hasIntent ? legacy?.get(e.key) : null);
      if (
        (saved && saved.signature !== e.signature) ||
        (hasIntent && e.status !== "S") ||
        (known.has(fee) && !e.components.includes(fee)) ||
        (known.has(principal) && !e.components.includes(principal))
      )
        throw new Error("Previously submitted PayPal event changed. Review provider evidence for " + e.key);
    }
  } finally {
    db?.close();
  }
}

function remember(path: string, eligible: Observation[]) {
  if (!eligible.length) return;
  const db = new Database(path, { create: true });
  try {
    db.exec(
      "PRAGMA busy_timeout=10000; CREATE TABLE IF NOT EXISTS verified_events(key TEXT PRIMARY KEY, signature TEXT NOT NULL)",
    );
    const insert = db.query(
      "INSERT INTO verified_events(key,signature) VALUES (?,?) ON CONFLICT(key) DO NOTHING",
    );
    db.transaction(() => {
      for (const e of eligible) insert.run(e.key, e.signature);
    }).immediate();
  } finally {
    db.close();
  }
}

// The caller holds its PayPal apply lock throughout validation, submission and recording.
// Shared 'imports' entries contain journal_id only after successful Firefly readback.
export async function withSourceHistory<T>(
  progressPath: string,
  importPath: string,
  observations: Observation[],
  apply: boolean,
  run: () => Promise<T>,
): Promise<T> {
  const before = bindings(importPath);
  precheck(progressPath, observations, before);
  let success = false;
  try {
    const result = await run();
    success = true;
    return result;
  } finally {
    if (apply) {
      const after = bindings(importPath);
      const eligible = observations.filter(
        (e) => e.status === "S" && e.components.some((k) => after.get(k) && (success || !before.get(k))),
      );
      remember(progressPath, eligible);
    }
  }
}
