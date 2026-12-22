import { Throttled } from "./http";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { Firefly, FireflyError, type Group, type Journal, type Resource } from "./firefly";

export type Movement = {
  key: string;
  /** A paired internal transfer has a second source ID on the receiving account. */
  creditKey?: string;
  externalBank?: { incoming: boolean; transferIds: readonly string[] };
  journal: Record<string, string>;
  relatedKeys?: string[];
  relation?: "Refund" | "Reimbursement";
};
type Provider = "paypal" | "mercury";
type Item = { journal: Journal; groupId: string; parts?: Journal[] };
type Binding = { key: string; digest: string; journal_id: string | null };
type Options = { apply: boolean; statePath: string; api?: Firefly; previewNew?: (rows: Movement[]) => void };

const allowedFields = new Set([
  "type",
  "date",
  "amount",
  "currency_code",
  "description",
  "source_id",
  "source_name",
  "destination_id",
  "destination_name",
  "notes",
  "internal_reference",
  "external_url",
  "foreign_amount",
  "foreign_currency_code",
  "book_date",
  "process_date",
]);
const schema = `
  CREATE TABLE IF NOT EXISTS destination (identity TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS imports (key TEXT PRIMARY KEY, digest TEXT NOT NULL, journal_id TEXT);
  CREATE TABLE IF NOT EXISTS relations (left_key TEXT, right_key TEXT, kind TEXT NOT NULL, PRIMARY KEY(left_key,right_key));
`;
function decimal(value: unknown) {
  const raw = String(value);
  if (!/^\d+(\.\d+)?$/.test(raw)) return null;
  const [whole, frac = ""] = raw.split(".");
  const cents = frac.replace(/0+$/, "");
  return BigInt(whole).toString() + (cents ? "." + cents : "");
}
function positive(value: string) {
  const v = decimal(value);
  return v !== null && v !== "0";
}
function fingerprint(movement: Movement, legacy = false) {
  const j = movement.journal;
  // Descriptions and counterparty labels can gain more detail after settlement.
  const date = legacy || j.date.length === 10 ? j.date : Math.floor(Date.parse(j.date) / 1000);
  const fields = [
    j.type,
    date,
    j.currency_code,
    decimal(j.amount),
    j.source_id ?? null,
    j.destination_id ?? null,
    j.foreign_currency_code ?? null,
    decimal(j.foreign_amount),
  ];
  const digest = createHash("sha256").update(JSON.stringify(fields)).digest("hex");
  return legacy ? digest : "v2:" + digest;
}
// Accept a previous name-based binding only after an operator has corrected
// that very journal in Firefly. verify() still checks the new IDs and amount.
function priorExternalBinding(m: Movement, binding: Binding, existing?: Item) {
  if (
    !m.externalBank ||
    !binding.journal_id ||
    !existing ||
    String(existing.journal.transaction_journal_id) !== String(binding.journal_id)
  )
    return false;
  const journal = { ...m.journal, type: m.externalBank.incoming ? "deposit" : "withdrawal" } as Record<
    string,
    string
  >;
  delete journal[m.externalBank.incoming ? "source_id" : "destination_id"];
  const prior = { key: m.key, journal };
  return binding.digest === fingerprint(prior) || binding.digest === fingerprint(prior, true);
}

