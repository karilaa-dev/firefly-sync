import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { Gate, Throttled, retryTime, boundedBody } from "./shared/http";
import { type Asset, Firefly } from "./shared/firefly";
import { initialHash, State } from "./state";
import { syncNames } from "./mercury/names";
import { syncReceipts, receiptUrl } from "./mercury/receipts";
import type { Transaction } from "./mercury/provider";
import { Worker, issue, windowFor } from "./worker";
import { nextRun } from "./main";
import { validateMapping, type Settings } from "./config";
import { DAY } from "./paypal/provider";

const base = "https://ledger.example";
const map = {
  fireflyUrl: base,
  fireflyUserId: "1",
  mercury: {
    accounts: { bank: "10" },
    cards: {},
    paypalSettlementAccountIds: ["bank"],
    paypalWalletId: "11",
  },
  paypal: {
    environment: "live" as const,
    merchantId: "merchant",
    wallets: { USD: "11" },
    settlementBankAccountIds: ["10"],
  },
};
const inventory = {
  accounts: [{ id: "bank", kind: "checking", name: "Checking" }],
  cards: [],
  creditAccountIds: [],
};
const asset = (id: string, name: string): Asset => ({
  id,
  attributes: {
    name,
    type: "asset",
    account_role: "defaultAsset",
    currency_code: "USD",
    current_balance: "0",
    active: true,
  },
});
const listing = (data: unknown[]) => ({
  data,
  meta: { pagination: { current_page: 1, total_pages: 1, total: data.length } },
});
const purchase: Transaction = {
  id: "expense",
  accountId: "bank",
  kind: "other",
  amount: -10,
  createdAt: "2026-01-02T00:00:00Z",
  postedAt: "2026-01-02T00:00:00Z",
  status: "sent",
  counterpartyName: "Shop",
};
const movement = {
  key: "mercury:bank:expense",
  journal: {
    type: "withdrawal",
    date: purchase.postedAt!,
    currency_code: "USD",
    source_id: "10",
    destination_name: "Shop",
    amount: "10.00",
    description: "Shop",
  },
};
const group = {
  id: "42",
  attributes: {
    transactions: [{ ...movement.journal, transaction_journal_id: "43", external_id: movement.key }],
  },
};

