import type { Config } from "./config";
import { usd, type Transaction } from "./provider";

export function repayment(tx: Transaction) {
  return (
    tx.kind === "other" &&
    ["MERCURY INITIATED PAYMENT", "IO AUTOPAY"].includes(tx.bankDescription?.trim().toUpperCase() ?? "")
  );
}

type Payment = { debit: Transaction; credit: Transaction; parts: [string, string][]; allocationNote: string };
const cents = (amount: number) => BigInt(usd(amount).replace(".", ""));
const dollars = (amount: bigint) =>
  (amount / 100n).toString() + "." + (amount % 100n).toString().padStart(2, "0");

function allocate(
  debit: Transaction,
  credit: Transaction,
  suppliedCard: string | undefined,
  config: Config,
  owed: Map<string, bigint>,
  complete: boolean,
): [string, bigint][] {
  const amount = cents(credit.amount);
  const override = config.repaymentAllocations?.[debit.id];
  if (override) {
    const parts = Object.entries(override).map(([card, value]): [string, bigint] => {
      if (
        config.cards[card]?.accountId !== credit.accountId ||
        (suppliedCard && suppliedCard !== card) ||
        typeof value !== "string" ||
        !/^(0|[1-9]\d{0,11})\.\d{2}$/.test(value) ||
        value === "0.00"
      )
        throw new Error("Configured repayment allocation conflicts with the card, facility or USD amount.");
      return [card, BigInt(value.replace(".", ""))];
    });
    if (parts.reduce((total, [, value]) => total + value, 0n) !== amount)
      throw new Error("Configured card amounts must add up to the Mercury repayment.");
    return parts;
  }
  if (suppliedCard) {
    if (config.cards[suppliedCard]?.accountId !== credit.accountId)
      throw new Error("Mercury repayment names an unmapped card.");
    return [[suppliedCard, amount]];
  }
  if (complete) {
    const open = [...owed].filter(([, value]) => value > 0n);
    // If a different card has a credit balance, the facility may apply it to an
    // outstanding card. Only infer from a complete ledger with unambiguous debt.
    if (![...owed.values()].some((value) => value < 0n)) {
      if (open.length === 1 && amount <= open[0]![1]) return [[open[0]![0], amount]];
      if (open.length && open.reduce((total, [, value]) => total + value, 0n) === amount) return open;
    }
  }
  throw new Error(
    "Cannot assign Mercury repayment to cards from the posted balances. Set repaymentAllocations for checking transaction " +
      debit.id +
      ".",
  );
}

export async function planRepayments(
  rows: Transaction[],
  config: Config,
  facilities: Set<string>,
  resolveCard: (tx: Transaction) => Promise<string | undefined>,
) {
  const result = new Map<string, Payment | Error>();
  const payments = rows.filter(
    (tx) => repayment(tx) && tx.status === "sent" && tx.postedAt && tx.amount !== 0,
  );
  if (!payments.length) return result;
  const pairs = new Map<string, Transaction>();
  const byAmount = new Map<string, Transaction[]>();
  for (const tx of payments) {
    const key = usd(tx.amount);
    if (!byAmount.has(key)) byAmount.set(key, []);
    byAmount.get(key)!.push(tx);
  }
  function candidates(tx: Transaction) {
    const bank = Object.hasOwn(config.accounts, tx.accountId) && tx.amount < 0;
    if (!bank && !(facilities.has(tx.accountId) && tx.amount > 0)) return [];
    return byAmount
      .get(usd(tx.amount))!
      .filter(
        (other) =>
          other.amount === -tx.amount &&
          (bank ? facilities.has(other.accountId) : Object.hasOwn(config.accounts, other.accountId)) &&
          Math.abs(Date.parse(other.postedAt!) - Date.parse(tx.postedAt!)) <= 7 * 86400000 &&
          (!facilities.has(tx.counterpartyId ?? "") || tx.counterpartyId === other.accountId) &&
          (!Object.hasOwn(config.accounts, tx.counterpartyId ?? "") || tx.counterpartyId === other.accountId),
      );
  }
  for (const tx of payments) {
    const possible = candidates(tx);
    const reciprocal = possible.length === 1 ? candidates(possible[0]!) : [];
    if (reciprocal.length === 1 && reciprocal[0]!.id === tx.id) pairs.set(tx.id, possible[0]!);
    else
      result.set(
        tx.id,
        new Error("Repayment has no unique Mercury checking/facility counterpart within seven days."),
      );
  }

  const events = rows
    .filter(
      (tx) =>
        facilities.has(tx.accountId) &&
        tx.postedAt &&
        tx.amount !== 0 &&
        (tx.status === "sent" || tx.status === "reversed"),
    )
    .sort((a, b) => Date.parse(a.postedAt!) - Date.parse(b.postedAt!) || a.id.localeCompare(b.id));
  const timestampKey = (tx: Transaction) => tx.accountId + ":" + Date.parse(tx.postedAt!);
  const activityTimes = new Set(events.filter((tx) => !repayment(tx)).map(timestampKey));
  const balances = new Map<string, Map<string, bigint>>();
  const incomplete = new Set<string>();
  for (const tx of events) {
    if (!balances.has(tx.accountId)) balances.set(tx.accountId, new Map());
    const owed = balances.get(tx.accountId)!;
    const debit = pairs.get(tx.id);
    try {
      if (tx.status === "reversed") throw new Error("Mercury reports a reversed card posting.");
      const card = await resolveCard(tx);
      if (!repayment(tx)) {
        if (!card || config.cards[card]?.accountId !== tx.accountId)
          throw new Error("Cannot assign card posting to an account.");
        owed.set(card, (owed.get(card) ?? 0n) + (tx.amount < 0 ? cents(tx.amount) : -cents(tx.amount)));
        continue;
      }
      if (!debit) throw result.get(tx.id);
      const complete = !incomplete.has(tx.accountId) && !activityTimes.has(timestampKey(tx));
      const parts = allocate(debit, tx, card, config, owed, complete).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      for (const [id, value] of parts) owed.set(id, (owed.get(id) ?? 0n) - value);
      const allocationNote = config.repaymentAllocations?.[debit.id]
        ? "Card allocation from configured repayment amounts."
        : card
          ? "Repayment card identified by Mercury."
          : "Card allocation from posted Mercury balances.";
      const payment: Payment = {
        debit,
        credit: tx,
        parts: parts.map(([id, value]) => [id, dollars(value)]),
        allocationNote,
      };
      result.set(tx.id, payment);
      result.set(debit.id, payment);
    } catch (e) {
      // A gap invalidates subsequent inference on this facility, including when a
      // date filter hides the earlier row. Explicit allocations remain usable.
      incomplete.add(tx.accountId);
      if (debit) {
        const error = e instanceof Error ? e : new Error("Cannot resolve Mercury repayment.");
        result.set(tx.id, error);
        result.set(debit.id, error);
      }
    }
  }
  return result;
}
