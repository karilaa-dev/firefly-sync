import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Firefly } from "../shared/firefly";
import { runImport, type Movement } from "../shared/import";
import { validateConfig, type Config } from "./config";
import { planTransactions } from "./normalize";
import type { Transaction } from "./provider";

const config: Config = {
  accounts: { checking: "10", savings: "11" },
  cards: {},
  paypalSettlementAccountIds: [],
  externalAccounts: {
    personal: { transferId: "20" },
    client: { revenueId: "21" },
    supplier: { expenseId: "22" },
  },
};
const inventory = { accounts: [], cards: [], creditAccountIds: [] };
function tx(
  id: string,
  amount: number,
  counterpartyId: string | null = "personal",
  name = "Bank",
): Transaction {
  return {
    accountId: amount > 0 ? "checking" : "savings",
    id,
    amount,
    counterpartyId,
    counterpartyName: name,
    createdAt: "2026-01-02T00:00:00Z",
    postedAt: "2026-01-02T02:00:00Z",
    kind: "externalTransfer",
    status: "sent",
  };
}
const plan = (rows: Transaction[]) =>
  planTransactions(rows, config, inventory, async () => {
    throw Error("unexpected lookup");
  });

test("both directions use one excluded external transfer account across banks and nicknames", async () => {
  validateConfig(config, inventory);
  const result = await plan([
    tx("a", 10),
    tx("b", -4, "personal", "Changed name"),
    tx("c", 5, "client"),
    tx("d", -3, "supplier"),
  ]);
  expect(result.issues).toEqual([]);
  expect(
    result.movements.map((m) => [m.journal.type, m.journal.source_id, m.journal.destination_id]),
  ).toEqual([
    ["transfer", "20", "10"],
    ["deposit", "21", "10"],
    ["transfer", "11", "20"],
    ["withdrawal", "11", "22"],
  ]);
  for (const m of result.movements) {
    expect(m.journal).not.toHaveProperty("source_name");
    expect(m.journal).not.toHaveProperty("destination_name");
  }
});
test("no name-based fallback for unknown IDs or unapproved transfer directions", async () => {
  const result = await plan([
    tx("a", 10, "different"),
    tx("b", -3, null),
    tx("c", -9, "client"),
    tx("d", 1, "supplier"),
    tx("e", 5, "constructor"),
    tx("f", 7),
  ]);
  expect(result.issues).toHaveLength(5);
  expect(result.movements.map((m) => m.key)).toEqual(["mercury:checking:f"]);
  for (const mapping of [{ transferId: "10" }, { revenueId: "0" }, { transferId: "20", expenseId: "22" }, {}])
    expect(() => validateConfig({ ...config, externalAccounts: { other: mapping } }, inventory)).toThrow();
});

