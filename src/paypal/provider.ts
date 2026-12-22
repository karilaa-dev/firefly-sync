import { Gate } from "../shared/http";
export const DAY = 86_400_000;
export type Environment = "live" | "sandbox";
export type Money = { value: string; currency_code: string };
export interface Detail {
  transaction_info: {
    transaction_id: string;
    transaction_event_code: string;
    transaction_status: string;
    transaction_initiation_date: string;
    transaction_amount: Money;
    fee_amount?: Money;
    paypal_reference_id?: string;
    paypal_reference_id_type?: string;
    bank_reference_id?: string;
    invoice_id?: string;
    transaction_subject?: string;
  };
  payer_info?: { payer_name?: { full_name?: string; alternate_full_name?: string }; email_address?: string };
}
interface Page {
  account_number: string;
  total_pages: number;
  total_items: number;
  page: number;
  transaction_details?: Detail[];
}

export class ReportingError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`PayPal HTTP ${status} (${code})`);
  }
}
const MAX_ITEMS = 10_000;
export const timestamp = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
export function historyRange(now = Date.now()) {
  const floor = new Date(now);
  floor.setUTCFullYear(floor.getUTCFullYear() - 3);
  return {
    start: Math.ceil(floor.getTime() / 1000) * 1000,
    end: Math.floor((now - 3 * 3_600_000) / 1000) * 1000,
  };
}
export class PayPal {
  private token = "";
  private expires = 0;
  private base: string;
  constructor(
    environment: Environment,
    private id: string,
    private secret: string,
    private gate = new Gate(0),
  ) {
    if (!id || !secret) throw new Error("Set PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET.");
    this.base = environment === "sandbox" ? "https://api-m.sandbox.paypal.com" : "https://api-m.paypal.com";
  }
  private async auth() {
    if (this.token && Date.now() < this.expires) return this.token;
    const response = await this.gate.request(this.base + "/v1/oauth2/token", {
      method: "POST",
      redirect: "error",

      headers: {
        Authorization: "Basic " + Buffer.from(this.id + ":" + this.secret).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
    });
    if (!response.ok) throw new Error(`PayPal authentication HTTP ${response.status}`);
    const json = (await response.json()) as { access_token: string; expires_in: number };
    if (!json.access_token || !Number.isFinite(json.expires_in))
      throw new Error("Invalid PayPal authentication response.");
    this.token = json.access_token;
    this.expires = Date.now() + (json.expires_in - 60) * 1000;
    return this.token;
  }
  async get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
    if (!["balances", "transactions"].includes(path)) throw new Error("Unsupported PayPal resource.");
    const url = new URL("/v1/reporting/" + path, this.base);
    url.search = new URLSearchParams(params).toString();
    for (let attempt = 0; ; attempt++) {
      const response = await this.gate.request(url, {
        redirect: "error",

        headers: {
          Authorization: "Bearer " + (await this.auth()),
          Accept: "application/json",
          "PayPal-Enforce-ISO8601-Format": "true",
        },
      });
      if (response.ok) return (await response.json()) as T;
      if (response.status === 401 && attempt === 0) {
        this.token = "";
        continue;
      }
      const body = (await response.json().catch(() => ({}))) as {
        name?: string;
        details?: { issue?: string }[];
      };
      const code = [body.name, ...(Array.isArray(body.details) ? body.details.map((d) => d.issue) : [])]
        .filter((x) => x && /^[A-Z0-9_]+$/.test(x))
        .join("/");
      throw new ReportingError(response.status, code || "REQUEST_FAILED");
    }
  }
  async identity() {
    const result = await this.get<{
      account_id: string;
      balances: { currency: string; total_balance: Money }[];
      as_of_time: string;
    }>("balances");
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(result.account_id ?? "") || !Array.isArray(result.balances))
      throw new Error("Unexpected PayPal balance identity or missing balances.");
    return {
      merchantId: result.account_id,
      totals: Object.fromEntries(result.balances.map((b) => [b.currency, b.total_balance])),
      currencies: result.balances.map((b) => b.currency),
      asOf: result.as_of_time,
    };
  }
}

