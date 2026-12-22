import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { apiBase } from "./shared/firefly";
import { validateConfig as validatePaypal, type Config as PayPalConfig } from "./paypal/movements";
import { validateConfig as validateMercury, type Config as MercuryConfig } from "./mercury/config";

export interface Mapping {
  fireflyUrl: string;
  fireflyUserId: string;
  initialJournalHash?: string;
  mercury: MercuryConfig;
  paypal: PayPalConfig;
}

export function validateMapping(map: Mapping, url: string) {
  if (!map?.fireflyUrl || apiBase(map.fireflyUrl) !== apiBase(url))
    throw new Error("Mapping belongs to a different Firefly URL");
  if (!/^[1-9]\d*$/.test(map.fireflyUserId) || typeof map.fireflyUserId !== "string")
    throw new Error("Missing Firefly user ID");
  if (map.initialJournalHash && !/^[a-f0-9]{64}$/.test(map.initialJournalHash))
    throw new Error("Invalid migration checkpoint");
  const mc = map.mercury,
    pp = map.paypal;
  for (const cfg of [mc, pp])
    if (cfg.fireflyUrl && apiBase(cfg.fireflyUrl) !== apiBase(url))
      throw new Error("Conflicting Firefly URL");
  validatePaypal(pp);
  validateMercury(mc, { accounts: [], cards: [], creditAccountIds: [] });
  const banks = Object.values(mc.accounts);
  if (!banks.length || !Object.keys(pp.wallets).length) throw new Error("Empty provider mapping");
  const assets = new Set([
    ...banks,
    ...Object.values(mc.cards).map((c) => c.fireflyId),
    ...Object.values(mc.externalAccounts ?? {}).flatMap((entry) => Object.values(entry)),
  ]);
  if (
    Object.values(pp.wallets).some((v) => assets.has(v)) ||
    mc.paypalWalletId !== pp.wallets.USD ||
    JSON.stringify(mc.paypalSettlementAccountIds.map((id) => mc.accounts[id]).sort()) !==
      JSON.stringify([...pp.settlementBankAccountIds].sort())
  )
    throw new Error("Inconsistent cross-provider account mapping");
  return map;
}

export function settings(mode: string) {
  if (!["serve", "once", "preview"].includes(mode)) throw new Error("Expected serve, once or preview");
  const env = process.env;
  const required = (name: string) => {
    const v = env[name];
    if (!v?.trim() || v.includes("${{") || /[\r\n\0]/.test(v))
      throw new Error("Missing environment key " + name);
    return v;
  };
  const bool = (name: string, fallback: boolean) => {
    if (env[name] === undefined) return fallback;
    if (env[name] !== "true" && env[name] !== "false") throw new Error("Invalid boolean " + name);
    return env[name] === "true";
  };
  const url = required("FIREFLY_URL");
  const json = env.SYNC_MAPPING_FILE
    ? readFileSync(env.SYNC_MAPPING_FILE, "utf8")
    : Buffer.from(required("SYNC_MAPPING_B64"), "base64").toString("utf8");
  const map = validateMapping(JSON.parse(json), url);
  const interval = Number(env.SYNC_INTERVAL_MINUTES ?? 15);
  if (!Number.isInteger(interval) || interval < 15 || interval > 1440)
    throw new Error("Invalid sync interval");
  return {
    map,
    intervalMs: interval * 60_000,
    state: resolve(env.SYNC_STATE_DIR ?? "state"),
    apply: mode !== "preview" && bool("SYNC_APPLY", false),
    receipts: bool("SYNC_RECEIPTS", true),
    invoices: bool("SYNC_INVOICES", bool("SYNC_RECEIPTS", true)),
    names: bool("SYNC_NAMES", true),
    url,
    pat: required("FIREFLY_PAT"),
    mercuryToken: required("MERCURY_API_TOKEN"),
    paypalId: required("PAYPAL_CLIENT_ID"),
    paypalSecret: required("PAYPAL_CLIENT_SECRET"),
  };
}
export type Settings = ReturnType<typeof settings>;