function prepare(provider: Provider, movements: Movement[]) {
  const unique = new Map<string, Movement>();
  for (const m of movements) {
    const j = m.journal;
    if (
      m.externalBank &&
      (provider !== "mercury" ||
        !["externalTransfer", "other"].includes(j.internal_reference) ||
        j.foreign_amount ||
        j.currency_code !== "USD" ||
        !j.source_id ||
        !j.destination_id ||
        j.source_id === j.destination_id ||
        j.source_name ||
        j.destination_name ||
        (j.type === "transfer"
          ? j.internal_reference !== "externalTransfer" ||
            !m.externalBank.transferIds.includes(m.externalBank.incoming ? j.source_id : j.destination_id)
          : j.type !== (m.externalBank.incoming ? "deposit" : "withdrawal")))
    )
      throw new Error("Invalid external transfer mapping");
    if (
      !m.key.startsWith(provider + ":") ||
      m.key.length > 255 ||
      !j.description ||
      !["transfer", "withdrawal", "deposit"].includes(j.type) ||
      !positive(j.amount) ||
      !Number.isFinite(Date.parse(j.date)) ||
      !/^[A-Z]{3}$/.test(j.currency_code) ||
      (!j.source_id && !j.source_name) ||
      (!j.destination_id && !j.destination_name) ||
      (j.type === "transfer" && (!j.source_id || !j.destination_id || j.source_id === j.destination_id)) ||
      Boolean(j.foreign_amount) !== Boolean(j.foreign_currency_code) ||
      (j.foreign_amount && !positive(j.foreign_amount)) ||
      Object.keys(j).some((k) => !allowedFields.has(k))
    )
      throw new Error("Invalid import movement: " + m.key);
    if (m.relatedKeys?.some((key) => !key.startsWith(provider + ":") || key === m.key))
      throw new Error("Invalid related source key");
    const previous = unique.get(m.key);
    if (
      previous &&
      (fingerprint(previous) !== fingerprint(m) ||
        previous.journal.source_name !== j.source_name ||
        previous.journal.destination_name !== j.destination_name)
    ) {
      throw new Error("Conflicting records share source key: " + m.key);
    }
    unique.set(m.key, m);
  }
  return unique;
}
async function verifyAccounts(api: Firefly, items: Iterable<Movement>) {
  const rows = [...items];
  const accounts = await api.list<
    Resource<{
      type: string;
      account_role: string;
      active: boolean;
      currency_code: string;
      include_net_worth?: boolean;
    }>
  >(rows.some((m) => m.externalBank && m.journal.type !== "transfer") ? "/accounts" : "/accounts?type=asset");
  const mapped = new Map(accounts.map((a) => [String(a.id), a.attributes]));
  const transferIds = new Set(rows.flatMap((m) => m.externalBank?.transferIds ?? []));
  for (const id of transferIds) {
    const a = mapped.get(id);
    if (!a?.active || a.type !== "asset" || a.currency_code !== "USD" || a.include_net_worth !== false)
      throw new Error("External transfer accounts must be active USD assets excluded from net worth");
  }
  const currencies = await api.list<Resource<{ code: string; enabled: boolean }>>("/currencies");
  const enabled = new Set(currencies.filter((c) => c.attributes.enabled).map((c) => c.attributes.code));
  for (const { journal: j, externalBank } of rows) {
    for (const code of [j.currency_code, j.foreign_currency_code].filter(Boolean)) {
      if (!enabled.has(code)) throw new Error("Enable currency " + code + " in Firefly before importing");
    }
    for (const end of ["source", "destination"]) {
      const id = j[end + "_id"];
      if (!id) continue;
      const account = mapped.get(id);
      const currency =
        end === "destination" && j.type === "transfer" && j.foreign_currency_code
          ? j.foreign_currency_code
          : j.currency_code;
      const external = externalBank && end === (externalBank.incoming ? "source" : "destination");
      const type =
        external && j.type !== "transfer" ? (externalBank.incoming ? "revenue" : "expense") : "asset";
      if (!account?.active || account.type !== type || account.currency_code !== currency)
        throw new Error(
          "Firefly mapped account " + id + " must be an active " + type + " account in " + currency,
        );
    }
  }
}
export function readGroups(groups: Group[], provider: Provider) {
  const rows = new Map<string, Item>();
  for (const group of groups) {
    for (const journal of group.attributes.transactions) {
      const key = journal.external_id;
      if (!key?.startsWith(provider + ":")) continue;
      if (rows.has(key)) throw new Error("Duplicate external ID in Firefly: " + key);
      const parts = group.attributes.transactions;
      rows.set(key, { groupId: group.id, journal, parts: parts.length > 1 ? parts : undefined });
    }
  }
  return rows;
}
// A card purchase may be allocated across multiple Firefly journals. Keep the
// original journal as the unique bank reference and receipt/link target.
function matchesAmount(m: Movement, item: Item) {
  const { journal: posted, parts } = item;
  const j = m.journal;
  if (
    !parts ||
    !m.key.startsWith("mercury:") ||
    j.type !== "withdrawal" ||
    !["creditCardTransaction", "debitCardTransaction"].includes(j.internal_reference)
  )
    return decimal(posted.amount) === decimal(j.amount);
  if (
    m.externalBank ||
    !j.source_id ||
    !posted.destination_id ||
    j.currency_code !== "USD" ||
    j.foreign_amount ||
    j.foreign_currency_code
  )
    return false;

  function cents(amount: string) {
    const value = decimal(amount);
    if (!value || !/^\d+(?:\.\d{1,2})?$/.test(value)) return null;
    const [whole, fraction = ""] = value.split(".");
    return BigInt(whole + fraction.padEnd(2, "0"));
  }
  const ids = new Set<string>();
  let total = 0n;
  for (const part of parts) {
    const units = cents(part.amount);
    if (
      !units ||
      !part.transaction_journal_id ||
      ids.has(String(part.transaction_journal_id)) ||
      (part !== posted && part.external_id) ||
      part.type !== "withdrawal" ||
      String(part.source_id) !== j.source_id ||
      String(part.destination_id) !== String(posted.destination_id) ||
      part.currency_code !== j.currency_code ||
      part.foreign_amount ||
      part.foreign_currency_code ||
      Date.parse(part.date) !== Date.parse(posted.date)
    )
      return false;
    ids.add(String(part.transaction_journal_id));
    total += units;
  }
  return total === cents(j.amount);
}

