import { describe, expect, test } from "bun:test";
import { planMovements, type Config } from "./movements";
import { DAY, history, historyRange, ReportingError, type Detail } from "./provider";
import { readStatement } from "./statement";
const config: Config = {
  environment: "live",
  merchantId: "MERCHANT",
  wallets: { USD: "10", EUR: "11" },
  settlementBankAccountIds: ["12"],
};
const row = (amount = "100.00", opts: Partial<Detail["transaction_info"]> = {}): Detail => ({
  transaction_info: {
    transaction_id: "ABC123",
    transaction_event_code: "T0006",
    transaction_initiation_date: "2026-11-01T08:00:00Z",
    transaction_status: "S",
    transaction_amount: { value: amount, currency_code: "USD" },
    ...opts,
  },
});
describe("provider movements", () => {
  test("settled receipt, signed fee, actual gross and no business writes", () => {
    const d = row("100.00", { fee_amount: { value: "-3.49", currency_code: "USD" } });
    const result = planMovements([d, d], config);
    expect(result.review).toEqual([]);
    expect(result.movements).toHaveLength(2);
    const [gross, fee] = result.movements;
    expect(gross!.key).toBe("paypal:live:MERCHANT:ABC123:T0006:USD:principal");
    expect(gross!.journal).toMatchObject({
      type: "deposit",
      amount: "100",
      destination_id: "10",
      currency_code: "USD",
    });
    expect(fee!.journal).toMatchObject({ type: "withdrawal", amount: "3.49", source_id: "10" });
    expect(fee!.relatedKeys).toEqual([gross!.key]);
    expect(JSON.parse(gross!.journal.notes!)).toMatchObject({
      gross: d.transaction_info.transaction_amount,
      fee: d.transaction_info.fee_amount,
    });
    for (const m of result.movements) {
      expect(m.journal).not.toHaveProperty("tags");
      expect(m.journal).not.toHaveProperty("category_name");
    }
  });
  test("pending, denied, mismatched amounts, unknown and reversed flags", () => {
    const different = (id: string, status: string) =>
      row("100", { transaction_status: status, transaction_id: id });
    const r = planMovements(
      [
        different("1", "P"),
        different("2", "D"),
        different("3", "V"),
        row("3"),
        row("4"),
        row("9", { transaction_event_code: "T4198" }),
      ],
      config,
    );
    expect(r.ignored).toEqual({ pending: 1, denied: 1 });
    expect(r.review).toHaveLength(3);
    expect(r.movements).toEqual([]);
  });
  test("internal holds do not move total funds; associated real fees retain sign", () => {
    const result = planMovements(
      [row("-50", { transaction_event_code: "T2107", fee_amount: { value: "-0.75", currency_code: "USD" } })],
      config,
    );
    expect(result.movements).toHaveLength(1);
    expect(result.movements[0]!.journal.amount).toBe("0.75");
    expect(result.movements[0]!.relatedKeys).toBeUndefined();
  });
  test("relative refund and fee refund preserve signs and transaction reference", () => {
    const r = planMovements(
      [
        row(),
        row("-5", {
          transaction_id: "refund123",
          transaction_event_code: "T1107",
          paypal_reference_id: "ABC123",
          paypal_reference_id_type: "TXN",
          fee_amount: { value: "1.45", currency_code: "USD" },
        }),
      ],
      config,
    );
    expect(r.movements[1]!.journal.type).toBe("withdrawal");
    expect(r.movements[1]!.relatedKeys).toEqual([r.movements[0]!.key]);
    expect(r.movements[2]!.journal.type).toBe("deposit");
    expect(r.movements[2]!.relatedKeys).toEqual([r.movements[1]!.key]);
  });
  test("bank principal stays source-only while real fees still debit the PayPal wallet", () => {
    const p = planMovements(
      [
        row("-100", {
          transaction_event_code: "T0403",
          fee_amount: { currency_code: "USD", value: "-1.50" },
        }),
      ],
      config,
    );
    expect(p.bankEvents).toHaveLength(1);
    expect(p.bankEvents[0]).toMatchObject({ wallet: "10", amount: "-100", currency: "USD" });
    expect(p.movements).toHaveLength(1);
    expect(p.movements[0]).toMatchObject({ journal: { source_id: "10", amount: "1.5", type: "withdrawal" } });
    expect(p.movements[0]!.relatedKeys).toBeUndefined();
    expect(planMovements([row("-100", { transaction_event_code: "T2000" })], config).review).toHaveLength(1);
  });
  test("verified multi-currency legs form one native transfer; unpaired/ambiguous legs require review", () => {
    const out = row("-100", { transaction_event_code: "T0200" });
    const incoming = row("80", {
      transaction_event_code: "T0200",
      transaction_amount: { value: "80.5", currency_code: "EUR" },
    });
    const plan = planMovements([out, incoming], config);
    expect(plan.review).toEqual([]);
    expect(plan.movements).toHaveLength(1);
    expect(plan.movements[0]!.journal).toMatchObject({
      source_id: "10",
      destination_id: "11",
      amount: "100",
      currency_code: "USD",
      foreign_currency_code: "EUR",
      foreign_amount: "80.5",
    });
    expect(planMovements([incoming], config).review).toHaveLength(1);
    expect(
      planMovements([row("7", { transaction_amount: { value: "7.123", currency_code: "KWD" } })], config)
        .review,
    ).toHaveLength(1);
  });
});
test("dense result windows subdivide and verify merchant, page totals and timestamps", async () => {
  const queries: Record<string, string>[] = [];
  const start = Date.parse("2026-11-01T00:00:00Z");
  await history(
    async (p) => {
      queries.push(p);
      return {
        account_number: "MERCHANT",
        page: 1,
        total_items: queries.length === 1 ? 10000 : 0,
        total_pages: 1,
        transaction_details: [],
      };
    },
    "MERCHANT",
    start,
    start + 32 * DAY,
  );
  expect(queries.length).toBe(4);
  expect(Date.parse(queries[2]!.start_date!) - Date.parse(queries[1]!.end_date!)).toBe(1000);
  expect(Date.parse(queries[0]!.end_date!) - start).toBeLessThan(31 * DAY);
  await expect(
    history(
      async () => ({
        account_number: "wrong",
        page: 1,
        total_items: 0,
        total_pages: 1,
        transaction_details: [],
      }),
      "MERCHANT",
      start,
      start,
    ),
  ).rejects.toThrow("different merchant");
  await expect(
    history(
      async () => ({
        account_number: "MERCHANT",
        page: 1,
        total_items: 2,
        total_pages: 1,
        transaction_details: [],
      }),
      "MERCHANT",
      start,
      start,
    ),
  ).rejects.toThrow("incomplete");
});
test("activity export overlap is deduplicated with API data including BOM, timestamps and quoted text", () => {
  const header = "Date,Time,TimeZone,Transaction ID,Status,Currency,Gross,Fee,Net,Balance Impact,Type,Name";
  const raw =
    header +
    '\r\n11/01/2026,01:00:00,PDT,ABC123,Completed,USD,100.00,-3.49,96.51,Credit,Express,"Merchant, Inc."';
  const statement = readStatement("\ufeff" + raw, { Express: "T0006" });
  const api = row("100", { fee_amount: { value: "-3.49", currency_code: "USD" } });
  expect(planMovements([api, ...statement], config).movements).toHaveLength(2);
  expect(planMovements([api, ...statement], config).review).toEqual([]);
  expect(() => readStatement(raw.replace("96.51", "99.00"), { Express: "T0006" })).toThrow(
    "differs from net",
  );
  expect(() => readStatement(raw, {})).toThrow("map the statement Type");
});

