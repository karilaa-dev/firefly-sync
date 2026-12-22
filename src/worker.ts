import { bankCheck, walletCheck } from "./balances";
import { join } from "node:path";
import type { Settings } from "./config";
import { State, initialHash } from "./state";
import { Firefly, FireflyError, type Group, type Asset } from "./shared/firefly";
import { Gate, Throttled } from "./shared/http";
import { runImport } from "./shared/import";
import { Mercury } from "./mercury/provider";
import { validateConfig } from "./mercury/config";
import { planTransactions } from "./mercury/normalize";
import { syncReceipts } from "./mercury/receipts";
import { syncInvoices } from "./mercury/invoices";
import { syncNames } from "./mercury/names";
import { PayPal, DAY, history, historyRange, ReportingError } from "./paypal/provider";
import { planMovements } from "./paypal/movements";
import { withSourceHistory } from "./paypal/source-history";
import { assessTransfers, saveTransfers, savedTransfers } from "./paypal/bank-transfers";

type Progress = { through: number; audit: number };
export function windowFor(now: number, last?: Progress) {
  // Request up to the most recent full minute. Late reporting is absorbed by
  // the rolling overlap; a weekly audit also catches older corrections.
  const end = Math.floor(now / 60000) * 60000 - 1000;
  const earliest = historyRange(now).start;
  const full = !last || end - last.audit >= 7 * DAY || last.through > end;
  const start = full ? earliest : Math.max(earliest, last.through - 7 * DAY);
  return { start, end, full };
}

class Review extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

// Messages from network and data errors may carry signed URLs or provider IDs.
// Only return static codes and numeric status, never raw error objects.
export function issue(e: unknown) {
  if (e instanceof Review) return e.code;
  if (e instanceof FireflyError) return "firefly_http_" + e.status;
  if (e instanceof ReportingError) return "paypal_http_" + e.status;
  if (e instanceof Throttled) return "rate_limit";
  if (e instanceof Error) {
    const status = /^(Mercury|PayPal authentication) HTTP (\d{3})$/.exec(e.message);
    if (status) return (status[1] === "Mercury" ? "mercury" : "paypal") + "_http_" + status[2];
    if (e.name === "TimeoutError") return "timeout";
    if (/Missing journal|unconfirmed|identity changed/.test(e.message)) return "journal_missing_or_uncertain";
    if (/Duplicate external/.test(e.message)) return "duplicate_external_id";
    if (/Review changed|mapping changed/.test(e.message)) return "journal_data_conflict";
    if (/PayPal event changed|PayPal bank transfer changed/.test(e.message)) return "paypal_history_changed";
    if (/pagination|page item|page sequence/.test(e.message)) return "pagination";
    if (/account .*asset|Enable currency/.test(e.message)) return "account_or_currency";
    if (/SQLite|database/i.test(e.message)) return "state_error";
  }
  return "sync_error";
}

export class Worker {
  private projected: Group[] = [];
  readonly api: Firefly;
  readonly mercury: Mercury;
  readonly paypal: PayPal;
  constructor(
    readonly config: Settings,
    readonly state: State,
    pace = true,
  ) {
    this.api = new Firefly(config.url, config.pat, new Gate(pace ? 300 : 0), config.apply);
    this.mercury = new Mercury(config.mercuryToken, fetch, new Gate(pace ? 500 : 0));
    this.paypal = new PayPal(
      config.map.paypal.environment,
      config.paypalId,
      config.paypalSecret,
      new Gate(pace ? 500 : 0),
    );
  }