export function verify(m: Movement, item: Item) {
  const j = m.journal,
    r = item.journal;
  // Preserve the provider fingerprint. A native rule or manual conversion
  // can replace only the non-bank leg with a validated external transfer account.
  const converted =
    m.externalBank &&
    j.type !== "transfer" &&
    r.type === "transfer" &&
    !r.foreign_amount &&
    !r.foreign_currency_code &&
    m.externalBank.transferIds.includes(String(m.externalBank.incoming ? r.source_id : r.destination_id));
  const source = converted && m.externalBank?.incoming ? undefined : j.source_id;
  const destination = converted && !m.externalBank?.incoming ? undefined : j.destination_id;
  // Manual tags, categories, notes and counterparty naming belong to the operator.
  // Firefly returns local time at one-second precision. Mercury may send a UTC
  // timestamp with microseconds falling on a different local calendar day.
  const sameDate =
    j.date.length === 10
      ? r.date.slice(0, 10) === j.date
      : Math.floor(Date.parse(r.date) / 1000) === Math.floor(Date.parse(j.date) / 1000);
  const mismatch =
    r.external_id !== m.key ||
    (!converted && r.type !== j.type) ||
    !matchesAmount(m, item) ||
    r.currency_code !== j.currency_code ||
    (source && String(r.source_id) !== source) ||
    (destination && String(r.destination_id) !== destination) ||
    (j.foreign_amount &&
      (decimal(r.foreign_amount) !== decimal(j.foreign_amount) ||
        r.foreign_currency_code !== j.foreign_currency_code)) ||
    !sameDate;
  if (mismatch || !r.transaction_journal_id) throw new Error("Review changed Firefly journal for " + m.key);
}

type Link = Resource<{ inward_id: string; outward_id: string; link_type_id: string }>;
const pair = (a: string, b: string) => [String(a), String(b)].sort().join("|");
async function linkJournals(
  api: Firefly,
  db: Database,
  remote: Map<string, Item>,
  apply: boolean,
  proposed: Map<string, string[]>,
  planned: Set<string>,
) {
  const pending = new Map(proposed);
  for (const row of db
    .query<{ left_key: string; right_key: string; kind: string }, []>("SELECT * FROM relations")
    .all()) {
    pending.set(JSON.stringify([row.left_key, row.right_key]), [row.left_key, row.right_key, row.kind]);
  }
  if (!pending.size) return { linksCreated: 0, linksPending: 0, linksPlanned: 0 };
  const links = await api.list<Link>("/transaction-links");
  const linked = new Set(links.map((l) => pair(l.attributes.inward_id, l.attributes.outward_id)));
  const types = await api.list<Resource<{ name: string }>>("/link-types");

  let linksCreated = 0,
    linksPending = 0,
    linksPlanned = 0;
  for (const [left, right, kind] of pending.values()) {
    const a = remote.get(left)?.journal.transaction_journal_id,
      b = remote.get(right)?.journal.transaction_journal_id;
    if (!a || !b) {
      if (!apply && (a || planned.has(left)) && (b || planned.has(right))) linksPlanned++;
      else linksPending++;
      continue;
    }
    if (!linked.has(pair(a, b))) {
      linksPlanned++;
      if (!apply) continue;
      const relation =
        types.find((t) => t.attributes.name.toLowerCase() === kind.toLowerCase()) ??
        types.find((t) => /^related$/i.test(t.attributes.name));
      if (!relation) throw new Error("Configure a Firefly Related link type");
      await api.request("/transaction-links", { link_type_id: relation.id, inward_id: a, outward_id: b });
      const saved = await api.list<Link>("/transaction-journals/" + encodeURIComponent(a) + "/links");
      if (!saved.some((l) => pair(l.attributes.inward_id, l.attributes.outward_id) === pair(a, b)))
        throw new Error("Cannot verify Firefly transaction link");
      linksCreated++;
      linked.add(pair(a, b));
    }
    if (apply) db.run("DELETE FROM relations WHERE left_key=? AND right_key=?", [left, right]);
  }
  return { linksCreated, linksPending, linksPlanned };
}

