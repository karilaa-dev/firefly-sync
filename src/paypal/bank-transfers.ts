import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import type { Group, Journal } from "../shared/firefly";
import { DAY } from "./provider";
import { canonicalMoney, type Config } from "./movements";

export type BankEvent = {
  key: string;
  wallet: string | null;
  code: string;
  currency: string;
  amount: string;
  date: string;
  bankReference: string | null;
  signature: string;
};
type Assessment = {
  status: "matched" | "pending" | "review";
  reason: string;
  journalId?: string;
  mercuryKey?: string;
  bankId?: string;
};
type Entry = { event: BankEvent; assessment: Assessment; boundJournal?: string };
const windowMs = 7 * DAY;

export function savedTransfers(path: string, scope: string): Entry[] {
  if (!existsSync(path)) return [];
  const db = new Database(path, { readonly: true });
  try {
    if (!db.query("SELECT name FROM sqlite_master WHERE name='bank_transfers'").get()) return [];
    return db
      .query<{ record: string }, [string]>("SELECT record FROM bank_transfers WHERE scope=? ORDER BY key")
      .all(scope)
      .map((row) => JSON.parse(row.record));
  } finally {
    db.close();
  }
}

export function saveTransfers(path: string, scope: string, entries: Entry[]) {
  if (!entries.length) return;
  const db = new Database(path, { create: true });
  try {
    db.exec(
      "PRAGMA busy_timeout=10000; CREATE TABLE IF NOT EXISTS bank_transfers(scope TEXT NOT NULL, key TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY(scope,key))",
    );
    const write = db.query(
      "INSERT INTO bank_transfers VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET record=excluded.record",
    );
    db.transaction(() => {
      for (const row of entries) write.run(scope, row.event.key, JSON.stringify(row));
    }).immediate();
  } finally {
    db.close();
  }
}

export function bankReport(entries: Entry[]) {
  return entries.map(({ event, assessment }) => ({
    key: event.key,
    date: event.date,
    amount: event.amount,
    currency: event.currency,
    walletId: event.wallet,
    ...assessment,
  }));
}