  async preflight() {
    const { map, apply } = this.config;
    const user = await this.api.request<{ data: { id: string } }>("/about/user");
    if (String(user.data.id) !== map.fireflyUserId) throw new Review("unexpected_firefly_user");
    const destination = [this.api.base, map.fireflyUserId, map.paypal.environment, map.paypal.merchantId];
    const old = this.state.get<string[]>("destination");
    if (old && JSON.stringify(old) !== JSON.stringify(destination)) throw new Review("different_destination");
    const required: [string, string][] = [
      ...Object.values(map.mercury.accounts).map((id): [string, string] => [id, "USD"]),
      ...Object.values(map.mercury.cards).map((card): [string, string] => [card.fireflyId, "USD"]),
      ...Object.entries(map.paypal.wallets).map(([currency, id]): [string, string] => [id, currency]),
    ];
    const assets = await this.api.list<Asset>("/accounts?type=asset");
    for (const [id, currency] of required) {
      const a = assets.find((a) => a.id === id)?.attributes;
      if (!a || !a.active || a.type !== "asset" || a.currency_code !== currency)
        throw new Review("invalid_asset_mapping");
    }
    if (!old) {
      if (
        map.initialJournalHash &&
        initialHash(await this.api.list<Group>("/transactions")) !== map.initialJournalHash
      )
        throw new Review("ledger_changed_before_handoff");
      if (apply) this.state.set("destination", destination);
    }
  }

  async syncMercury() {
    const {
      map: { mercury: mc },
      apply,
      receipts,
      invoices,
      names,
    } = this.config;
    const inv = await this.mercury.discover();
    if (!inv.accounts.some((a) => Object.hasOwn(mc.accounts, a.id))) throw new Review("wrong_mercury_source");
    // Previously known sources must never change facilities. A new bank or
    // card is isolated, so its discovery cannot stall all unrelated imports.
    const mapped = {
      ...inv,
      accounts: inv.accounts.filter((a) => Object.hasOwn(mc.accounts, a.id)),
      cards: inv.cards.filter((c) => Object.hasOwn(mc.cards, c.id)),
    };
    validateConfig(mc, mapped);
    const unmapped = inv.accounts.length + inv.cards.length - mapped.accounts.length - mapped.cards.length;
    const missing =
      Object.keys(mc.accounts).length +
      Object.keys(mc.cards).length -
      mapped.accounts.length -
      mapped.cards.length;
    const rows = await this.mercury.transactions();
    const plan = await planTransactions(rows, mc, inv, (id) => this.mercury.byId(id));
    // Keep both amounts or defer the individual posting. Do not collapse an
    // unconfigured foreign amount into USD or strand other bank accounts.
    const currencies = await this.api.list<{ id: string; attributes: { code: string; enabled: boolean } }>(
      "/currencies",
    );
    const enabled = new Set(currencies.filter((c) => c.attributes.enabled).map((c) => c.attributes.code));
    const disabledCurrencies = new Set<string>();
    const ready = plan.movements.filter((m) => {
      const code = m.journal.foreign_currency_code;
      if (!code || enabled.has(code)) return true;
      disabledCurrencies.add(code);
      return false;
    });
    const deferred = plan.movements.length - ready.length;
    const result = await runImport("mercury", ready, {
      apply,
      statePath: join(this.state.dir, "mercury.sqlite"),
      api: this.api,
      previewNew: (rows) => {
        // These temporary IDs never enter the write path or persisted evidence.
        this.projected = rows
          .filter((r) => r.journal.type === "transfer")
          .map((m, i) => ({
            id: "projected-" + i,
            attributes: {
              transactions: [{ ...m.journal, external_id: m.key, transaction_journal_id: "projected-" + i }],
            },
          })) as Group[];
      },
    });
    const balances = apply
      ? bankCheck(await this.api.list<Asset>("/accounts?type=asset"), mc, inv.balances ?? {})
      : undefined;
    const namesReport = names ? await syncNames(this.api, this.state.db, mapped, mc, apply) : undefined;
    const files = receipts ? await syncReceipts(this.api, this.state.db, rows, ready, apply) : undefined;
    const invoiceReport = invoices
      ? await syncInvoices(this.mercury, this.api, this.state, ready, apply).catch((error) => {
          if (error instanceof Throttled) throw error;
          return { error: issue(error), review: 1 };
        })
      : undefined;
    return {
      ...result,
      balances,
      review:
        (balances?.differences ?? 0) +
        (balances?.unavailable ?? 0) +
        plan.issues.length +
        deferred +
        unmapped +
        missing +
        (files?.review ?? 0) +
        (invoiceReport?.review ?? 0) +
        (namesReport?.review ?? 0) +
        result.linksPending,
      unmapped,
      missing,
      issues: plan.issues.length,
      externalTransfers: {
        mapped: ready.filter((m) => m.externalBank).length,
        review: plan.issues.filter((i) => i.externalTransfer).length,
      },
      deferred,
      disabledCurrencies: [...disabledCurrencies],
      skipped: plan.skipped,
      names: namesReport,
      receipts: files,
      invoices: invoiceReport,
    };
  }