test("migrate only verified external journal bindings and leave tagging to Firefly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "external-transfer-"));
  const files: any[] = [];
  const bank = (id: string) => ({
    id,
    attributes: { type: "asset", active: true, currency_code: "USD", include_net_worth: true },
  });
  const owner = bank("20");
  owner.attributes.include_net_worth = false;
  let posts = 0;
  const api = {
    base: "https://ledger.example/api/v1",
    list: async (path: string) => {
      if (path === "/accounts?type=asset") return [bank("10"), bank("11"), owner];
      if (path === "/transactions") return files;
      if (path === "/currencies") return [{ attributes: { enabled: true, code: "USD" } }];
      throw Error("unexpected list");
    },
    request: async (path: string, body: any) => {
      if (path === "/about/user") return { data: { id: "1", attributes: {} } };
      if (path === "/transactions" && body) {
        const id = String(++posts);
        const j = body.transactions[0];
        const data = { id, attributes: { transactions: [{ ...j, transaction_journal_id: id }] } };
        files.push(data);
        return { data };
      }
      if (path.startsWith("/transactions/"))
        return { data: files.find((g) => g.id === path.split("/").at(-1)) };
      throw Error("unexpected request");
    },
  } as unknown as Firefly;
  const run = (movements: Movement[], apply = true) =>
    runImport("mercury", movements, { api, apply, statePath: join(dir, "history.sqlite") });
  try {
    const { movements } = await plan([tx("a", 10), tx("b", -4)]);
    const legacy = movements.map((m) => {
      const incoming = m.externalBank!.incoming;
      const journal: Record<string, string> = { ...m.journal, type: incoming ? "deposit" : "withdrawal" };
      delete journal[incoming ? "source_id" : "destination_id"];
      journal[incoming ? "source_name" : "destination_name"] = "Bank";
      return { key: m.key, journal };
    });
    expect((await run(legacy)).created).toBe(2);
    await expect(run(movements)).rejects.toThrow("Review changed");
    const first = files[0].attributes.transactions[0];
    const second = files[1].attributes.transactions[0];
    Object.assign(first, { source_id: "20", type: "transfer", tags: ["Custom"] });
    Object.assign(second, { destination_id: "20", type: "transfer" });
    owner.attributes.include_net_worth = true;
    await expect(run(movements)).rejects.toThrow("excluded");
    owner.attributes.include_net_worth = false;
    const changed = structuredClone(movements);
    changed[0].journal.amount = "11.00";
    first.amount = "11.00";
    await expect(run(changed)).rejects.toThrow("mapping changed");
    first.amount = "10.00";
    first.transaction_journal_id = "99";
    await expect(run(movements)).rejects.toThrow("identity");
    first.transaction_journal_id = "1";
    expect(await run(movements, false)).toMatchObject({ planned: 0, existing: 2 });
    expect(await run(movements)).toMatchObject({ created: 0, existing: 2 });
    expect(first.tags).toEqual(["Custom"]);
    const more = await plan([tx("c", 12), tx("d", -2)]);
    expect((await run(more.movements)).created).toBe(2);
    for (const file of files.slice(2)) expect(file.attributes.transactions[0]).not.toHaveProperty("tags");
    expect((await run([...movements, ...more.movements])).created).toBe(0);
    expect(posts).toBe(4);
    await expect(run(legacy)).rejects.toThrow("mapping changed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only configured payment IDs get a directional account and keep ordinary bank semantics", async () => {
  const payment = (id: string, amount: number, party: string) => ({
    ...tx(id, amount, party, "New label"),
    kind: "other",
  });
  const result = await plan([
    payment("a", 10, "client"),
    payment("b", 10, "unrelated"),
    payment("c", -5, "client"),
    { ...payment("d", 10, "client"), status: "pending" },
    { ...payment("e", 10, "client"), cardId: "a-card" },
    { ...payment("f", 10, "client"), merchant: { amount: 1000, currency: "CAD" } },
    { ...payment("g", 10, "client"), bankDescription: "PAYPAL; TRANSFER;" },
  ]);
  expect(result.issues).toHaveLength(3);
  expect(result.skipped.pending).toBe(1);
  expect(result.movements).toHaveLength(3);
  const [mapped, unrelated, outgoing] = result.movements;
  expect(mapped.journal).toMatchObject({ source_id: "21", destination_id: "10", type: "deposit" });
  expect(mapped.journal).not.toHaveProperty("tags");
  expect(unrelated.journal).toMatchObject({ type: "deposit", source_name: "New label" });
  expect(outgoing.journal).toMatchObject({ type: "withdrawal", destination_name: "New label" });
  expect(unrelated.externalBank).toBeUndefined();
  expect(outgoing.externalBank).toBeUndefined();
});

test("Firefly may convert only the mapped counterparty leg, on creation or after a one-off edit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "native-rule-"));
  const files: any[] = [];
  const assets = ["10", "11", "20", "21", "22"].map((id) => ({
    id,
    attributes: {
      type: id === "21" ? "revenue" : id === "22" ? "expense" : "asset",
      currency_code: "USD",
      active: true,
      include_net_worth: id !== "20",
    },
  }));
  const api = {
    base: "https://ledger.example/api/v1",
    list: async (path: string) => {
      if (path === "/accounts") return assets;
      if (path === "/transactions") return files;
      if (path === "/currencies") return [{ attributes: { code: "USD", enabled: true } }];
      throw Error("unexpected list");
    },
    request: async (path: string, body: any) => {
      if (path === "/about/user") return { data: { id: "1", attributes: {} } };
      if (path === "/transactions" && body) {
        expect(body.apply_rules).toBe(true);
        const id = String(files.length + 1);
        const j = { ...body.transactions[0], transaction_journal_id: id };
        expect(j).not.toHaveProperty("tags");
        if (j.internal_reference === "other") {
          expect(j).toMatchObject({ type: "deposit", source_id: "21" });
          Object.assign(j, { source_id: "20", type: "transfer", tags: ["Native rule"] });
        }
        const data = { id, attributes: { transactions: [j] } };
        files.push(data);
        return { data };
      }
      if (path.startsWith("/transactions/"))
        return { data: files.find((g) => g.id === path.split("/").at(-1)) };
      throw Error("unexpected request");
    },
  } as unknown as Firefly;
  const run = (movements: Movement[], apply = true) =>
    runImport("mercury", movements, { api, apply, statePath: join(dir, "history.sqlite") });
  try {
    const rows = [
      { ...tx("a", 10, "client"), kind: "other" },
      tx("b", 12, "client"),
      tx("c", -3, "supplier"),
    ];
    const { movements } = await plan(rows);
    expect((await run(movements)).created).toBe(3);
    const [automatic, manual, debit] = files.map((g) => g.attributes.transactions[0]);
    Object.assign(manual, { source_id: "20", type: "transfer" });
    Object.assign(debit, { destination_id: "20", type: "transfer" });
    expect((await run(movements, false)).planned).toBe(0);
    expect((await run(movements)).existing).toBe(3);
    for (const patch of [
      { source_id: "11" },
      { destination_id: "11" },
      { amount: "9" },
      { date: "2026-02-02" },
      { currency_code: "CAD" },
      { foreign_amount: "1" },
      { type: "withdrawal" },
    ]) {
      const original = { ...automatic };
      Object.assign(automatic, patch);
      await expect(run(movements)).rejects.toThrow("Review changed");
      delete automatic.foreign_amount;
      Object.assign(automatic, original);
    }
    debit.source_id = "10";
    await expect(run(movements)).rejects.toThrow("Review changed");
    debit.source_id = "11";
    const next = await plan([...rows, tx("d", 12, "client")]);
    expect((await run(next.movements)).created).toBe(1);
    expect(files[3].attributes.transactions[0]).toMatchObject({ type: "deposit", source_id: "21" });
    expect(automatic.tags).toEqual(["Native rule"]);
    expect((await run(next.movements)).created).toBe(0);
    expect(files).toHaveLength(4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
