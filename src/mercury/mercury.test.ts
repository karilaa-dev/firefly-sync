import { describe, expect, test } from "bun:test";
import { planTransactions, sourceKey } from "./normalize";
import { Mercury, parseTransaction, type Inventory, type Transaction } from "./provider";
import { validateConfig, type Config } from "./config";

const config: Config = {
  accounts: { bank: "11", saving: "12" },
  cards: { card: { accountId: "facility", fireflyId: "13" } },
  paypalSettlementAccountIds: ["bank"],
  paypalWalletId: "14",
};
const inventory: Inventory = {
  accounts: [
    { id: "bank", name: "Checking", kind: "checking" },
    { id: "saving", name: "Savings", kind: "savings" },
  ],
  cards: [{ id: "card", name: "IO", accountId: "facility" }],
  creditAccountIds: ["facility"],
};
function row(attrs: Partial<Transaction> = {}): Transaction {
  return {
    id: "purchase",
    accountId: "facility",
    kind: "creditCardTransaction",
    cardId: "card",
    amount: -10,
    counterpartyName: "Cloud supplier",
    status: "sent",
    createdAt: "2026-11-01T10:05:03.123456Z",
    postedAt: "2026-11-02T10:05:03Z",
    ...attrs,
  };
}
const run = (
  tx: Transaction[],
  lookup: (id: string) => Promise<Transaction> = async () => {
    throw new Error("unexpected lookup");
  },
) => planTransactions(tx, config, inventory, lookup);

describe("Mercury statement translation", () => {
  test("preserves dollars on each card and merchant amount in smallest currency units, without business fields", async () => {
    const result = await run([
      row({ merchant: { currency: "JPY", amount: -1300 } }),
      row({ id: "bhd", merchant: { currency: "BHD", amount: -3852 } }),
    ]);
    expect(result.issues).toEqual([]);
    expect(result.movements[0]?.journal).toMatchObject({
      source_id: "13",
      destination_name: "Cloud supplier",
      amount: "10.00",
      foreign_currency_code: "BHD",
      foreign_amount: "3.852",
    });
    expect(result.movements[1]?.journal.foreign_amount).toBe("1300");
    for (const { journal } of result.movements)
      expect(
        Object.keys(journal).some((k) => ["tags", "category_name", "budget_id", "bill_id"].includes(k)),
      ).toBe(false);
  });
  test("routes debit purchases from cash, late credits from the card", async () => {
    const result = await run([
      row({ id: "debit", accountId: "bank", kind: "debitCardTransaction", cardId: "debitcard" }),
      row({ amount: 2.11 }),
    ]);
    expect(
      result.movements.map((m) => [
        m.journal.type,
        m.journal.source_id ?? "",
        m.journal.destination_id ?? "",
      ]),
    ).toEqual([
      ["withdrawal", "11", ""],
      ["deposit", "", "13"],
    ]);
  });
  test("resolves a fee original outside the window and preserves the exact source relationship", async () => {
    const original = row();
    const fee = row({
      id: "fee",
      amount: -0.16,
      cardId: null,
      kind: "cardInternationalTransactionFee",
      relatedTransactions: [
        {
          accountId: "facility",
          id: "purchase",
          relationKind: "FeePaymentToOriginalTransaction",
          amount: -10,
        },
      ],
    });
    const result = await run([fee], async () => original);
    expect(result.issues).toEqual([]);
    expect(result.movements[0]).toMatchObject({
      key: "mercury:facility:fee",
      relatedKeys: [sourceKey(original)],
      journal: { source_id: "13", amount: "0.16", internal_reference: "cardInternationalTransactionFee" },
    });
    expect((await run([fee], async () => row({ amount: -10.01 }))).issues.length).toBe(1);
    expect((await run([fee], async () => row({ status: "pending" }))).issues.length).toBe(1);
  });
  test("does not manufacture charges for a reversal, uncertain attribution or unposted event", async () => {
    const result = await run([
      row({ id: "rev", status: "reversed" }),
      row({ id: "pending", status: "pending", postedAt: null }),
      row({ id: "unknown", cardId: null }),
    ]);
    expect(result.movements).toHaveLength(0);
    expect(result.issues).toHaveLength(2);
    expect(result.skipped).toEqual({ pending: 1 });
  });
  test("routes identified PayPal bank settlements directly and holds unknown PayPal bank records", async () => {
    const result = await run([
      row({
        id: "bankDeposit",
        accountId: "bank",
        cardId: null,
        kind: "other",
        amount: 5,
        counterpartyName: "PayPal",
        bankDescription: "PAYPAL; TRANSFER; ID ABC",
      }),
    ]);
    expect(result.movements[0]?.journal).toMatchObject({
      type: "transfer",
      source_id: "14",
      destination_id: "11",
      amount: "5.00",
    });
    const ordinary = await run([
      row({
        accountId: "bank",
        cardId: null,
        kind: "other",
        amount: 5,
        counterpartyName: "PayPal",
        bankDescription: "customer purchase",
      }),
    ]);
    expect(ordinary.issues).toHaveLength(1);
    expect(ordinary.movements).toHaveLength(0);
    const wrongBank = await run([
      row({
        accountId: "saving",
        cardId: null,
        kind: "other",
        amount: 5,
        counterpartyName: "PayPal",
        bankDescription: "PAYPAL; TRANSFER; X",
      }),
    ]);
    expect(wrongBank.issues).toHaveLength(1);
    const wrongSender = await run([
      row({
        accountId: "bank",
        cardId: null,
        kind: "other",
        amount: 5,
        counterpartyName: "Unknown",
        bankDescription: "PAYPAL; TRANSFER; X",
      }),
    ]);
    expect(wrongSender.issues).toHaveLength(1);
    const ordinaryCard = await run([
      row({
        accountId: "bank",
        cardId: "debit123",
        kind: "debitCardTransaction",
        counterpartyName: "PayPal",
      }),
    ]);
    expect(ordinaryCard.movements[0]?.journal.type).toBe("withdrawal");
  });
});

