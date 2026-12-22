import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readGroups, runImport, verify, type Movement } from "./import";
import type { Group, Journal } from "./firefly";

test("interrupted POST is recovered from Firefly; manual category and tag survive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "books-intent-"));
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.FIREFLY_URL,
    originalPat = process.env.FIREFLY_PAT;
  process.env.FIREFLY_URL = "http://127.0.0.1:18555";
  process.env.FIREFLY_PAT = "fixture";
  const groups: any[] = [];
  let writes = 0;
  const collection = (data: unknown[]) => ({
    data,
    meta: { pagination: { current_page: 1, total_pages: 1 } },
  });
  const respond = (x: unknown) => Response.json(x);
  globalThis.fetch = (async (input, init) => {
    const path = new URL(String(input)).pathname.replace("/api/v1", "");
    if (path === "/about/user") return respond({ data: { id: "1", attributes: {} } });
    if (path === "/accounts")
      return respond(
        collection([{ id: "17", attributes: { active: true, type: "asset", currency_code: "USD" } }]),
      );
    if (path === "/currencies")
      return respond(collection([{ id: "1", attributes: { code: "USD", enabled: true } }]));
    if (path === "/transactions" && init?.method === "POST") {
      const payload = JSON.parse(String(init.body));
      const journal = {
        ...payload.transactions[0],
        date: "2025-12-31T16:03:26-08:00",
        transaction_journal_id: "1",
        category_name: "Manually assigned",
        tags: ["Reviewed"],
      };
      groups.push({ id: "1", attributes: { transactions: [journal] } });
      writes++;
      throw new Error("simulated lost response after commit");
    }
    if (path === "/transactions") return respond(collection(groups));
    throw new Error("Unexpected request: " + path);
  }) as typeof fetch;
  try {
    const m: Movement = {
      key: "mercury:test:t1",
      journal: {
        type: "withdrawal",
        date: "2026-01-01T00:03:26.010043Z",
        description: "Purchase",
        currency_code: "USD",
        amount: "10.00",
        internal_reference: "creditCardTransaction",
        source_id: "17",
        destination_name: "Supplier",
      },
    };
    const opts = { apply: true, statePath: join(dir, "state.sqlite") };
    await expect(runImport("mercury", [m], opts)).rejects.toThrow("lost response");
    expect(await runImport("mercury", [m], opts)).toMatchObject({ existing: 1, created: 0 });
    expect(groups[0].attributes.transactions[0].tags).toEqual(["Reviewed"]);
    expect(groups[0].attributes.transactions[0].category_name).toBe("Manually assigned");
    expect(writes).toBe(1);
    const normalized: Movement = { ...m, journal: { ...m.journal, date: "2025-12-31T16:03:26.010-08:00" } };
    expect(await runImport("mercury", [normalized], opts)).toMatchObject({ existing: 1, created: 0 });
    await expect(
      runImport("mercury", [{ ...m, journal: { ...m.journal, amount: "9.99" } }], opts),
    ).rejects.toThrow("changed");
    const lines = groups[0].attributes.transactions;
    Object.assign(lines[0], { amount: "4.03", destination_id: "34" });
    lines.unshift({ ...lines[0], transaction_journal_id: "2", amount: "5.97", tags: [], external_id: null });
    expect(await runImport("mercury", [m], opts)).toMatchObject({ existing: 1, created: 0 });
    expect(lines[1].tags).toEqual(["Reviewed"]);
    lines[0].amount = "5.96";
    await expect(runImport("mercury", [m], opts)).rejects.toThrow("Review changed");
    lines[0].amount = "5.97";
    lines[0].external_id = m.key;
    lines[1].external_id = null;
    await expect(runImport("mercury", [m], opts)).rejects.toThrow("changed Firefly identity");
    groups.length = 0;
    await expect(runImport("mercury", [m], opts)).rejects.toThrow("Missing journal");
    expect(writes).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.FIREFLY_URL;
    else process.env.FIREFLY_URL = originalUrl;
    if (originalPat === undefined) delete process.env.FIREFLY_PAT;
    else process.env.FIREFLY_PAT = originalPat;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("split card validation requires a single provider ID and the entire matching purchase", () => {
  const key = "mercury:card:purchase";
  const journal = {
    type: "withdrawal",
    date: "2026-01-02T00:00:00Z",
    currency_code: "USD",
    amount: "7.30",
    internal_reference: "debitCardTransaction",
    source_id: "10",
    destination_name: "Vendor",
    description: "Purchase",
  };
  const first = {
    ...journal,
    transaction_journal_id: "1",
    destination_id: "20",
    amount: "1.20000000",
    external_id: key,
  };
  const second = { ...first, transaction_journal_id: "2", amount: "2.10", external_id: undefined };
  const last = { ...second, transaction_journal_id: "3", amount: "4.00", tags: ["Project"] };
  function check(patch: Partial<Journal> = {}, source = journal) {
    const group: Group = { id: "12", attributes: { transactions: [first, second, { ...last, ...patch }] } };
    const item = readGroups([group], "mercury").get(key)!;
    verify({ key, journal: source }, item);
    return item.journal;
  }
  expect(check()).toBe(first);
  expect(check({ date: "2026-01-01T16:00:00-08:00" })).toBe(first);
  expect(() => check({ external_id: key })).toThrow("Duplicate");
  for (const patch of [
    { amount: "3.99" },
    { amount: "4.001" },
    { amount: "-4" },
    { amount: "0" },
    { currency_code: "EUR" },
    { source_id: "11" },
    { destination_id: "21" },
    { date: "2026-01-02T00:00:01Z" },
    { type: "deposit" },
    { transaction_journal_id: "2" },
    { transaction_journal_id: "" },
    { foreign_amount: "4.00" },
    { foreign_currency_code: "GBP" },
    { external_id: "paypal:other" },
    { external_id: "mercury:card:other" },
  ]) {
    expect(() => check(patch)).toThrow("Review changed");
  }
  expect(() => check({}, { ...journal, internal_reference: "externalTransfer" })).toThrow("Review changed");
  expect(() => check({}, { ...journal, amount: "1.20" })).toThrow("Review changed");
});