export function assessTransfers(
  saved: Entry[],
  incoming: BankEvent[],
  observations: { key: string; signature: string }[],
  groups: Group[],
  config: Config,
  now = Date.now(),
): Entry[] {
  const prior = new Map(saved.map((row) => [row.event.key, row]));
  for (const observation of observations) {
    const event = prior.get(observation.key)?.event;
    if (event && event.signature !== observation.signature)
      throw new Error("Previously observed PayPal bank transfer changed. Review " + event.key);
  }
  const events = new Map(saved.map((row) => [row.event.key, { ...row.event }]));
  for (const event of incoming) {
    const old = events.get(event.key);
    if (
      old &&
      (old.signature !== event.signature ||
        (old.bankReference && event.bankReference && old.bankReference !== event.bankReference))
    )
      throw new Error("Conflicting PayPal bank transfer evidence. Review " + event.key);
    events.set(event.key, {
      ...event,
      wallet: old?.wallet ?? event.wallet,
      bankReference: event.bankReference ?? old?.bankReference ?? null,
    });
  }
  const transfers = groups.flatMap((g) => g.attributes.transactions).filter((j) => j.type === "transfer");
  const options = new Map<string, Journal[]>();
  const uses = new Map<string, number>();
  const reasons = new Map<string, string>();
  const reserved = new Map<string, string>();
  for (const row of saved) if (row.boundJournal) reserved.set(row.boundJournal, row.event.key);
  for (const [key, event] of events) {
    const wallet = config.wallets[event.currency];
    if (!wallet || (event.wallet && wallet !== event.wallet)) {
      reasons.set(key, "Verify the wallet mapping for " + event.currency + ".");
      continue;
    }
    event.wallet = wallet;
    const explicit = transfers.filter((j) => j.internal_reference === key);
    function matchesWallet(journal: Journal) {
      const outgoing = event.amount.startsWith("-");
      const walletSide = outgoing ? journal.source_id : journal.destination_id;
      const otherSide = outgoing ? journal.destination_id : journal.source_id;
      const foreign =
        !outgoing && typeof journal.foreign_currency_code === "string" && !!journal.foreign_amount;
      const currency = foreign ? journal.foreign_currency_code : journal.currency_code;
      const amount = foreign ? journal.foreign_amount : journal.amount;
      return (
        String(walletSide) === wallet &&
        /^[1-9]\d*$/.test(String(otherSide)) &&
        String(otherSide) !== wallet &&
        currency === event.currency &&
        typeof amount === "string" &&
        canonicalMoney({ value: amount, currency_code: event.currency }) === event.amount.replace(/^-/, "")
      );
    }
    if (explicit.length) {
      // A copied reference on two journals or a wrong amount remains visible for review.
      const elapsed = Math.abs(Date.parse(explicit[0]!.date) - Date.parse(event.date));
      if (
        explicit.length !== 1 ||
        !matchesWallet(explicit[0]!) ||
        !Number.isFinite(elapsed) ||
        elapsed > windowMs
      ) {
        reasons.set(key, "Check the direct transfer bearing this PayPal internal reference.");
        continue;
      }
      options.set(key, explicit);
    } else if (event.currency !== "USD" || event.code !== "T0403" || !event.amount.startsWith("-")) {
      reasons.set(key, "Verify the other account and enter the PayPal reference on its direct transfer.");
      continue;
    } else {
      // The Mercury importer verifies the bank descriptor before creating a native
      // wallet-to-bank transfer. PayPal does not supply a shared Mercury trace ID.
      const candidates = transfers.filter((j) => {
        if (
          !/^mercury:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/.test(j.external_id ?? "") ||
          !config.settlementBankAccountIds.includes(String(j.destination_id)) ||
          String(j.internal_reference ?? "").startsWith("paypal:") ||
          (j.foreign_currency_code && j.foreign_currency_code !== event.currency)
        )
          return false;
        const proof = [j.description, j.notes].some(
          (value) =>
            typeof value === "string" &&
            value
              .split("\n")
              .some(
                (line) =>
                  /^PAYPAL;\s*TRANSFER;/i.test(line.trim()) || line.trim() === "PayPal bank settlement",
              ),
        );
        const elapsed = Date.parse(j.date) - Date.parse(event.date);
        return proof && elapsed >= 0 && elapsed <= windowMs && matchesWallet(j);
      });
      options.set(key, candidates);
    }
    for (const j of options.get(key)!)
      uses.set(j.transaction_journal_id, (uses.get(j.transaction_journal_id) ?? 0) + 1);
  }
  return [...events].map(([key, event]) => {
    const matches = options.get(key) ?? [];
    const match = matches[0];
    let boundJournal = prior.get(key)?.boundJournal;
    let assessment: Assessment;
    if (reasons.has(key)) assessment = { status: "review", reason: reasons.get(key)! };
    else if (
      matches.length === 1 &&
      match &&
      uses.get(match.transaction_journal_id) === 1 &&
      (!boundJournal || match.transaction_journal_id === boundJournal) &&
      (!reserved.has(match.transaction_journal_id) || reserved.get(match.transaction_journal_id) === key)
    ) {
      boundJournal = match.transaction_journal_id;
      const explicit = match.internal_reference === key;
      assessment = {
        status: "matched",
        reason: explicit ? "Exact PayPal internal reference." : "Unique Mercury bank settlement.",
        journalId: boundJournal,
        bankId: String(event.amount.startsWith("-") ? match.destination_id : match.source_id),
        ...(match.external_id?.startsWith("mercury:") ? { mercuryKey: match.external_id } : {}),
      };
    } else if (boundJournal || matches.length)
      assessment = {
        status: "review",
        reason: "Ambiguous or changed bank settlement. Verify the transfer reference.",
      };
    else if (now - Date.parse(event.date) <= windowMs)
      assessment = { status: "pending", reason: "Awaiting a matching bank settlement." };
    else
      assessment = {
        status: "review",
        reason: "No bank settlement within seven days. Verify the receiving account.",
      };
    return { event, assessment, boundJournal };
  });
}
