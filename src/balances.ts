import type { Asset, Group } from "./shared/firefly";
import type { Config } from "./mercury/config";
import type { Money } from "./paypal/provider";

function units(value: unknown, scale: number) {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(value));
  const fraction = m?.[3] ?? "";
  if (!m || /[1-9]/.test(fraction.slice(scale))) throw new Error("Invalid balance precision");
  return BigInt(m[1] + m[2] + fraction.slice(0, scale).padEnd(scale, "0"));
}

export function bankCheck(assets: Asset[], map: Config, balances: Record<string, number>) {
  const displayed = new Map(assets.map((a) => [a.id, a.attributes.current_balance]));
  const checks = new Map(Object.entries(map.accounts).map(([k, v]) => [k, [v]]));
  for (const card of Object.values(map.cards)) {
    const group = checks.get(card.accountId) ?? [];
    group.push(card.fireflyId);
    checks.set(card.accountId, group);
  }
  let compared = 0,
    differences = 0;
  for (const [provider, ids] of checks) {
    const value = balances[provider];
    if (value === undefined || ids.some((id) => displayed.get(id) == null)) continue;
    compared++;
    if (ids.reduce((sum, id) => sum + units(displayed.get(id), 2), 0n) !== units(value, 2)) differences++;
  }
  return { compared, differences, unavailable: checks.size - compared };
}

// Reporting balances lag wall time. Compare total (not just available funds)
// with postings through the reported instant. Never synthesize an adjustment.
export function walletCheck(
  groups: Group[],
  wallets: Record<string, string>,
  totals: Record<string, Money>,
  asOf: string,
) {
  const cutoff = Date.parse(asOf);
  if (!Number.isFinite(cutoff)) throw new Error("Invalid PayPal cutoff");
  let compared = 0,
    differences = 0;
  for (const [code, id] of Object.entries(wallets)) {
    const balance = totals[code];
    if (!balance || balance.currency_code !== code) continue;
    let total = 0n;
    for (const g of groups)
      for (const j of g.attributes.transactions) {
        if (Date.parse(j.date) > cutoff) continue;
        if (String(j.source_id) === id) {
          if (j.currency_code !== code) throw new Error("Invalid wallet debit");
          total -= units(j.amount, 12);
        }
        if (String(j.destination_id) === id) {
          if (j.currency_code === code) total += units(j.amount, 12);
          else if (j.foreign_currency_code === code) total += units(j.foreign_amount, 12);
          else throw new Error("Invalid wallet credit");
        }
      }
    compared++;
    if (total !== units(balance.value, 12)) differences++;
  }
  return { compared, differences, unavailable: Object.keys(wallets).length - compared };
}