type Search = (params: Record<string, string>) => Promise<Page>;
export async function history(
  search: Search,
  merchantId: string,
  start: number,
  end: number,
  rollingFloor?: () => number,
) {
  const details: Detail[] = [];
  let requests = 0;
  let expiredInterval: { from: string; through: string } | undefined;
  async function window(from: number, to: number): Promise<void> {
    let expectedItems: number | undefined;
    const batch: Detail[] = [];
    for (let page = 1; ; page++) {
      let result: Page;
      try {
        requests++;
        result = await search({
          start_date: timestamp(from),
          end_date: timestamp(to),
          page: String(page),
          page_size: "500",
          fields: "transaction_info,payer_info",
          balance_affecting_records_only: "Y",
        });
      } catch (error) {
        // PayPal evaluates the rolling retention boundary at request time. Only the oldest
        // unbounded window may be shortened, once, and always report the exact lost seconds.
        if (
          rollingFloor &&
          !expiredInterval &&
          page === 1 &&
          from === start &&
          error instanceof ReportingError &&
          [400, 422].includes(error.status) &&
          /^(?:INVALID_REQUEST|INVALID_PARAMETER_VALUE|INVALID_DATE_RANGE)(?:\/(?:INVALID_PARAMETER_VALUE|INVALID_DATE_RANGE|START_DATE_OUT_OF_RANGE))?$/.test(
            error.code,
          )
        ) {
          const floor = rollingFloor();
          const next = Math.max(from + 1000, floor + 2000);
          if (floor >= from && next - from <= 60_000 && next <= to) {
            expiredInterval = { from: timestamp(from), through: timestamp(next - 1000) };
            await window(next, to);
            return;
          }
        }
        if (!(error instanceof ReportingError && /RESULTSET_TOO_LARGE|RESULT_SET_TOO_LARGE/.test(error.code)))
          throw error;
        await subdivide();
        return;
      }
      if (result.account_number !== merchantId)
        throw new Error("PayPal returned a different merchant than the selected wallet.");
      const pageRows = result.transaction_details ?? (result.total_items === 0 ? [] : null);
      if (
        !Number.isInteger(result.total_items) ||
        result.total_items < 0 ||
        !Number.isInteger(result.total_pages) ||
        result.total_pages < 0 ||
        result.page !== page ||
        !Array.isArray(pageRows)
      )
        throw new Error("Unexpected PayPal pagination response.");
      if (result.total_items >= MAX_ITEMS) {
        await subdivide();
        return;
      }
      if (expectedItems !== undefined && expectedItems !== result.total_items)
        throw new Error("PayPal results changed during pagination. Retry this read.");
      expectedItems = result.total_items;
      for (const detail of pageRows) {
        const at = Date.parse(detail.transaction_info?.transaction_initiation_date);
        if (!Number.isFinite(at) || at < from || at >= to + 1000)
          throw new Error("PayPal returned a transaction outside the requested window.");
        batch.push(detail);
      }
      if (page >= result.total_pages) break;
      if (!pageRows.length || page >= MAX_ITEMS) throw new Error("PayPal pagination did not advance.");
    }
    if (batch.length !== expectedItems) throw new Error("PayPal returned an incomplete page sequence.");
    details.push(...batch);
    async function subdivide() {
      if (from === to)
        throw new Error(
          "A single reporting second exceeds the PayPal result limit. Use a provider statement export.",
        );
      const mid = from + Math.floor((to - from) / 2000) * 1000;
      await window(from, mid);
      await window(mid + 1000, to);
    }
  }
  for (let from = start; from <= end; ) {
    const to = Math.min(from + 31 * DAY - 1000, end);
    await window(from, to);
    from = to + 1000;
  }
  return { details, requests, ...(expiredInterval ? { expiredInterval } : {}) };
}
