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
    personal: { ownerEquityId: "20" },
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

test("both directions use one excluded owner equity account across banks and nicknames", async () => {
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
  for (const mapping of [
    { ownerEquityId: "10" },
    { revenueId: "0" },
    { ownerEquityId: "20", expenseId: "22" },
    {},
  ])
    expect(() => validateConfig({ ...config, externalAccounts: { other: mapping } }, inventory)).toThrow();
});

test("migrate only verified external journal bindings and write tags exactly once for new transfers", async () => {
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
    expect(files.slice(2).map((g) => g.attributes.transactions[0].tags)).toEqual([
      ["Owner contribution"],
      ["Owner draw"],
    ]);
    expect((await run([...movements, ...more.movements])).created).toBe(0);
    expect(posts).toBe(4);
    await expect(run(legacy)).rejects.toThrow("mapping changed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
