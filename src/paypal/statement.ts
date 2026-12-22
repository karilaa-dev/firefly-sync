import type { Detail, Money } from "./provider";

// Activity Download (English). Read quoted fields, embedded commas/newlines, and UTF-8 BOMs.
function csv(text: string): string[][] {
  text = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [],
    field = "",
    quoted = false,
    closed = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
        closed = true;
      } else field += ch;
    } else if (ch === '"' && !field && !closed) quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
      closed = false;
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      if (row.some(Boolean)) rows.push(row);
      row = [];
      field = "";
      closed = false;
    } else if (ch === '"' || closed) throw new Error("Malformed PayPal CSV quoting.");
    else field += ch;
  }
  if (quoted) throw new Error("Unterminated quoted field in PayPal CSV.");
  row.push(field);
  if (row.some(Boolean)) rows.push(row);
  return rows;
}
const offsets: Record<string, string> = {
  UTC: "Z",
  GMT: "Z",
  PST: "-08:00",
  PDT: "-07:00",
  EST: "-05:00",
  EDT: "-04:00",
  CST: "-06:00",
  CDT: "-05:00",
  MST: "-07:00",
  MDT: "-06:00",
};
function amount(s: string, currency_code: string): Money {
  const value = s.trim();
  if (!/^-?(?:\d+|\d{1,3}(?:,\d{3})+)(\.\d+)?$/.test(value))
    throw new Error("Unsupported CSV decimal format.");
  return { value: value.replaceAll(",", ""), currency_code };
}
function units(m: Money, precision: number) {
  const [head, fraction = ""] = m.value.replace("-", "").split(".");
  return BigInt((m.value.startsWith("-") ? "-" : "") + head + fraction.padEnd(precision, "0"));
}
export function readStatement(text: string, typeMap: Record<string, string> = {}): Detail[] {
  const [header, ...rows] = csv(text);
  if (!header || new Set(header).size !== header.length)
    throw new Error("Missing or repeated PayPal CSV headers.");
  for (const name of [
    "Date",
    "Time",
    "TimeZone",
    "Transaction ID",
    "Status",
    "Currency",
    "Gross",
    "Fee",
    "Net",
    "Balance Impact",
  ]) {
    if (!header.includes(name)) throw new Error("Required Activity Download CSV column: " + name);
  }
  if (!header.includes("Transaction Event Code") && !header.includes("T-Code") && !header.includes("Type"))
    throw new Error("Include transaction event codes or an explicit statementTypes mapping.");
  const details: Detail[] = [];
  rows.forEach((row, index) => {
    try {
      if (row.length !== header.length) throw new Error("Wrong number of fields.");
      const r = Object.fromEntries(header.map((k, i) => [k, row[i]!.trim()]));
      if (r["Balance Impact"] === "Memo") return;
      if (!["Credit", "Debit"].includes(r["Balance Impact"]!)) throw new Error("Unknown Balance Impact.");
      const code = r["Transaction Event Code"] || r["T-Code"] || typeMap[r.Type!];
      if (!code || !/^T\d{4}$/.test(code))
        throw new Error("Supply the exact T-code or map the statement Type.");
      const status = (
        { Completed: "S", Cleared: "S", Pending: "P", Denied: "D", Reversed: "V" } as Record<string, string>
      )[r.Status!];
      if (!status) throw new Error("Unsupported status.");
      const date = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(r.Date!);
      const offset = offsets[r.TimeZone!] || (/^[+-]\d\d:\d\d$/.test(r.TimeZone!) ? r.TimeZone : "");
      if (!date || !/^\d\d:\d\d:\d\d$/.test(r.Time!) || !offset)
        throw new Error("Expected MM/DD/YYYY, 24-hour time and an explicit UTC offset or US zone.");
      const day = date[3] + "-" + date[1]!.padStart(2, "0") + "-" + date[2]!.padStart(2, "0");
      if (isNaN(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day)
        throw new Error("Invalid calendar date.");
      const at = new Date(day + "T" + r.Time + offset).toISOString();
      const gross = amount(r.Gross!, r.Currency!),
        fee = amount(r.Fee || "0", r.Currency!),
        net = amount(r.Net!, r.Currency!);
      const scale = Math.max(...[gross, fee, net].map((m) => m.value.split(".")[1]?.length ?? 0));
      if (units(gross, scale) + units(fee, scale) !== units(net, scale))
        throw new Error("Gross plus fee differs from net.");
      if (units(net, scale) !== 0n && units(net, scale) < 0n !== (r["Balance Impact"] === "Debit"))
        throw new Error("Balance impact disagrees with net.");
      details.push({
        transaction_info: {
          transaction_id: r["Transaction ID"]!,
          transaction_event_code: code,
          transaction_status: status,
          transaction_initiation_date: at,
          transaction_amount: gross,
          fee_amount: fee,
          bank_reference_id: r["Bank Reference ID"] || undefined,
          ...(r["Reference Txn ID"]
            ? { paypal_reference_id: r["Reference Txn ID"], paypal_reference_id_type: "TXN" }
            : {}),
          invoice_id: r["Invoice Number"],
          transaction_subject: r.Subject,
        },
        payer_info: { payer_name: { full_name: r.Name } },
      });
    } catch (error) {
      throw new Error(`PayPal CSV row ${index + 2}: ${(error as Error).message}`);
    }
  });
  return details;
}
