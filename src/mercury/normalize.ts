import type { Movement } from "../shared/import";
import { usd, identifier, type Transaction, type Inventory, type Relation } from "./provider";
import type { Config } from "./config";
import { planRepayments, repayment } from "./repayments";

export const sourceKey = (row: Pick<Transaction, "id" | "accountId">) =>
  "mercury:" + row.accountId + ":" + row.id;
// Edges point from a dependent posting toward its supporting transaction. The
// API also returns inverse edges on the parent; following both would form cycles.
const originalKinds = new Set([
  "FeePaymentToOriginalTransaction",
  "MerchantRefundToOriginalCharge",
  "MerchantRefundToFraudulentCharge",
  "ProvisionalCreditToOriginalCharge",
  "ReversalToProvisionalCredit",
  "ProvisionalCreditReversalToMerchantRefund",
  "FeeRebateToFeePayment",
  "FeeReversalToFeePayment",
  "FeeRebateReversalToFeeRebate",
  "ReturnToOriginalTransaction",
  "GiftCompensationToOriginalTransaction",
  "FeeAtmReimbursementToAtmTransaction",
  "AtmReimbursementReversalToAtmTransaction",
]);
const originalsOf = (tx: Transaction) =>
  (tx.relatedTransactions ?? []).filter((r) => originalKinds.has(r.relationKind));
const TRANSFER_CLOCK_SKEW_MS = 60_000;
const DAY = 86400000;
const sign = (row: Transaction) => Math.sign(row.amount);
const day = (row: Transaction) => new Date(row.postedAt!).toISOString().slice(0, 10);

function cardId(tx: Transaction) {
  const ids = new Set(
    [tx.cardId, tx.details?.creditCardInfo?.id, tx.details?.debitCardInfo?.id].filter(Boolean),
  );
  if (ids.size > 1) throw new Error("Conflicting card IDs.");
  return [...ids][0] ?? undefined;
}

function foreign(tx: Transaction): Record<string, string> {
  const merchant = tx.merchant;
  if (merchant?.currency && merchant.currency !== "USD" && merchant.amount != null) {
    if (
      !/^[A-Z]{3}$/.test(merchant.currency) ||
      !Number.isSafeInteger(merchant.amount) ||
      Math.sign(merchant.amount) !== sign(tx)
    )
      throw new Error("Invalid original merchant currency or signed minor-unit amount.");
    const digits = new Intl.NumberFormat("en", {
      style: "currency",
      currency: merchant.currency,
    }).resolvedOptions().maximumFractionDigits!;
    const raw = Math.abs(merchant.amount)
      .toString()
      .padStart(digits + 1, "0");
    return {
      foreign_currency_code: merchant.currency,
      foreign_amount: digits ? raw.slice(0, -digits) + "." + raw.slice(-digits) : raw,
    };
  }
  const fx = tx.currencyExchangeInfo;
  if (fx) {
    const legs = [
      [fx.convertedFromCurrency, fx.convertedFromAmount],
      [fx.convertedToCurrency, fx.convertedToAmount],
    ] as const;
    const base = legs.find(([currency]) => currency === "USD");
    const other = legs.find(([currency]) => currency !== "USD");
    if (
      !base ||
      !other ||
      Math.abs(base[1]) !== Math.abs(tx.amount) ||
      !/^[A-Z]{3}$/.test(other[0]) ||
      !Number.isFinite(other[1]) ||
      other[1] === 0
    )
      throw new Error("Currency conversion lacks an exact USD leg and a supported foreign amount.");
    return { foreign_currency_code: other[0], foreign_amount: String(Math.abs(other[1])) };
  }
  return {};
}

function notes(tx: Transaction, evidence: string[] = []) {
  const lines = new Set(
    [tx.bankDescription, tx.externalMemo, tx.note, ...evidence].filter(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    ),
  );
  return [...lines].join("\n");
}

function transfer(
  tx: Transaction,
  source: string | undefined,
  destination: string | undefined,
  evidence: string[] = [],
): Movement {
  if (!source || !destination || source === destination)
    throw new Error("Missing distinct Firefly accounts for provider transfer.");
  return {
    key: sourceKey(tx),
    journal: {
      type: "transfer",
      amount: usd(tx.amount),
      currency_code: "USD",
      date: tx.postedAt!,
      source_id: source,
      destination_id: destination,
      description: (tx.bankDescription || tx.counterpartyName || "Mercury transfer").slice(0, 255),
      internal_reference: tx.kind,
      notes: notes(tx, evidence),
    },
  };
}

