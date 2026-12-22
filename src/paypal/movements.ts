import type { Movement } from "../shared/import";
import type { Detail, Environment, Money } from "./provider";
import type { BankEvent } from "./bank-transfers";

export interface Config {
  fireflyUrl?: string;
  environment: Environment;
  merchantId: string;
  wallets: Record<string, string>;
  settlementBankAccountIds: string[];
  statementTypes?: Record<string, string>;
}
export function validateConfig(c: Config) {
  if (
    !c ||
    !["live", "sandbox"].includes(c.environment) ||
    typeof c.merchantId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(c.merchantId)
  )
    throw new Error("Configure the PayPal environment and merchantId from discovery.");
  const ids = new Set<string>();
  if (
    !c.wallets ||
    typeof c.wallets !== "object" ||
    Array.isArray(c.wallets) ||
    !Array.isArray(c.settlementBankAccountIds)
  )
    throw new Error("Provide wallets and settlementBankAccountIds from the direct-account setup.");
  function asset(id: unknown) {
    if (typeof id !== "string" || !/^[1-9]\d*$/.test(id) || ids.has(id))
      throw new Error(
        "Each wallet and settlement bank requires a distinct, numeric Firefly account ID string.",
      );
    ids.add(id);
  }
  for (const [currency, id] of Object.entries(c.wallets)) {
    if (!/^[A-Z]{3}$/.test(currency)) throw new Error("Invalid wallet currency.");
    asset(id);
  }
  c.settlementBankAccountIds.forEach(asset);
}
type Info = Detail["transaction_info"];
const holds = new Set([
  "T1105",
  "T1110",
  "T1111",
  "T1500",
  "T1501",
  "T1502",
  "T1503",
  "T2101",
  "T2102",
  "T2103",
  "T2104",
  "T2105",
  "T2106",
  "T2107",
  "T2108",
  "T2111",
  "T2112",
  "T2114",
  "T2115",
  "T2120",
  "T2121",
  "T2122",
  "T2123",
  "T2124",
  "T2125",
]);
const bank = new Set([
  "T0300",
  "T0301",
  "T0302",
  "T0303",
  "T0400",
  "T0401",
  "T0402",
  "T0403",
  "T0109",
  "T1101",
  "T1104",
]);
const fx = new Set(["T0200", "T0201", "T0202"]);
const cardFunding = new Set(["T0600", "T0700", "T0701"]);
const FX_PAIR_WINDOW = 5 * 60 * 1000;
const infoOnly = new Set(["T1300", "T1301", "T1302", "T9800"]);
const supported =
  /^(T00(0\d|1\d|2[0-3])|T01(0\d|1[0-8]|21)|T050[0-5]|T080[0-8]|T090[0-5]|T1000|T11(0\d|1\d|20)|T120[0-578]|T1400|T1900|T2301|T3000)$/;