test("the initial ledger pin is order-independent and includes journal identity", () => {
  const other = {
    id: "41",
    attributes: {
      transactions: [
        { ...group.attributes.transactions[0], transaction_journal_id: "45", external_id: "paypal:example" },
      ],
    },
  };
  expect(initialHash([group, other])).toBe(initialHash([other, group]));
  expect(initialHash([group])).not.toBe(initialHash([]));
  expect(initialHash([group])).not.toBe(
    initialHash([
      {
        ...group,
        attributes: { transactions: [{ ...group.attributes.transactions[0], transaction_journal_id: "48" }] },
      },
    ]),
  );
});
test("mapping pins the Firefly URL and requires matching PayPal settlement accounts", () => {
  expect(validateMapping(map, base + "/api/v1")).toBe(map);
  expect(() => validateMapping(map, "https://another.example")).toThrow("different Firefly URL");
  expect(() =>
    validateMapping({ ...map, paypal: { ...map.paypal, settlementBankAccountIds: ["12"] } }, base),
  ).toThrow();
});
test("single writer survives a restart and takes separate verified daily snapshots", () => {
  const dir = mkdtempSync(join(tmpdir(), "sync-state-"));
  try {
    const a = new State(dir);
    expect(() => new State(dir)).toThrow();
    a.set("test", 123);
    for (let i = 0; i < 16; i++) a.snapshot(Date.now() + i * DAY);
    a.close();
    expect(readdirSync(join(dir, "snapshots"))).toHaveLength(14);
    const b = new State(dir);
    expect(b.get("test")).toBe(123);
    b.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("starts every 15 minutes without overlap and uses a seven-day PayPal overlap", () => {
  const t = 15 * 60000;
  expect(nextRun(t, t + 1000, t)).toBe(2 * t);
  expect(nextRun(t, t * 3 + 10, t)).toBe(4 * t);
  const now = Date.now(),
    prior = now - DAY;
  expect(windowFor(now, { through: prior, audit: prior }).start).toBe(prior - 7 * DAY);
  expect(windowFor(now, { through: prior, audit: prior - 7 * DAY }).full).toBe(true);
  expect(now - windowFor(now).end).toBeLessThanOrEqual(61000);
});
test("429 pauses subsequent requests and an uncertain POST is not replayed", async () => {
  expect(retryTime(new Headers({ "retry-after": "120" }), 0)).toBe(120000);
  expect(retryTime(new Headers({ "retry-after": new Date(120000).toUTCString() }), 0)).toBe(120000);
  const gate = new Gate(0);
  let calls = 0;
  const request = (async () => {
    calls++;
    return new Response("", { status: 429, headers: { "retry-after": "60" } });
  }) as unknown as typeof fetch;
  for (let i = 0; i < 2; i++) await expect(gate.request(base, {}, request)).rejects.toBeInstanceOf(Throttled);
  expect(calls).toBe(1);
  const result = await new Gate(0).request(base, { method: "POST" }, (async () => {
    calls++;
    return new Response("", { status: 503 });
  }) as unknown as typeof fetch);
  expect(result.status).toBe(503);
  expect(calls).toBe(2);
  expect(issue(new Error("private data"))).toBe("sync_error");
});

test("rename follows Mercury by stable ID, preserves initial labels, and never clobbers conflicts", async () => {
  const db = new Database(":memory:");
  const bank = asset("10", "Custom");
  const calls: object[] = [];
  const api = {
    list: async () => [bank, asset("11", "Reserved")],
    request: async (path: string, body?: { name: string }, method?: string) => {
      expect(path).toBe("/accounts/10");
      if (body) {
        expect(method).toBe("PUT");
        calls.push(body);
        bank.attributes.name = body.name;
      }
      return { data: bank };
    },
  } as unknown as Firefly;
  const run = (name: string, apply = true) =>
    syncNames(api, db, { ...inventory, accounts: [{ ...inventory.accounts[0], name }] }, map.mercury, apply);
  try {
    expect((await run("Checking")).baseline).toBe(1);
    expect((await run("Checking")).renamed).toBe(0);
    expect((await run("Renamed", false)).planned).toBe(1);
    expect(calls).toEqual([]);
    expect((await run("reserved")).review).toBe(1);
    expect((await run("Renamed")).renamed).toBe(1);
    await run("Renamed");
    bank.attributes.name = "Manual change";
    expect((await run("Second rename")).review).toBe(1);
    expect(calls).toEqual([{ name: "Renamed" }]);
  } finally {
    db.close();
  }
});
test("receipt download is size-bounded and restricted to Mercury upload storage", async () => {
  const host = "mercury-technologies-user-uploads-prod.s3.us-east-1.amazonaws.com";
  expect(receiptUrl("https://" + host + "/x").hostname).toBe(host);
  for (const u of [
    "https://" + host + ".example/x",
    "http://" + host,
    "https://me@" + host,
    "https://127.0.0.1/",
    "https://other.s3.amazonaws.com/",
  ])
    expect(() => receiptUrl(u)).toThrow();
  await expect(boundedBody(new Response("12345"), 4)).rejects.toThrow();
});
test("one attachment per receipt, uploaded to the journal, survives a lost upload response", async () => {
  const db = new Database(":memory:");
  const source = {
    ...purchase,
    attachments: [{ id: "doc", fileName: "../receipt.pdf", attachmentType: "receipt", url: "unused" }],
  };
  const bytes = Buffer.from("%PDF-fixture");
  let remote: any = null,
    created = 0,
    uploaded = 0;
  const api = {
    list: async (path: string) => (path === "/transactions" ? [group] : remote ? [remote] : []),
    request: async (path: string, body: any) => {
      if (path === "/attachments") {
        expect(body.attachable_id).toBe("43");
        expect(body.attachable_type).toBe("TransactionJournal");
        expect(body.filename).toBe("receipt.pdf");
        created++;
        remote = { id: "4", attributes: { ...body, size: 0, hash: "" } };
      } else if (path === "/attachments/4/upload") {
        uploaded++;
        expect(body).toEqual(bytes);
        remote.attributes.size = bytes.length;
        remote.attributes.hash = Bun.MD5.hash(bytes, "hex");
        throw new Error("lost response");
      }
      return { data: remote };
    },
    download: async () => bytes,
  } as unknown as Firefly;
  const run = (apply: boolean) => syncReceipts(api, db, [source], [movement], apply, async () => bytes);
  try {
    expect((await run(false)).planned).toBe(1);
    expect(created).toBe(0);
    expect((await run(true)).review).toBe(1);
    expect((await run(true)).existing).toBe(1);
    expect((await run(true)).existing).toBe(1);
    remote = null;
    expect((await run(true)).review).toBe(1);
    expect(created).toBe(1);
    expect(uploaded).toBe(1);
  } finally {
    db.close();
  }
});

test("two-provider preview, first write, replay, and restart against native Firefly endpoints", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sync-flow-"));
  const originalFetch = globalThis.fetch;
  const config: Settings = {
    map: { ...map, initialJournalHash: initialHash([]) },
    intervalMs: 900000,
    state: dir,
    apply: false,
    receipts: true,
    invoices: true,
    names: true,
    url: base,
    pat: "fixture",
    mercuryToken: "fixture",
    paypalId: "fixture",
    paypalSecret: "fixture",
  };
  const pending = { ...purchase, id: "pending", status: "pending", postedAt: null };
  const settlement = {
    ...purchase,
    id: "payout",
    amount: 20,
    counterpartyName: "PAYPAL",
    bankDescription: "PAYPAL; TRANSFER; EXAMPLE",
  };
  const payment = {
    transaction_info: {
      transaction_id: "p",
      transaction_event_code: "T0006",
      transaction_status: "S",
      transaction_initiation_date: "2026-01-01T00:00:00Z",
      transaction_amount: { value: "21", currency_code: "USD" },
      fee_amount: { value: "-1", currency_code: "USD" },
    },
  };
  const payout = {
    transaction_info: {
      transaction_id: "out",
      transaction_event_code: "T0403",
      transaction_status: "S",
      transaction_initiation_date: "2026-01-01T05:00:00Z",
      transaction_amount: { value: "-20", currency_code: "USD" },
    },
  };
  const groups: any[] = [],
    links: any[] = [],
    writes: string[] = [];
  const assets = [asset("10", "Bank"), asset("11", "Wallet")];
  let extra: Transaction[] = [];
  let oldest = Infinity;
  let operator = "1",
    failMercury = false,
    paypalCalls = 0;
  const handle = async (input: URL | string | Request, init?: RequestInit) => {
    const u = new URL(String(input)),
      route = u.pathname,
      method = init?.method ?? "GET",
      json = Response.json;
    if (u.hostname === "api.mercury.com") {
      if (failMercury) return new Response("", { status: 429, headers: { "retry-after": "900" } });
      const more = u.searchParams.has("start_after");
      if (route.endsWith("/accounts"))
        return json({
          accounts: more
            ? []
            : [{ id: "bank", kind: "checking", type: "mercury", name: "Bank", currentBalance: 10 }],
        });
      if (route.endsWith("/credit")) return json({ accounts: [] });
      if (route.endsWith("/cards")) return json({ cards: [] });
      if (route.endsWith("/ar/invoices")) return json({ invoices: [] });
      if (route.endsWith("/transactions"))
        return json({ transactions: more ? [] : [purchase, pending, settlement, ...extra] });
    }
    if (u.hostname === "api-m.paypal.com") {
      if (route.endsWith("/token")) return json({ access_token: "example", expires_in: 3600 });
      if (route.endsWith("/balances"))
        return json({
          account_id: "merchant",
          balances: [{ currency: "USD", total_balance: { currency_code: "USD", value: "0.00" } }],
          as_of_time: "2026-01-03T00:00:00Z",
        });
      if (route.endsWith("/transactions")) {
        paypalCalls++;
        const start = Date.parse(u.searchParams.get("start_date")!),
          end = Date.parse(u.searchParams.get("end_date")!);
        oldest = Math.min(start, oldest);
        const rows = [payment, payout].filter((e) => {
          const time = Date.parse(e.transaction_info.transaction_initiation_date);
          return time >= start && time <= end;
        });
        return json({
          account_number: "merchant",
          page: 1,
          total_pages: 1,
          total_items: rows.length,
          transaction_details: rows,
        });
      }
    }
    if (u.origin !== base) throw new Error("Unknown host");
    const path = route.slice(7);
    if (method !== "GET") writes.push(path);
    if (path === "/about/user") return json({ data: { id: operator, attributes: {} } });
    if (path === "/accounts") return json(listing(assets));
    if (path === "/currencies")
      return json(listing([{ id: "100", attributes: { code: "USD", enabled: true } }]));
    if (path === "/transactions" && method === "POST") {
      const parsed = JSON.parse(String(init?.body));
      expect(parsed.apply_rules).toBe(true);
      expect(parsed.fire_webhooks).toBe(false);
      const id = String(groups.length + 1);
      const j = { ...parsed.transactions[0], transaction_journal_id: String(groups.length + 101) };
      groups.push({ id, attributes: { transactions: [j] } });
      for (const a of assets) {
        const delta = (a.id === j.source_id ? -1 : a.id === j.destination_id ? 1 : 0) * Number(j.amount);
        a.attributes.current_balance = String(Number(a.attributes.current_balance) + delta);
      }
      return json({ data: groups.at(-1) });
    }
    if (path === "/transactions") return json(listing(groups));
    if (path.startsWith("/transactions/"))
      return json({ data: groups.find((g) => g.id === path.split("/").at(-1)) });
    if (path === "/link-types") return json(listing([{ id: "7", attributes: { name: "Related" } }]));
    if (path === "/transaction-links" && method === "POST") {
      links.push({ id: "1", attributes: JSON.parse(String(init?.body)) });
      return json({ data: links[0] });
    }
    if (path === "/transaction-links" || path.endsWith("/links")) return json(listing(links));
    throw new Error("Unsupported request");
  };
  globalThis.fetch = handle as typeof fetch;
  let state = new State(dir);
  try {
    const now = Date.parse("2026-01-05T00:00:00Z");
    // Simulate a catch-up lasting longer than the 60-second retention retry cap.
    let reads = 0;
    const preview = await new Worker(config, state, false).run(() => (reads++ === 0 ? now - 82000 : now));
    expect(oldest).toBe(Date.parse("2023-01-05T00:00:00Z"));
    expect(preview).toMatchObject({
      ok: true,
      mercury: { planned: 2, invoices: { scanned: 0, review: 0 } },
      paypal: { planned: 2, transfers: { matched: 1 } },
    });
    expect(writes).toHaveLength(0);
    const writer = new Worker({ ...config, apply: true }, state, false);
    expect(await writer.run(() => now)).toMatchObject({
      ok: true,
      mercury: { created: 2 },
      paypal: { created: 2, linksCreated: 1, transfers: { matched: 1 } },
    });
    expect(groups.filter((g) => g.attributes.transactions[0].type === "transfer")).toHaveLength(1);
    expect(links[0].attributes).toMatchObject({ inward_id: "103", outward_id: "104" });
    expect(await writer.run(() => now + 900000)).toMatchObject({
      ok: true,
      mercury: { created: 0 },
      paypal: { full: false, created: 0 },
    });
    state.close();
    state = new State(dir);
    const restarted = new Worker({ ...config, apply: true }, state, false);
    expect(await restarted.run(() => now + 1800000)).toMatchObject({ ok: true, paypal: { full: false } });
    expect(writes).toHaveLength(5);
    extra = [{ ...purchase, id: "foreign", merchant: { currency: "EUR", amount: -890 } }];
    expect(await restarted.run(() => now + 2100000)).toMatchObject({
      ok: false,
      mercury: { created: 0, existing: 2, deferred: 1, disabledCurrencies: ["EUR"] },
      paypal: { created: 0 },
    });
    extra = [];
    const beforeCalls = paypalCalls;
    failMercury = true;
    expect(await restarted.run(() => now + 2700000)).toMatchObject({
      ok: false,
      mercury: { error: "rate_limit" },
      paypal: { created: 0 },
    });
    expect(paypalCalls).toBeGreaterThan(beforeCalls);
    operator = "2";
    expect(await restarted.run(() => now + 3600000)).toMatchObject({
      ok: false,
      error: "unexpected_firefly_user",
    });
    expect(writes).toHaveLength(5);
  } finally {
    globalThis.fetch = originalFetch;
    state.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

import { bankCheck, walletCheck } from "./balances";
test("compare credit facilities in aggregate, and wallet totals at the reporting cutoff", () => {
  const cards = { a: { accountId: "credit", fireflyId: "1" }, b: { accountId: "credit", fireflyId: "2" } };
  const a = asset("1", "Card A"),
    b = asset("2", "Card B");
  a.attributes.current_balance = "-12.000000";
  b.attributes.current_balance = "2.55";
  const config = { ...map.mercury, cards, accounts: {} };
  expect(bankCheck([a, b], config, { credit: -9.45 })).toEqual({
    compared: 1,
    differences: 0,
    unavailable: 0,
  });
  expect(bankCheck([a, b], config, { credit: -9.46 }).differences).toBe(1);
  expect(bankCheck([a], config, { credit: -9.45 }).unavailable).toBe(1);
  const reports = { USD: { currency_code: "USD", value: "-10.000000" } };
  expect(walletCheck([group], { USD: "10" }, reports, "2026-01-02T00:00:00Z").differences).toBe(0);
  expect(walletCheck([group], { USD: "10" }, reports, "2026-01-01T23:59:59Z").differences).toBe(1);
});
test("preview rejects writes even if an importer calls the Firefly client directly", async () => {
  const api = new Firefly(base, "fixture", undefined, false);
  await expect(api.request("/transactions", { transactions: [] })).rejects.toThrow("Preview blocks");
  await expect(api.request("/accounts/1", { name: "Example" }, "PUT")).rejects.toThrow("Preview blocks");
  await expect(api.request("/attachments/1/upload", Buffer.from("sample"))).rejects.toThrow("Preview blocks");
});