describe("paired statement entries", () => {
  const debit = row({
    id: "out",
    accountId: "bank",
    counterpartyId: "saving",
    kind: "internalTransfer",
    cardId: null,
  });
  const credit = row({
    id: "in",
    accountId: "saving",
    counterpartyId: "bank",
    kind: "internalTransfer",
    cardId: null,
    amount: 10,
  });
  test("identical internal transfer is imported once in either order", async () => {
    const a = await run([credit, debit]);
    expect(a.issues).toEqual([]);
    expect(a.movements.length).toBe(1);
    expect(a.movements[0]?.creditKey).toBe(sourceKey(credit));
    expect(a.movements[0]?.journal).toMatchObject({
      source_id: "11",
      destination_id: "12",
      notes: sourceKey(credit),
    });
    expect(await run([debit, credit])).toEqual(a);
  });
  test("different dates use both statement dates; ambiguities are held", async () => {
    const result = await run([debit, { ...credit, postedAt: "2026-11-03T12:00:00Z" }]);
    expect(result.movements).toHaveLength(1);
    expect(result.movements[0]).toMatchObject({
      key: sourceKey(debit),
      journal: { source_id: "11", destination_id: "12", date: debit.postedAt, book_date: "2026-11-03" },
    });
    expect(result.movements[0]?.journal.notes).toContain("2026-11-03T12:00:00Z");
    expect((await run([credit, debit, { ...debit, id: "second" }])).issues.length).toBe(3);
  });
  const paid = row({
    id: "repay",
    accountId: "bank",
    cardId: null,
    kind: "other",
    bankDescription: "IO AUTOPAY",
  });
  const received = row({
    id: "facilityPaid",
    amount: 10,
    cardId: null,
    kind: "other",
    bankDescription: "MERCURY INITIATED PAYMENT",
  });
  test("a shared repayment uses the sole outstanding card; insufficient history and ambiguous counterparts require review", async () => {
    const charge = row({ postedAt: "2026-11-01T09:00:00Z" });
    const result = await run([received, paid, charge]);
    expect(result.issues).toEqual([]);
    const payment = result.movements.find((m) => m.key === sourceKey(paid));
    expect(payment?.journal).toMatchObject({ source_id: "11", destination_id: "13" });
    expect(payment?.journal.notes).toContain(sourceKey(received));
    expect(payment?.journal.notes).toContain("Card allocation from posted Mercury balances.");
    expect((await run([received, paid])).movements).toHaveLength(0);
    expect((await run([received, paid, charge, { ...paid, id: "another" }])).issues).toHaveLength(3);
  });
  test("a full multi-card payoff splits in cents with stable keys and uses older activity on bounded runs", async () => {
    const cfg = { ...config, cards: { ...config.cards, second: { accountId: "facility", fireflyId: "17" } } };
    const rows = [
      row({ id: "old", postedAt: "2026-09-01T12:00:00Z", amount: -6.1 }),
      row({ id: "new", cardId: "second", postedAt: "2026-11-01T12:00:00Z", amount: -3.9 }),
      received,
      paid,
    ];
    const plan = (input: Transaction[], mapping: Config = cfg) =>
      planTransactions(
        input,
        mapping,
        inventory,
        async () => {
          throw new Error("lookup");
        },
        (tx) => tx.id === paid.id,
      );
    const out = await plan(rows);
    expect(out.issues).toEqual([]);
    expect(out.movements.map((m) => [m.key, m.journal.amount, m.journal.destination_id])).toEqual([
      [sourceKey(paid), "6.10", "13"],
      [sourceKey(paid) + ":card:second", "3.90", "17"],
    ]);
    expect(await plan(rows.toReversed())).toEqual(out);
    const partial = rows.map((tx) =>
      tx === paid ? { ...paid, amount: -5 } : tx === received ? { ...received, amount: 5 } : tx,
    );
    expect((await plan(partial)).issues[0]?.reason).toContain("repaymentAllocations");
    const manual = await plan(partial, {
      ...cfg,
      repaymentAllocations: { repay: { second: "2.10", card: "2.90" } },
    });
    expect(manual.issues).toEqual([]);
    expect(manual.movements[0]?.journal.notes).toContain(
      "Card allocation from configured repayment amounts.",
    );
    expect(manual.movements.map((m) => m.journal.amount)).toEqual(["2.90", "2.10"]);
    expect(
      (await plan(partial, { ...cfg, repaymentAllocations: { repay: { card: "4.99" } } })).issues[0]?.reason,
    ).toContain("add up");
    expect(
      (await plan(partial, { ...cfg, repaymentAllocations: { repay: { unmapped: "5.00" } } })).issues[0]
        ?.reason,
    ).toContain("conflicts");
  });
  test("two same-time repayments of different amounts both pay the single card that owes the balance", async () => {
    const purchase = row({ amount: -275, postedAt: "2026-11-01T09:00:00Z" });
    const payments = [
      { ...paid, amount: -120.63 },
      { ...received, amount: 120.63 },
      { ...paid, id: "out2", amount: -154.37 },
      { ...received, id: "in2", amount: 154.37 },
    ];
    const out = await run([...payments, purchase]);
    expect(out.issues).toEqual([]);
    expect(
      out.movements
        .filter((m) => m.journal.type === "transfer")
        .map((m) => [m.journal.destination_id, m.journal.amount]),
    ).toEqual([
      ["13", "154.37"],
      ["13", "120.63"],
    ]);
  });
  test("a prior unidentified facility posting prevents inference even when excluded by a date filter", async () => {
    const historical = row({ id: "unknown", amount: -0.01, cardId: null, postedAt: "2026-09-01T00:00:00Z" });
    const known = row({ amount: -10, postedAt: "2026-10-15T00:00:00Z" });
    const out = await planTransactions(
      [historical, received, paid, known],
      config,
      inventory,
      async () => {
        throw new Error("lookup");
      },
      (tx) => tx === paid,
    );
    expect(out.issues[0]?.reason).toContain("repaymentAllocations");
    expect(out.movements).toHaveLength(0);
  });
  test("a provider supplied card on the credit entry routes the repayment directly", async () => {
    const result = await run([paid, { ...received, cardId: "card" }]);
    expect(result.movements[0]?.journal.destination_id).toBe("13");
    expect(result.movements[0]?.journal.notes).toContain("Repayment card identified by Mercury.");
  });
});