export async function runImport(provider: Provider, movements: Movement[], options: Options) {
  const items = prepare(provider, movements);
  const { apply, statePath } = options;
  if (apply) {
    process.umask(0o077);
    mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
  }
  // A separate SQLite connection holds a process-wide, crash-released lock. The
  // intent database can commit before HTTP requests while this lock stays held.
  const lock = apply ? new Database(statePath + ".lock") : null;
  let db: Database | undefined;
  try {
    lock?.exec("BEGIN EXCLUSIVE");
    const persistent = existsSync(statePath);
    db = new Database(
      !apply && !persistent ? ":memory:" : statePath,
      !apply && persistent ? { readonly: true } : { create: true },
    );
    if (apply || !persistent) db.exec(schema);
    const api = options.api ?? new Firefly();
    const user = await api.request<{ data: { id: string; attributes: { user_group_id?: string } } }>(
      "/about/user",
    );
    const identity = JSON.stringify([
      api.base,
      provider,
      user.data.id,
      user.data.attributes.user_group_id ?? null,
    ]);
    const destination = db.query<{ identity: string }, []>("SELECT identity FROM destination").get();
    if (destination && destination.identity !== identity)
      throw new Error("Import state belongs to a different Firefly administration");
    if (apply && !destination) db.run("INSERT INTO destination VALUES (?)", [identity]);
    await verifyAccounts(api, items.values());
    const remote = readGroups(await api.list<Group>("/transactions"), provider);
    const bindings = new Map(
      db
        .query<Binding, []>("SELECT * FROM imports")
        .all()
        .map((row) => [row.key, row]),
    );
    for (const local of bindings.values()) {
      if (
        local.journal_id !== null &&
        String(remote.get(local.key)?.journal.transaction_journal_id) !== String(local.journal_id)
      )
        throw new Error("Missing journal or changed Firefly identity");
      if (local.journal_id === null && !items.has(local.key)) {
        throw new Error(
          "An earlier import has an unconfirmed write outside this interval. Run a full backfill to verify: " +
            local.key,
        );
      }
    }
    const proposedLinks = new Map<string, string[]>();
    const fresh: Movement[] = [];
    const accepted: Movement[] = [];
    for (const m of items.values()) {
      const local = bindings.get(m.key),
        existing = remote.get(m.key);
      if (
        local &&
        local.digest !== fingerprint(m) &&
        local.digest !== fingerprint(m, true) &&
        !priorExternalBinding(m, local, existing)
      )
        throw new Error("Provider amount, date or mapping changed: " + m.key);
      if (existing) {
        verify(m, existing);
        if (local?.journal_id && String(local.journal_id) !== String(existing.journal.transaction_journal_id))
          throw new Error("Firefly journal identity changed: " + m.key);
        accepted.push(m);
      } else {
        if (local)
          throw new Error("Missing journal or unconfirmed previous write; inspect before retry: " + m.key);
        fresh.push(m);
      }
      for (const other of m.relatedKeys ?? []) {
        // Inward is the original (is refunded by), outward the dependent (refunds).
        const keys = [other, m.key];
        proposedLinks.set(JSON.stringify(keys), [...keys, m.relation ?? "Related"]);
      }
    }
    if (apply) {
      for (const [a, b, kind] of proposedLinks.values())
        db.run("INSERT OR IGNORE INTO relations VALUES (?,?,?)", [a, b, kind]);
      const confirm = db.prepare(
        "INSERT INTO imports VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET journal_id=excluded.journal_id,digest=excluded.digest",
      );
      for (const m of accepted)
        confirm.run(m.key, fingerprint(m), remote.get(m.key)!.journal.transaction_journal_id);
      for (const m of fresh) {
        db.run("INSERT INTO imports VALUES (?,?,NULL)", [m.key, fingerprint(m)]);
        const { data } = await api
          .request<{ data: Group }>("/transactions", {
            error_if_duplicate_hash: false,
            apply_rules: true,
            fire_webhooks: false,
            transactions: [
              {
                ...m.journal,
                external_id: m.key,
              },
            ],
          })
          .catch((error) => {
            // Firefly validates before dispatching the store service. A definitive
            // validation rejection may be retried once the mapping is corrected.
            if (
              error instanceof Throttled ||
              (error instanceof FireflyError && [400, 401, 403, 404, 422].includes(error.status))
            )
              db!.run("DELETE FROM imports WHERE key=? AND journal_id IS NULL", [m.key]);
            throw error;
          });
        const result = await api.request<{ data: Group }>("/transactions/" + encodeURIComponent(data.id));
        const stored = readGroups([result.data], provider).get(m.key);
        if (!stored) throw new Error("Firefly did not return the submitted external ID: " + m.key);
        verify(m, stored);
        confirm.run(m.key, fingerprint(m), stored.journal.transaction_journal_id);
        remote.set(m.key, stored);
      }
    }
    const links = await linkJournals(api, db, remote, apply, proposedLinks, new Set(fresh.map((m) => m.key)));
    if (!apply) options.previewNew?.(fresh);
    return {
      provider,
      mode: apply ? "apply" : "preview",
      movements: items.size,
      existing: accepted.length,
      planned: fresh.length,
      created: apply ? fresh.length : 0,
      ...links,
    };
  } finally {
    db?.close();
    lock?.close();
  }
}
