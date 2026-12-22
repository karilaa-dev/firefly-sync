import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runImport, type Movement } from "./import";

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
