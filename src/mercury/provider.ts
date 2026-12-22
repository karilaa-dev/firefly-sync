import { Gate, boundedBody } from "../shared/http";
export interface Relation {
  accountId: string;
  id: string;
  amount: number;
  relationKind: string;
}

export interface Transaction {
  accountId: string;
  id: string;
  kind: string;
  amount: number;
  counterpartyName: string;
  counterpartyId?: string | null;
  cardId?: string | null;
  createdAt: string;
  postedAt: string | null;
  status: string;
  attachments?: { id: string | null; fileName: string; url: string; attachmentType: string }[];
  dashboardLink?: string;
  bankDescription?: string | null;
  externalMemo?: string | null;
  note?: string | null;
  details?: { creditCardInfo?: { id: string } | null; debitCardInfo?: { id: string } | null } | null;
  merchant?: { currency?: string | null; amount?: number | null } | null;
  currencyExchangeInfo?: {
    convertedFromCurrency: string;
    convertedFromAmount: number;
    convertedToCurrency: string;
    convertedToAmount: number;
  } | null;
  relatedTransactions?: Relation[];
}

export type Inventory = {
  balances?: Record<string, number>;
  accounts: { id: string; name: string; kind: string }[];
  cards: { id: string; name: string; accountId: string }[];
  creditAccountIds: string[];
};

export function identifier(x: unknown): x is string {
  return typeof x === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(x);
}

export function usd(amount: number): string {
  const value = Math.abs(amount).toString();
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(value))
    throw new Error("Expected an exact USD amount with up to two decimal places.");
  const [whole, fraction = ""] = value.split(".");
  return whole + "." + fraction.padEnd(2, "0");
}

function isRecord(row: unknown): row is Record<string, unknown> {
  return row !== null && typeof row === "object" && !Array.isArray(row);
}

export function parseTransaction(value: unknown): Transaction {
  if (
    !isRecord(value) ||
    !identifier(value.id) ||
    !identifier(value.accountId) ||
    typeof value.amount !== "number" ||
    !Number.isFinite(value.amount) ||
    typeof value.status !== "string" ||
    typeof value.kind !== "string" ||
    typeof value.counterpartyName !== "string" ||
    typeof value.createdAt !== "string" ||
    !Number.isFinite(Date.parse(value.createdAt)) ||
    (value.postedAt !== null &&
      (typeof value.postedAt !== "string" || !Number.isFinite(Date.parse(value.postedAt))))
  ) {
    throw new Error("Malformed Mercury transaction; stopping before import.");
  }
  if (
    value.relatedTransactions != null &&
    (!Array.isArray(value.relatedTransactions) ||
      value.relatedTransactions.some(
        (r) =>
          !isRecord(r) ||
          !identifier(r.accountId) ||
          !identifier(r.id) ||
          typeof r.relationKind !== "string" ||
          typeof r.amount !== "number" ||
          !Number.isFinite(r.amount),
      ))
  ) {
    throw new Error("Malformed Mercury relationship for " + value.id);
  }
  return value as unknown as Transaction;
}

export class Mercury {
  constructor(
    private token: string,
    private request: typeof fetch = fetch,
    private gate = new Gate(0),
  ) {
    if (!token) throw new Error("MERCURY_API_TOKEN is missing.");
  }

