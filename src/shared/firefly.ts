import { boundedBody, Gate } from "./http";

export type Resource<T> = { id: string; attributes: T };
export type Journal = Record<string, unknown> & {
  transaction_journal_id: string;
  external_id?: string;
  type: string;
  date: string;
  currency_code: string;
  amount: string;
};
export type Group = Resource<{ transactions: Journal[] }>;
export type Asset = Resource<{
  type: string;
  name: string;
  active: boolean;
  account_role: string;
  currency_code: string;
  current_balance: string;
}>;
export class FireflyError extends Error {
  constructor(
    readonly status: number,
    readonly fields: string[] = [],
  ) {
    super("Firefly HTTP " + status);
  }
}

export function apiBase(url: string) {
  const parsed = new URL(url);
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.protocol !== "https:" &&
      !(parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)))
  )
    throw new Error("Firefly must use HTTPS or local loopback");
  return parsed.href.replace(/\/+$/, "").replace(/\/api\/v1$/, "") + "/api/v1";
}

// Firefly pages by journal, then groups the selected lines. A group can span pages.
function collectGroup(groups: Map<string, Group>, journals: Set<string>, group: Group) {
  const parts = group.attributes?.transactions;
  if (!group.id || !Array.isArray(parts) || !parts.length)
    throw new Error("Invalid Firefly transaction group");
  for (const part of parts) {
    const id = part.transaction_journal_id;
    if (!id || journals.has(String(id))) throw new Error("Missing or repeated Firefly journal ID");
    journals.add(String(id));
  }
  const prior = groups.get(group.id);
  if (prior) prior.attributes.transactions.push(...parts);
  else groups.set(group.id, group);
  return !prior;
}

export class Firefly {
  readonly base: string;
  constructor(
    url = process.env.FIREFLY_URL,
    private readonly token = process.env.FIREFLY_PAT,
    private gate = new Gate(0),
    private readonly write = true,
  ) {
    if (!url || !token) throw new Error("Missing Firefly URL or token");
    this.base = apiBase(url);
  }
  private async send(path: string, method: string, payload?: object) {
    if (
      !path.startsWith("/") ||
      path.startsWith("//") ||
      path.includes("\\") ||
      !new URL(this.base + path).href.startsWith(this.base + "/")
    )
      throw new Error("Invalid Firefly API path");
    if (method !== "GET" && !this.write) throw new Error("Preview blocks Firefly writes");
    const binary = Buffer.isBuffer(payload);
    const r = await this.gate.request(this.base + path, {
      method,
      headers: {
        Authorization: "Bearer " + this.token,
        Accept: "application/json",
        "Content-Type": binary ? "application/octet-stream" : "application/json",
      },
      body: payload ? (binary ? new Uint8Array(payload) : JSON.stringify(payload)) : undefined,
    });
    if (!r.ok) {
      const json = (await r.json().catch(() => null)) as { errors?: Record<string, unknown> } | null;
      throw new FireflyError(
        r.status,
        Object.keys(json?.errors ?? {}).filter((k) => /^[a-z_.0-9]{1,72}$/.test(k)),
      );
    }
    return r;
  }
  async request<T>(
    path: string,
    payload?: object,
    method: "GET" | "POST" | "PUT" = payload ? "POST" : "GET",
  ): Promise<T> {
    const r = await this.send(path, method, payload);
    if (r.status === 204) return undefined as T;
    return (await r.json()) as T;
  }
  async download(id: string, maxBytes: number) {
    return boundedBody(
      await this.send("/attachments/" + encodeURIComponent(id) + "/download", "GET"),
      maxBytes,
    );
  }
  async list<T extends { id: string }>(path: string): Promise<T[]> {
    const rows: T[] = [];
    const seen = new Set<string>();
    const groups = path.split("?")[0].endsWith("/transactions") ? new Map<string, Group>() : null;
    let pages: number | undefined;
    let total: number | undefined;
    for (let page = 1; ; page++) {
      const result = await this.request<{
        data: T[];
        meta: { pagination: { current_page: number; total_pages: number; total?: number } };
      }>(path + (path.includes("?") ? "&" : "?") + "limit=100&page=" + page);
      const info = result.meta?.pagination;
      if (
        !Array.isArray(result.data) ||
        Number(info?.current_page) !== page ||
        !Number.isSafeInteger(info.total_pages) ||
        info.total_pages < 0 ||
        (pages !== undefined && (pages !== info.total_pages || total !== info.total))
      )
        throw new Error("Invalid or changing Firefly pagination");
      pages = info.total_pages;
      total = info.total;
      for (const row of result.data) {
        if (groups) {
          if (collectGroup(groups, seen, row as unknown as Group)) rows.push(row);
          continue;
        }
        if (!row.id || seen.has(row.id)) throw new Error("Duplicate Firefly page item");
        seen.add(row.id);
        rows.push(row);
      }
      if (page >= pages) {
        if (total !== undefined && seen.size !== Number(total)) throw new Error("Incomplete Firefly read");
        return rows;
      }
      if (!result.data.length) throw new Error("Empty Firefly page");
    }
  }
}