  async syncPaypal(clock: () => number) {
    const {
      map: { paypal: pp },
      apply,
    } = this.config;
    const id = await this.paypal.identity();
    if (id.merchantId !== pp.merchantId) throw new Review("wrong_paypal_merchant");
    const scope = JSON.stringify([pp.environment, pp.merchantId, this.api.base]);
    const progressPath = join(this.state.dir, "paypal-progress.sqlite");
    const statePath = join(this.state.dir, "paypal.sqlite");
    const key = "paypal:" + JSON.stringify([scope, pp.wallets, pp.settlementBankAccountIds]);
    const last = this.state.get<Progress>(key);
    // The oldest permissible second moves during Mercury catch-up, OAuth and
    // merchant verification. Derive it immediately before the reporting call.
    const now = clock();
    const { start, end, full } = windowFor(now, last);
    const scan = await history(
      (p) => this.paypal.get("transactions", p),
      id.merchantId,
      start,
      end,
      full ? () => historyRange(clock()).start : undefined,
    );
    const plan = planMovements(scan.details, pp);
    if (plan.review.length) throw new Review("paypal_unresolved_events");
    const saved = savedTransfers(progressPath, scope);
    const groups =
      saved.length || plan.bankEvents.length ? await this.api.list<Group>("/transactions?type=transfer") : [];
    if (!apply) groups.push(...this.projected);
    const transfers = assessTransfers(saved, plan.bankEvents, plan.observations, groups, pp, now);
    const result = await withSourceHistory(progressPath, statePath, plan.observations, apply, () =>
      runImport("paypal", plan.movements, { apply, statePath, api: this.api }),
    );
    if (apply) {
      saveTransfers(progressPath, scope, transfers);
      this.state.set(key, { through: end, audit: full ? end : last!.audit });
    }
    const count = (kind: string) => transfers.filter((t) => t.assessment.status === kind).length;
    const balances = apply
      ? walletCheck(await this.api.list<Group>("/transactions"), pp.wallets, id.totals, id.asOf)
      : undefined;
    return {
      ...result,
      balances,
      full,
      pages: scan.requests,
      expiredSeconds: scan.expiredInterval
        ? (Date.parse(scan.expiredInterval.through) + 1000 - start) / 1000
        : 0,
      transfers: { matched: count("matched"), pending: count("pending"), review: count("review") },
      review:
        count("review") + result.linksPending + (balances?.differences ?? 0) + (balances?.unavailable ?? 0),
    };
  }

  async run(clock: () => number = Date.now) {
    const now = clock();
    const { apply } = this.config;
    this.projected = [];
    const base = { event: "sync", at: new Date(now).toISOString(), mode: apply ? "apply" : "preview" };
    const step = async <T>(name: string, fn: () => Promise<T>) => {
      const until = this.state.get<number>("paused:" + name) ?? 0;
      if (until > Date.now()) return { error: "rate_limit", until };
      try {
        return await fn();
      } catch (e) {
        if (e instanceof Throttled) this.state.set("paused:" + name, e.until);
        return { error: issue(e) };
      }
    };
    const check = await step("preflight", async () => {
      await this.preflight();
      return { ok: true };
    });
    if ("error" in check) return { ...base, ok: false, error: check.error };
    // Mercury first: its posted bank transfers are the evidence for PayPal withdrawals.
    const mercury = await step("mercury", () => this.syncMercury());
    const paypal = await step("paypal", () => this.syncPaypal(clock));
    const backup = apply
      ? await step("snapshot", async () => {
          this.state.snapshot(Date.now());
          return { ok: true };
        })
      : undefined;
    const ok = !(
      "error" in mercury ||
      "error" in paypal ||
      (backup && "error" in backup) ||
      mercury.review ||
      paypal.review
    );
    return { ...base, ok, mercury, paypal, backup };
  }
}