export function canonicalMoney(m: Money) {
  if (
    !m ||
    !/^[A-Z]{3}$/.test(m.currency_code) ||
    typeof m.value !== "string" ||
    !/^-?\d{1,24}(\.\d{1,12})?$/.test(m.value)
  )
    throw new Error("Invalid PayPal currency or decimal amount.");
  const [integer, fraction = ""] = m.value.replace(/^-/, "").split(".");
  const decimal = fraction.replace(/0+$/, "");
  const amount = integer.replace(/^0+(?=\d)/, "") + (decimal ? "." + decimal : "");
  return amount !== "0" && m.value.startsWith("-") ? "-" + amount : amount;
}
function financialSignature(info: Info) {
  return JSON.stringify([
    info.transaction_status,
    new Date(info.transaction_initiation_date).toISOString(),
    canonicalMoney(info.transaction_amount),
    info.fee_amount?.currency_code ?? info.transaction_amount.currency_code,
    info.fee_amount ? canonicalMoney(info.fee_amount) : "0",
  ]);
}
function counterpart(d: Detail) {
  return (
    d.payer_info?.payer_name?.full_name ||
    d.payer_info?.payer_name?.alternate_full_name ||
    d.payer_info?.email_address ||
    "PayPal counterparty"
  ).slice(0, 230);
}
function memo(i: Info, component: string, extra: object = {}) {
  return JSON.stringify({
    provider: "paypal",
    eventCode: i.transaction_event_code,
    transactionId: i.transaction_id,
    component,
    gross: i.transaction_amount,
    fee: i.fee_amount ?? null,
    referenceId: i.paypal_reference_id,
    referenceType: i.paypal_reference_id_type,
    invoiceId: i.invoice_id,
    ...extra,
  });
}
export interface Review {
  key: string;
  reason: string;
}
export function planMovements(records: Detail[], c: Config) {
  validateConfig(c);
  const rows = new Map<string, Detail>();
  const review: Review[] = [];
  const conflicted = new Set<string>();
  const ignored: Record<string, number> = {};
  const skip = (reason: string) => {
    ignored[reason] = (ignored[reason] ?? 0) + 1;
  };
  const prefix = (i: Info) =>
    [
      "paypal",
      c.environment,
      c.merchantId,
      i.transaction_id,
      i.transaction_event_code,
      i.transaction_amount.currency_code,
    ].join(":");
  for (const detail of records) {
    const i = detail.transaction_info;
    if (
      !i ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(i.transaction_id ?? "") ||
      !/^T\d{4}$/.test(i.transaction_event_code ?? "") ||
      !Number.isFinite(Date.parse(i.transaction_initiation_date))
    )
      throw new Error("PayPal returned a malformed event identity or date.");
    const sig = financialSignature(i);
    const id = prefix(i);
    const previous = rows.get(id);
    if (
      previous &&
      (sig !== financialSignature(previous.transaction_info) ||
        (previous.transaction_info.bank_reference_id &&
          i.bank_reference_id &&
          previous.transaction_info.bank_reference_id !== i.bank_reference_id))
    ) {
      if (!conflicted.has(id))
        review.push({ key: id, reason: "Conflicting records share this provider identity." });
      conflicted.add(id);
    }
    // Reporting API records precede archive rows on overlaps.
    if (!previous) rows.set(id, detail);
    else if (!previous.transaction_info.bank_reference_id && i.bank_reference_id)
      rows.set(id, {
        ...previous,
        transaction_info: { ...previous.transaction_info, bank_reference_id: i.bank_reference_id },
      });
  }
  const movements: Movement[] = [];
  const bankEvents: BankEvent[] = [];
  const byTx = new Map<string, string[]>();
  const conversions: Detail[] = [];
  for (const [id, detail] of rows) {
    const i = detail.transaction_info;
    const code = i.transaction_event_code;
    if (conflicted.has(id)) continue;
    if (i.transaction_status === "P" || i.transaction_status === "D") {
      skip(i.transaction_status === "P" ? "pending" : "denied");
      continue;
    }
    if (i.transaction_status !== "S") {
      review.push({
        key: id,
        reason: "Reversed or unknown provider status; verify the original and its reversal.",
      });
      continue;
    }
    if (infoOnly.has(code)) {
      skip("informational");
      continue;
    }
    if (cardFunding.has(code)) {
      review.push({
        key: id,
        reason: "Card funding or reversal requires a verified card account (" + code + ").",
      });
      continue;
    }
    if (![supported.test(code), holds.has(code), bank.has(code), fx.has(code)].some(Boolean)) {
      review.push({ key: id, reason: "Unrecognized movement or unresolved destination (" + code + ")." });
      continue;
    }
    const currency = i.transaction_amount.currency_code;
    const wallet = c.wallets[currency];
    const fee = i.fee_amount;
    const principal = canonicalMoney(i.transaction_amount);
    const bankPrincipal = bank.has(code) && principal !== "0";
    if (bankPrincipal) {
      bankEvents.push({
        key: id,
        wallet: wallet ?? null,
        currency,
        amount: principal,
        code,
        date: new Date(i.transaction_initiation_date).toISOString(),
        bankReference: i.bank_reference_id ?? null,
        signature: financialSignature(i),
      });
    }
    if (
      (!wallet && !bankPrincipal) ||
      (fee && canonicalMoney(fee) !== "0" && !c.wallets[fee.currency_code])
    ) {
      review.push({ key: id, reason: "Missing wallet mapping for a reported currency." });
      continue;
    }
    const emittedPrincipal = !bankPrincipal && !holds.has(code) && principal !== "0";
    if (emittedPrincipal && fx.has(code)) {
      conversions.push(detail);
    } else if (emittedPrincipal) {
      const out = principal.startsWith("-");
      const name = counterpart(detail);
      const subject = i.transaction_subject?.trim();
      const desc =
        subject ||
        (code === "T1107" ? "PayPal refund" : name === "PayPal counterparty" ? "PayPal " + code : name);
      const journal: Record<string, string> = {
        type: out ? "withdrawal" : "deposit",
        description: desc.slice(0, 250),
        amount: principal.replace(/^-/, ""),
        currency_code: currency,
        date: new Date(i.transaction_initiation_date).toISOString(),
        notes: memo(i, "principal"),
      };
      journal[out ? "source_id" : "destination_id"] = wallet!;
      journal[out ? "destination_name" : "source_name"] = name;
      const key = id + ":principal";
      movements.push({ key, journal });
      const matches = byTx.get(i.transaction_id) ?? [];
      matches.push(key);
      byTx.set(i.transaction_id, matches);
    } else if (!bankPrincipal) skip(holds.has(code) ? "availabilityOnly" : "zeroPrincipal");
    if (fee && canonicalMoney(fee) !== "0") {
      const signed = canonicalMoney(fee);
      const out = signed.startsWith("-");
      const journal: Record<string, string> = {
        type: out ? "withdrawal" : "deposit",
        description: out ? "PayPal processing fee" : "PayPal fee refund",
        amount: signed.replace(/^-/, ""),
        currency_code: fee.currency_code,
        date: new Date(i.transaction_initiation_date).toISOString(),
        notes: memo(i, "fee"),
      };
      journal[out ? "source_id" : "destination_id"] = c.wallets[fee.currency_code]!;
      journal[out ? "destination_name" : "source_name"] = "PayPal fees";
      movements.push({
        key: id + ":fee",
        journal,
        ...(emittedPrincipal && !fx.has(code) ? { relatedKeys: [id + ":principal"] } : {}),
      });
    }
  }
  // A provider ID, or an explicit TXN relationship, is required. Same amount or date alone is insufficient.
  function related(a: Info, b: Info) {
    return (
      a.transaction_id === b.transaction_id ||
      (a.paypal_reference_id_type === "TXN" &&
        (a.paypal_reference_id === b.transaction_id ||
          (b.paypal_reference_id_type === "TXN" &&
            !!a.paypal_reference_id &&
            a.paypal_reference_id === b.paypal_reference_id))) ||
      (b.paypal_reference_id_type === "TXN" && b.paypal_reference_id === a.transaction_id)
    );
  }
  const mates = new Map<Detail, Detail[]>();
  for (const d of conversions) {
    const a = d.transaction_info;
    mates.set(
      d,
      conversions.filter((e) => {
        const b = e.transaction_info;
        return (
          a.transaction_amount.currency_code !== b.transaction_amount.currency_code &&
          a.transaction_amount.value.startsWith("-") !== b.transaction_amount.value.startsWith("-") &&
          Math.abs(Date.parse(a.transaction_initiation_date) - Date.parse(b.transaction_initiation_date)) <=
            FX_PAIR_WINDOW &&
          related(a, b)
        );
      }),
    );
  }
  for (const d of conversions) {
    const a = d.transaction_info;
    const matches = mates.get(d)!;
    if (matches.length !== 1 || mates.get(matches[0]!)!.length !== 1) {
      review.push({
        key: prefix(a),
        reason: "FX conversion requires two unambiguous provider-linked currency legs.",
      });
      continue;
    }
    if (!a.transaction_amount.value.startsWith("-")) continue;
    const b = matches[0]!.transaction_info;
    const key = prefix(a) + ":principal";
    movements.push({
      key,
      journal: {
        type: "transfer",
        description: "PayPal currency conversion",
        date: new Date(a.transaction_initiation_date).toISOString(),
        amount: canonicalMoney(a.transaction_amount).slice(1),
        currency_code: a.transaction_amount.currency_code,
        source_id: c.wallets[a.transaction_amount.currency_code]!,
        foreign_amount: canonicalMoney(b.transaction_amount),
        foreign_currency_code: b.transaction_amount.currency_code,
        destination_id: c.wallets[b.transaction_amount.currency_code]!,
        notes: memo(a, "conversion", {
          counterpartId: b.transaction_id,
          counterpartKey: prefix(b) + ":principal",
        }),
      },
    });
    for (const fee of movements.filter((m) => m.key === prefix(a) + ":fee" || m.key === prefix(b) + ":fee"))
      fee.relatedKeys = [key];
  }
  for (const movement of movements) {
    const n = JSON.parse(movement.journal.notes!);
    if (n.component !== "principal" || n.referenceType !== "TXN" || n.referenceId === n.transactionId)
      continue;
    const refs = byTx.get(n.referenceId);
    if (refs?.length === 1) {
      movement.relatedKeys = [refs[0]!];
      if (n.eventCode === "T1107") movement.relation = "Refund";
    }
  }
  const componentKeys = new Map<string, string[]>();
  for (const movement of movements) {
    const parent = movement.key.slice(0, movement.key.lastIndexOf(":"));
    componentKeys.set(parent, [...(componentKeys.get(parent) ?? []), movement.key]);
    const notes = JSON.parse(movement.journal.notes!);
    if (notes.component === "conversion") {
      const other = notes.counterpartKey.slice(0, notes.counterpartKey.lastIndexOf(":"));
      componentKeys.set(other, [...(componentKeys.get(other) ?? []), movement.key]);
    }
  }
  const observations = [...rows].map(([key, detail]) => ({
    key,
    signature: financialSignature(detail.transaction_info),
    status: detail.transaction_info.transaction_status,
    components: componentKeys.get(key) ?? [],
  }));
  return { movements, review, ignored, observations, bankEvents, uniqueEvents: rows.size };
}