  private async getResponse(
    path: string,
    query: Record<string, string | string[]> = {},
    accept = "application/json",
  ) {
    const url = new URL("https://api.mercury.com/api/v1" + path);
    for (const [key, value] of Object.entries(query)) {
      for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, item);
    }
    const response = await this.gate.request(
      url,
      { headers: { Authorization: "Bearer " + this.token, Accept: accept } },
      this.request,
    );
    if (!response.ok) throw new Error("Mercury HTTP " + response.status);
    return response;
  }

  private async get(path: string, query: Record<string, string | string[]> = {}): Promise<unknown> {
    return (await this.getResponse(path, query)).json();
  }

  private async pages(path: string, field: string, query: Record<string, string | string[]> = {}) {
    const result: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const page = await this.get(path, {
        ...query,
        order: "asc",
        limit: "500",
        ...(cursor ? { start_after: cursor } : {}),
      });
      if (!isRecord(page) || !Array.isArray(page[field]))
        throw new Error("Invalid Mercury " + field + " page.");
      const rows = page[field] as unknown[];
      if (!rows.length) return result;
      for (const row of rows) {
        if (!isRecord(row) || !identifier(row.id) || seen.has(row.id))
          throw new Error("Invalid or repeated Mercury " + field + " cursor.");
        seen.add(row.id);
        result.push(row);
        cursor = row.id;
      }
    }
  }

  async discover(): Promise<Inventory> {
    const [deposits, facilities, cards] = await Promise.all([
      this.pages("/accounts", "accounts"),
      this.get("/credit"),
      this.pages("/cards", "cards", { kind: "credit" }),
    ]);
    if (!isRecord(facilities) || !Array.isArray(facilities.accounts))
      throw new Error("Invalid Mercury credit inventory.");
    const creditAccountIds = facilities.accounts.map((f: unknown) => {
      if (!isRecord(f) || !identifier(f.id)) throw new Error("Invalid Mercury credit account.");
      return f.id;
    });
    const balances: Record<string, number> = {};
    for (const a of [...deposits, ...facilities.accounts]) {
      if (identifier(a.id) && typeof a.currentBalance === "number" && Number.isFinite(a.currentBalance))
        balances[a.id] = a.currentBalance;
    }
    return {
      balances,
      creditAccountIds,
      accounts: deposits
        .filter((a) => a.type === "mercury" && ["checking", "savings"].includes(String(a.kind)))
        .map((a) => ({
          id: a.id as string,
          kind: a.kind as string,
          name: String(a.nickname || a.name || a.id),
        })),
      cards: cards
        .filter((c) => c.kind === "credit")
        .map((c) => {
          if (!identifier(c.accountId) || !creditAccountIds.includes(c.accountId))
            throw new Error("Mercury card has an unknown facility.");
          return {
            id: c.id as string,
            accountId: c.accountId,
            name: String(c.nickname || (c.nameOnCard || "Credit card") + " ••" + c.lastFour),
          };
        }),
    };
  }

  async transactions(query: Record<string, string | string[]> = {}) {
    return (await this.pages("/transactions", "transactions", query)).map(parseTransaction);
  }

  async invoices() {
    return (await this.pages("/ar/invoices", "invoices")).map((row) => {
      const { id, destinationAccountId, status, updatedAt, amountPaid } = row;
      if (
        !identifier(id) ||
        !identifier(destinationAccountId) ||
        typeof status !== "string" ||
        typeof updatedAt !== "string" ||
        !Number.isFinite(Date.parse(updatedAt)) ||
        (amountPaid != null && (typeof amountPaid !== "number" || !Number.isFinite(amountPaid)))
      )
        throw new Error("Invalid Mercury invoice");
      // Drop customer fields and payment or public PDF URLs at the API boundary.
      return { id, destinationAccountId, status, updatedAt, amountPaid };
    });
  }

  async invoicePayments(id: string) {
    if (!identifier(id)) throw new Error("Invalid invoice ID");
    const result = await this.get("/ar/invoices/" + id + "/payments");
    if (!isRecord(result) || !Array.isArray(result.payments)) throw new Error("Invalid invoice payments");
    return result.payments.map((p: unknown) => {
      if (!isRecord(p)) throw new Error("Invalid payment");
      if (p.type === "cardCharge" || p.type === "manual") return null;
      if (
        p.type !== "transaction" ||
        !isRecord(p.transaction) ||
        !identifier(p.transaction.id) ||
        typeof p.transaction.status !== "string"
      )
        throw new Error("Invalid payment transaction");
      return { id: p.transaction.id, status: p.transaction.status };
    });
  }

  async invoicePdf(id: string, maxBytes: number) {
    if (!identifier(id)) throw new Error("Invalid invoice ID");
    const response = await this.getResponse("/ar/invoices/" + id + "/pdf", {}, "application/pdf");
    const bytes = await boundedBody(response, maxBytes);
    if (bytes.subarray(0, 5).toString() !== "%PDF-") throw new Error("Unexpected invoice format");
    return bytes;
  }

  async byId(id: string) {
    if (!identifier(id)) throw new Error("Invalid Mercury transaction ID.");
    const tx = parseTransaction(await this.get("/transaction/" + encodeURIComponent(id)));
    if (tx.id !== id) throw new Error("Mercury lookup returned a different transaction.");
    return tx;
  }
}