describe("API and mapping preflight", () => {
  test("mapping rejects shared Firefly IDs, missing cards and wrong parents", () => {
    expect(() => validateConfig(config, inventory)).not.toThrow();
    expect(() => validateConfig({ ...config, paypalWalletId: "13" }, inventory)).toThrow();
    expect(() =>
      validateConfig({ ...config, repaymentAllocations: { out: { card: "0.00" } } }, inventory),
    ).toThrow();
    expect(() => validateConfig({ ...config, cards: {} }, inventory)).toThrow();
    expect(() =>
      validateConfig({ ...config, cards: { card: { accountId: "different", fireflyId: "13" } } }, inventory),
    ).toThrow();
  });
  test("uses cursor until exhaustion, independent of short pages; detects repeated cursor", async () => {
    const calls: URL[] = [];
    const mock = async (input: URL | string | Request) => {
      const url = new URL(String(input));
      calls.push(url);
      return Response.json({ transactions: url.searchParams.has("start_after") ? [] : [row()] });
    };
    const client = new Mercury("fake", mock as typeof fetch);
    expect(await client.transactions({ postedStart: "2026-01-01T00:00:00Z" })).toHaveLength(1);
    expect(calls[1]?.searchParams.get("start_after")).toBe("purchase");
    expect(calls[1]?.searchParams.get("postedStart")).toBe("2026-01-01T00:00:00Z");
    expect(calls.every((c) => c.origin === "https://api.mercury.com")).toBe(true);
    const repeat = new Mercury("fake", (async () =>
      Response.json({ transactions: [row()] })) as unknown as typeof fetch);
    await expect(repeat.transactions()).rejects.toThrow("repeated");
  });
  test("invalid relation amounts or dates reject the response", () => {
    expect(() => parseTransaction({ ...row(), postedAt: "yesterday" })).toThrow();
    expect(() =>
      parseTransaction({ ...row(), relatedTransactions: [{ id: "original", amount: null }] }),
    ).toThrow();
  });
});