test("empty PayPal windows omit transaction_details; positive counts still require it", async () => {
  const page = { account_number: "MERCHANT", page: 1, total_pages: 0, total_items: 0 };
  expect(await history(async () => page, "MERCHANT", 0, 0)).toEqual({ details: [], requests: 1 });
  await expect(history(async () => ({ ...page, total_items: 1 }), "MERCHANT", 0, 0)).rejects.toThrow(
    "pagination",
  );
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { withSourceHistory } from "./source-history";

test("commit source history only after verified journals, preserve confirmed partial results, allow corrected failed preflight", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paypal-verify-"));
  try {
    const progress = join(dir, "progress.sqlite"),
      state = join(dir, "state.sqlite");
    const sale = planMovements(
      [row("100", { fee_amount: { value: "-3.49", currency_code: "USD" } })],
      config,
    );
    const corrected = planMovements([row("100")], config);
    const ignored = planMovements([row("100", { transaction_event_code: "T1300" })], config);
    await withSourceHistory(progress, state, sale.observations, false, async () => 0);
    await expect(
      withSourceHistory(progress, state, sale.observations, true, async () => {
        throw Error("Firefly preflight failed");
      }),
    ).rejects.toThrow("preflight");
    expect(existsSync(progress)).toBe(false);
    await withSourceHistory(progress, state, corrected.observations, false, async () => 0);
    // Old versions pinned source observations before the write. An orphan preflight row
    // can be corrected, while a submitted old-format row is still protected.
    const old = new Database(progress, { create: true });
    old.exec("CREATE TABLE source_events(key TEXT PRIMARY KEY,signature TEXT NOT NULL)");
    old
      .query("INSERT INTO source_events VALUES (?,?)")
      .run(sale.observations[0]!.key, sale.observations[0]!.signature);
    old.close();
    await withSourceHistory(progress, state, corrected.observations, false, async () => 0);
    const db = new Database(state, { create: true });
    db.exec("CREATE TABLE imports(key TEXT PRIMARY KEY,journal_id TEXT)");
    const submit = () => db.query("INSERT INTO imports VALUES(?,?)").run(sale.movements[0]!.key, "12");
    await expect(
      withSourceHistory(progress, state, sale.observations, true, async () => {
        submit();
        throw Error("later fee dispatch failed");
      }),
    ).rejects.toThrow("later fee");
    await expect(
      withSourceHistory(progress, state, corrected.observations, false, async () => 0),
    ).rejects.toThrow("event changed");
    await withSourceHistory(
      progress,
      state,
      [...sale.observations, ...ignored.observations],
      true,
      async () => db.query("INSERT INTO imports VALUES(?,?)").run(sale.movements[1]!.key, "13"),
    );
    const saved = new Database(progress, { readonly: true });
    expect(saved.query("SELECT count(*) n FROM verified_events").get()).toEqual({ n: 1 });
    saved.close();
    db.close();
    await expect(
      withSourceHistory(progress, state, corrected.observations, true, async () => 0),
    ).rejects.toThrow("event changed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("a prior confirmed or uncertain fee cannot vanish when progress records are missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paypal-gap-"));
  try {
    const progress = join(dir, "progress.sqlite"),
      state = join(dir, "imports.sqlite"),
      r = planMovements([row("100")], config);
    const db = new Database(state);
    db.exec("CREATE TABLE imports(key TEXT PRIMARY KEY,journal_id TEXT)");
    db.query("INSERT INTO imports VALUES(?,NULL)").run(r.observations[0]!.key + ":fee");
    await expect(withSourceHistory(progress, state, r.observations, false, async () => 0)).rejects.toThrow(
      "event changed",
    );
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("card funding cannot become expenses or revenue, regardless of amount direction", () => {
  for (const code of ["T0600", "T0700", "T0701"])
    for (const n of ["10", "-10"]) {
      const r = planMovements([row(n, { transaction_event_code: code })], config);
      expect(r.movements).toEqual([]);
      expect(r.review[0]?.reason).toContain("card account");
    }
});
test("conversion pairs require reference identity plus a nearby instant including across UTC midnight", () => {
  const out = row("-100", {
    transaction_id: "X",
    transaction_event_code: "T0200",
    transaction_initiation_date: "2026-11-01T23:59:59Z",
  });
  const incoming = (at: string, ref?: string) =>
    row("80", {
      transaction_id: "Y",
      transaction_event_code: "T0200",
      paypal_reference_id_type: "TXN",
      paypal_reference_id: ref,
      transaction_amount: { value: "80", currency_code: "EUR" },
      transaction_initiation_date: at,
    });
  expect(planMovements([out, incoming("2026-11-02T00:00:02Z", "X")], config).movements).toHaveLength(1);
  expect(planMovements([out, incoming("2026-11-02T09:00:01+09:00", "X")], config).movements).toHaveLength(1);
  expect(planMovements([out, incoming("2026-11-01T15:00:01Z", "X")], config).movements).toHaveLength(0);
  expect(planMovements([out, incoming("2026-11-02T00:00:02Z", "unrelated")], config).movements).toHaveLength(
    0,
  );
});
test("rolling cutoff retry reports its exact gap, is bounded, and propagates unrelated errors", async () => {
  const now = Date.parse("2026-11-18T12:00:00Z"),
    start = historyRange(now).start;
  const queries: string[] = [];
  const response = { page: 1, total_pages: 0, total_items: 0, account_number: "MERCHANT" };
  const search = async (p: Record<string, string>) => {
    queries.push(p.start_date!);
    if (queries.length === 1) throw new ReportingError(400, "INVALID_REQUEST/INVALID_DATE_RANGE");
    return response;
  };
  const r = await history(search, "MERCHANT", start, start + DAY, () => start + 8000);
  expect(r.expiredInterval).toEqual({
    from: queries[0],
    through: new Date(start + 9000).toISOString().replace(".000Z", "Z"),
  });
  expect(Date.parse(queries[1]!)).toBe(start + 10000);
  for (const [code, delta] of [
    ["INVALID_DATE_RANGE", 60000],
    ["INVALID_REQUEST/WRONG_FIELD", 2000],
  ] as const)
    await expect(
      history(
        async () => {
          throw new ReportingError(400, code);
        },
        "MERCHANT",
        start,
        start + DAY,
        () => start + delta,
      ),
    ).rejects.toThrow(code);
  await expect(
    history(
      async () => {
        throw new ReportingError(400, "INVALID_REQUEST");
      },
      "MERCHANT",
      start,
      start + DAY,
    ),
  ).rejects.toThrow("INVALID_REQUEST");
});
import { assessTransfers, bankReport, savedTransfers, saveTransfers } from "./bank-transfers";
import type { Group, Journal } from "../shared/firefly";

const withdrawal = (id = "W1") =>
  row("-500.4400", {
    transaction_id: id,
    transaction_event_code: "T0403",
    bank_reference_id: "BANK123",
  });
const bankJournal: Journal = {
  transaction_journal_id: "55",
  external_id: "mercury:configured-bank:ACH1",
  internal_reference: "other",
  type: "transfer",
  date: "2026-11-02T08:00:00Z",
  currency_code: "USD",
  amount: "500.440000",
  source_id: "10",
  destination_id: "12",
  description: "PAYPAL; TRANSFER; Account holder",
};
const group = (...transactions: Journal[]): Group[] => [{ id: "5", attributes: { transactions } }];
const recent = Date.parse("2026-11-04T08:00:00Z");
test("only mutually unique, source-backed, timely transfers between the actual wallet and bank match", () => {
  const p = planMovements([withdrawal()], config);
  const assess = (...journals: Journal[]) =>
    assessTransfers([], p.bankEvents, p.observations, group(...journals), config, recent)[0]!.assessment;
  expect(assess(bankJournal)).toMatchObject({
    status: "matched",
    journalId: "55",
    mercuryKey: bankJournal.external_id,
  });
  for (const diff of [
    { external_id: "paypal:something" },
    { destination_id: "99" },
    { source_id: "11" },
    { amount: "500.45" },
    { currency_code: "EUR" },
    { description: "Payroll transfer" },
    { date: "2026-10-31T08:00:00Z" },
    { date: "2026-11-08T08:00:01Z" },
    { internal_reference: "paypal:another:withdrawal" },
  ])
    expect(assess({ ...bankJournal, ...diff }).status).toBe("pending");
  expect(
    assess({ ...bankJournal, description: "Edits", notes: "original\nPayPal bank settlement" }).status,
  ).toBe("matched");
  expect(
    assess(bankJournal, { ...bankJournal, external_id: "mercury:bank:ACH2", transaction_journal_id: "56" })
      .status,
  ).toBe("review");
  const two = planMovements([withdrawal("A"), withdrawal("B")], config);
  expect(
    assessTransfers([], two.bankEvents, two.observations, group(bankJournal), config, recent).map(
      (row) => row.assessment.status,
    ),
  ).toEqual(["review", "review"]);
  expect(
    assessTransfers([], p.bankEvents, p.observations, [], config, recent + 8 * DAY)[0]!.assessment.status,
  ).toBe("review");
});

test("bank evidence survives cursors, conflicting updates, and absent or changed destination journals", () => {
  const dir = mkdtempSync(join(tmpdir(), "paypal-payout-"));
  try {
    const file = join(dir, "progress.sqlite"),
      scope = "origin/live/merchant";
    const p = planMovements([withdrawal()], config);
    const first = assessTransfers([], p.bankEvents, p.observations, [], config, recent);
    expect(first[0]!.assessment.status).toBe("pending");
    saveTransfers(file, scope, first);
    expect(savedTransfers(file, "another merchant/instance")).toEqual([]);
    const second = assessTransfers(savedTransfers(file, scope), [], [], group(bankJournal), config, recent);
    expect(bankReport(second)[0]).toMatchObject({
      currency: "USD",
      amount: "-500.44",
      walletId: "10",
      status: "matched",
      journalId: "55",
    });
    expect(second[0]!.event.bankReference).toBe("BANK123");
    saveTransfers(file, scope, second);
    const saved = savedTransfers(file, scope);
    expect(assessTransfers(saved, [], [], [], config, recent)[0]!.assessment.status).toBe("review");
    expect(
      assessTransfers(
        saved,
        [],
        [],
        group({ ...bankJournal, transaction_journal_id: "56" }),
        config,
        recent,
      )[0]!.assessment.status,
    ).toBe("review");
    const other = planMovements(
      [row("-500.44", { transaction_id: "W1", transaction_event_code: "T0403", transaction_status: "P" })],
      config,
    );
    expect(() => assessTransfers(saved, other.bankEvents, other.observations, [], config, recent)).toThrow(
      "Previously observed",
    );
    const changed = planMovements(
      [
        row("-500.44", {
          transaction_id: "W1",
          transaction_event_code: "T0403",
          bank_reference_id: "CHANGED",
        }),
      ],
      config,
    );
    expect(() =>
      assessTransfers(saved, changed.bankEvents, changed.observations, [], config, recent),
    ).toThrow("Conflicting PayPal bank");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("foreign wallets and arbitrary bank transfers require explicit evidence", () => {
  const nonUSD = row("10", {
    transaction_event_code: "T0300",
    transaction_amount: { value: "10.50", currency_code: "EUR" },
  });
  const p = planMovements([nonUSD], config);
  const key = p.bankEvents[0]!.key;
  expect(p.movements).toHaveLength(0);
  const resolved = {
    ...bankJournal,
    external_id: "",
    source_id: "68",
    destination_id: "11",
    internal_reference: key,
    amount: "12.20",
    currency_code: "USD",
    foreign_amount: "10.50",
    foreign_currency_code: "EUR",
  };
  const check = (journals: Journal[], mapping: Config = config) =>
    assessTransfers([], p.bankEvents, p.observations, group(...journals), mapping, recent)[0]!.assessment;
  expect(check([resolved])).toMatchObject({
    status: "matched",
    bankId: "68",
    reason: "Exact PayPal internal reference.",
  });
  expect(check([{ ...resolved, internal_reference: "some other key" }]).status).toBe("review");
  expect(check([{ ...resolved, foreign_amount: "10.51" }]).status).toBe("review");
  expect(check([resolved, { ...resolved, transaction_journal_id: "56" }]).status).toBe("review");
  const missingWallet = { ...config, wallets: { USD: "10" } };
  expect(planMovements([nonUSD], missingWallet).bankEvents[0]?.wallet).toBe(null);
  expect(check([resolved], missingWallet).reason).toContain("wallet mapping");
});