function referenced(tx: Transaction, rel: Relation) {
  if (
    tx.id !== rel.id ||
    tx.accountId !== rel.accountId ||
    tx.amount !== rel.amount ||
    tx.status !== "sent" ||
    !tx.postedAt
  )
    throw new Error("Related Mercury transaction differs in identity, settled status, or amount.");
}

export interface ImportPlan {
  movements: Movement[];
  issues: { key: string; reason: string; externalTransfer?: boolean }[];
  skipped: Record<string, number>;
}

export async function planTransactions(
  transactions: Transaction[],
  config: Config,
  inventory: Inventory,
  lookup: (id: string) => Promise<Transaction>,
  include: (row: Transaction) => boolean = () => true,
): Promise<ImportPlan> {
  const movements: Movement[] = [];
  const issues: ImportPlan["issues"] = [];
  const skipped: ImportPlan["skipped"] = {};
  const source = new Map(transactions.map((t) => [t.id, t]));
  if (source.size !== transactions.length) throw new Error("Duplicate Mercury source transaction IDs.");
  const counted = new Set<string>();
  const parents = new Set([
    ...inventory.creditAccountIds,
    ...Object.values(config.cards).map((c) => c.accountId),
  ]);
  const candidates = transactions.filter((t) => t.status === "sent" && t.postedAt);
  const byInternal = new Map<string, Transaction[]>();
  const internalKey = (t: Transaction) =>
    JSON.stringify([t.accountId, t.counterpartyId, usd(t.amount), sign(t)]);
  for (const tx of candidates) {
    if (tx.kind === "internalTransfer") {
      const k = internalKey(tx);
      const prior = byInternal.get(k) ?? [];
      prior.push(tx);
      byInternal.set(k, prior);
    }
  }

  async function fetchRelated(rel: Relation) {
    const original = source.get(rel.id) ?? (await lookup(rel.id));
    referenced(original, rel);
    source.set(original.id, original);
    return original;
  }

  const assignedCards = new Map<string, string | undefined>();
  async function resolveCard(tx: Transaction, path: Set<string>): Promise<string | undefined> {
    if (path.has(tx.id)) throw new Error("Cyclic Mercury original transaction chain.");
    if (assignedCards.has(tx.id)) return assignedCards.get(tx.id);
    let id = cardId(tx);
    const links = originalsOf(tx);
    if (tx.kind === "cardInternationalTransactionFee" && links.length !== 1)
      throw new Error("International card fee requires exactly one provider-reported original.");
    path.add(tx.id);
    try {
      for (const rel of links) {
        if (rel.accountId !== tx.accountId)
          throw new Error("Related Mercury records have different source accounts.");
        const parent = await fetchRelated(rel);
        if (
          tx.kind === "cardInternationalTransactionFee" &&
          rel.relationKind === "FeePaymentToOriginalTransaction" &&
          !["creditCardTransaction", "debitCardTransaction"].includes(parent.kind)
        )
          throw new Error("International card fee original is not a card transaction.");
        const parentCard = await resolveCard(parent, path);
        if (id && parentCard && id !== parentCard)
          throw new Error("Related transactions have different card IDs.");
        id ??= parentCard;
      }
    } finally {
      path.delete(tx.id);
    }
    assignedCards.set(tx.id, id);
    return id;
  }

  function transferCandidates(tx: Transaction) {
    const oppositeKey = internalKey({
      ...tx,
      accountId: tx.counterpartyId ?? "",
      counterpartyId: tx.accountId,
      amount: -tx.amount,
    });
    const created = Date.parse(tx.createdAt);
    return (byInternal.get(oppositeKey) ?? []).filter(
      (t) =>
        t.id !== tx.id &&
        Math.abs(Date.parse(t.createdAt) - created) <= TRANSFER_CLOCK_SKEW_MS &&
        Math.abs(Date.parse(t.postedAt!) - Date.parse(tx.postedAt!)) <= 7 * DAY,
    );
  }

  function bankOrCard(tx: Transaction, assigned = cardId(tx)) {
    const bank = config.accounts[tx.accountId];
    if (bank && !parents.has(tx.accountId)) {
      if (tx.kind === "creditCardTransaction" || (assigned && config.cards[assigned]))
        throw new Error("Card activity conflicts with mapped bank account.");
      return bank;
    }
    const card = assigned && config.cards[assigned];
    if (!card || card.accountId !== tx.accountId)
      throw new Error("Unknown or conflicting credit account/card attribution.");
    return card.fireflyId;
  }

  // Only explicitly linked, non-portfolio accounts can replace the counterparty
  // leg when Firefly converts a deposit or withdrawal to a transfer.
  const transferIds = Object.values(config.externalAccounts ?? {}).flatMap((entry) =>
    "transferId" in entry ? [entry.transferId] : [],
  );
  const repayments = await planRepayments(transactions, config, parents, (tx) => resolveCard(tx, new Set()));
  for (const tx of transactions) {
    if (counted.has(tx.id) || !include(tx)) continue;
    try {
      if (tx.status === "reversed")
        throw new Error("Mercury reports a reversal; reconcile separately before importing.");
      if (tx.status !== "sent" || !tx.postedAt) {
        if (!["sent", "pending", "cancelled", "failed", "blocked"].includes(tx.status))
          throw new Error("Unknown Mercury transaction status.");
        const reason = tx.status === "sent" ? "unposted" : tx.status;
        skipped[reason] = (skipped[reason] ?? 0) + 1;
        continue;
      }
      if (tx.amount === 0) {
        skipped.zero = (skipped.zero ?? 0) + 1;
        continue;
      }
      if (tx.kind === "internalTransfer") {
        const possible = transferCandidates(tx);
        if (possible.length !== 1 || transferCandidates(possible[0]!).length !== 1)
          throw new Error("Internal transfer requires one reciprocal Mercury record in each direction.");
        const other = possible[0]!;
        if (
          tx.accountId === other.accountId ||
          other.kind !== "internalTransfer" ||
          other.counterpartyId !== tx.accountId ||
          tx.counterpartyId !== other.accountId ||
          other.amount !== -tx.amount ||
          !config.accounts[tx.accountId] ||
          !config.accounts[other.accountId]
        )
          throw new Error("Internal transfer counterpart does not match.");
        const [debit, credit] = tx.amount < 0 ? [tx, other] : [other, tx];
        const evidence = [sourceKey(credit)];
        if (day(debit) !== day(credit)) evidence.push("Received by Mercury: " + credit.postedAt);
        const movement = transfer(
          debit,
          config.accounts[debit.accountId],
          config.accounts[credit.accountId],
          evidence,
        );
        movement.creditKey = sourceKey(credit);
        if (day(debit) !== day(credit)) movement.journal.book_date = day(credit);
        movements.push(movement);
        counted.add(other.id);
        continue;
      }
      if (repayment(tx)) {
        const payment = repayments.get(tx.id);
        if (!payment || payment instanceof Error)
          throw payment ?? new Error("Missing Mercury repayment counterpart.");
        const { debit, credit, parts, allocationNote } = payment;
        for (const [index, [card, amount]] of parts.entries()) {
          const movement = transfer(debit, config.accounts[debit.accountId], config.cards[card]!.fireflyId, [
            sourceKey(credit),
            allocationNote,
          ]);
          movement.journal.amount = amount;
          if (index !== 0) movement.key += ":card:" + card;
          movements.push(movement);
        }
        counted.add(debit.id);
        counted.add(credit.id);
        continue;
      }
      const paypal = tx.counterpartyName.trim().toUpperCase() === "PAYPAL";
      const settlementDescription = /^PAYPAL;\s*TRANSFER;/i.test(tx.bankDescription?.trim() ?? "");
      if (
        tx.kind !== "externalTransfer" &&
        (settlementDescription ||
          (paypal &&
            tx.accountId in config.accounts &&
            !["creditCardTransaction", "debitCardTransaction"].includes(tx.kind)))
      ) {
        if (
          !paypal ||
          !settlementDescription ||
          tx.kind !== "other" ||
          tx.amount <= 0 ||
          !config.paypalSettlementAccountIds.includes(tx.accountId)
        )
          throw new Error(
            "Review PayPal bank activity: a cash-out needs a settled incoming PayPal transfer on a mapped Mercury bank account.",
          );
        movements.push(
          transfer(tx, config.paypalWalletId, config.accounts[tx.accountId], ["PayPal bank settlement"]),
        );
        continue;
      }
      const originals = originalsOf(tx);
      const id = tx.counterpartyId,
        mappings = config.externalAccounts;
      const target = identifier(id) && mappings && Object.hasOwn(mappings, id) ? mappings[id] : undefined;
      const incoming = tx.amount > 0;
      // Some bank payments arrive as "other". Bind only an explicitly mapped
      // direction. Card payments, linked refunds and settlements keep their paths.
      const mappedPayment =
        tx.kind === "other" &&
        target &&
        !("transferId" in target) &&
        (incoming ? target.revenueId : target.expenseId) &&
        !originals.length;
      if (tx.kind === "externalTransfer" || mappedPayment) {
        if (!target) throw new Error("Unmapped external bank transfer.");
        if (!Object.hasOwn(config.accounts, tx.accountId) || cardId(tx) || Object.keys(foreign(tx)).length)
          throw new Error("Expected a domestic bank transfer.");
        const direct = "transferId" in target;
        const other = direct ? target.transferId : incoming ? target.revenueId : target.expenseId;
        if (!other) throw new Error("Unmapped external bank transfer direction.");
        const bank = config.accounts[tx.accountId];
        const movement = transfer(tx, incoming ? other : bank, incoming ? bank : other);
        movement.journal.description = (tx.counterpartyName.trim() || "External transfer").slice(0, 255);
        if (!direct) movement.journal.type = incoming ? "deposit" : "withdrawal";
        movement.externalBank = { incoming, transferIds };
        movements.push(movement);
        continue;
      }
      const account = bankOrCard(tx, await resolveCard(tx, new Set()));
      const deposit = tx.amount > 0;
      const merchant = (tx.counterpartyName.trim() || "Mercury " + tx.kind).slice(0, 255);
      const counterpart = deposit
        ? { source_name: merchant, destination_id: account }
        : { source_id: account, destination_name: merchant };
      const journal: Record<string, string> = {
        type: deposit ? "deposit" : "withdrawal",
        date: tx.postedAt,
        amount: usd(tx.amount),
        currency_code: "USD",
        description: merchant,
        internal_reference: tx.kind,
        notes: notes(
          tx,
          originals.map((r) => r.relationKind + " " + sourceKey(r)),
        ),
        ...foreign(tx),
      };
      Object.assign(journal, counterpart);
      movements.push({
        key: sourceKey(tx),
        journal,
        ...(originals.length ? { relatedKeys: originals.map(sourceKey) } : {}),
      });
    } catch (error) {
      issues.push({
        key: sourceKey(tx),
        ...(tx.kind === "externalTransfer" ? { externalTransfer: true } : {}),
        reason: error instanceof Error ? error.message : "Cannot map Mercury record.",
      });
    }
  }
  for (const movement of movements) {
    const tx = source.get(movement.key.split(":")[2]);
    if (tx?.dashboardLink) {
      try {
        const url = new URL(tx.dashboardLink);
        if (
          url.origin === "https://app.mercury.com" &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          url.pathname.includes(tx.id) &&
          url.href.length <= 255
        )
          movement.journal.external_url = url.href;
      } catch {
        /* Omit malformed optional links. */
      }
    }
    if (tx && movement.relatedKeys?.length === 1) {
      const kind = originalsOf(tx)[0]?.relationKind;
      if (
        kind === "MerchantRefundToOriginalCharge" ||
        kind === "MerchantRefundToFraudulentCharge" ||
        kind === "FeeReversalToFeePayment"
      )
        movement.relation = "Refund";
      if (kind === "FeeAtmReimbursementToAtmTransaction") movement.relation = "Reimbursement";
    }
  }
  movements.sort(
    (a, b) => Date.parse(a.journal.date!) - Date.parse(b.journal.date!) || a.key.localeCompare(b.key),
  );
  return { movements, issues, skipped };
}