test("official refund, provisional credit and reversal edges inherit the card along original-only paths", async () => {
  const charge = row();
  const linked = (id: string, parent: Transaction, relationKind: string, amount: number) =>
    row({
      id,
      amount,
      cardId: null,
      kind: "other",
      relatedTransactions: [
        { accountId: parent.accountId, id: parent.id, amount: parent.amount, relationKind },
      ],
    });
  for (const relationKind of [
    "MerchantRefundToOriginalCharge",
    "MerchantRefundToFraudulentCharge",
    "ProvisionalCreditToOriginalCharge",
  ]) {
    const refund = linked("refund", charge, relationKind, 10);
    const reverse = linked(
      "reverse",
      refund,
      relationKind.startsWith("Provisional")
        ? "ReversalToProvisionalCredit"
        : "ProvisionalCreditReversalToMerchantRefund",
      -10,
    );
    const incomingData = [charge, refund];
    const got = await run([reverse], async (id) => incomingData.find((r) => r.id === id)!);
    expect(got.issues).toEqual([]);
    expect(got.movements[0]).toMatchObject({
      relatedKeys: [sourceKey(refund)],
      journal: { source_id: "13" },
    });
  }
});

test("fee rebate and rebate-reversal follow multiple source records while linking only their direct parents", async () => {
  const original = row();
  const related = (id: string, amount: number, parent: Transaction, relationKind: string) =>
    row({
      id,
      amount,
      cardId: null,
      kind: "cardInternationalTransactionFee",
      relatedTransactions: [
        { id: parent.id, accountId: parent.accountId, amount: parent.amount, relationKind },
      ],
    });
  const fee = related("fee", -0.15, original, "FeePaymentToOriginalTransaction");
  const rebate = related("rebate", 0.15, fee, "FeeRebateToFeePayment");
  const reversal = related("reversal", -0.15, rebate, "FeeRebateReversalToFeeRebate");
  const refundedFee = related("refundFee", 0.15, fee, "FeeReversalToFeePayment");
  // Mercury supplies reciprocal edges as well.
  fee.relatedTransactions!.push({
    id: rebate.id,
    accountId: rebate.accountId,
    amount: rebate.amount,
    relationKind: "FeePaymentToFeeRebate",
  });
  const all = [original, fee, rebate, reversal, refundedFee];
  const got = await run([reversal, refundedFee], async (id) => all.find((r) => r.id === id)!);
  expect(got.issues).toEqual([]);
  expect(got.movements.find((r) => r.key === sourceKey(reversal))).toMatchObject({
    relatedKeys: [sourceKey(rebate)],
    journal: { source_id: "13" },
  });
  expect(got.movements.find((r) => r.key === sourceKey(refundedFee))).toMatchObject({
    relatedKeys: [sourceKey(fee)],
    journal: { destination_id: "13" },
  });
  const loop = related("reversal", -0.15, reversal, "FeeRebateReversalToFeeRebate");
  expect((await run([loop])).issues[0]?.reason).toContain("Cyclic");
});

test("reciprocal transfers tolerate small creation-time skew, but ambiguous or distant matches stay in review", async () => {
  const deb = row({ accountId: "bank", counterpartyId: "saving", kind: "internalTransfer", cardId: null });
  const cred = row({
    id: "pair",
    accountId: "saving",
    counterpartyId: "bank",
    kind: "internalTransfer",
    cardId: null,
    amount: 10,
    createdAt: "2026-11-01T10:05:06Z",
  });
  expect((await run([deb, cred])).movements).toHaveLength(1);
  const ambiguous = await run([deb, cred, { ...deb, id: "same", createdAt: "2026-11-01T10:05:12Z" }]);
  expect(ambiguous.movements).toHaveLength(0);
  expect(ambiguous.issues).toHaveLength(3);
  expect((await run([deb, { ...cred, createdAt: "2026-11-01T10:25:00Z" }])).issues).toHaveLength(2);
});
