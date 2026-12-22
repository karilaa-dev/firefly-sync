import { identifier, type Inventory } from "./provider";

export type ExternalAccount = { transferId: string } | { revenueId?: string; expenseId?: string };

export interface Config {
  fireflyUrl?: string;
  accounts: Record<string, string>;
  externalAccounts?: Record<string, ExternalAccount>;
  cards: Record<string, { accountId: string; fireflyId: string }>;
  paypalSettlementAccountIds: string[];
  paypalWalletId?: string;
  repaymentAllocations?: Record<string, Record<string, string>>;
}

export function validateConfig(config: Config, inventory: Inventory) {
  if (!config || !config.accounts || !config.cards || !Array.isArray(config.paypalSettlementAccountIds))
    throw new Error("Invalid config: expected accounts, cards and paypalSettlementAccountIds.");
  if (config.fireflyUrl !== undefined) {
    const configured = process.env.FIREFLY_URL;
    if (!configured) throw new Error("Set FIREFLY_URL to the Firefly instance in this mapping.");
    const normalize = (value: string) => new URL(value).href.replace(/\/+$/, "").replace(/\/api\/v1$/, "");
    if (typeof config.fireflyUrl !== "string" || normalize(config.fireflyUrl) !== normalize(configured))
      throw new Error("Mercury mapping belongs to a different Firefly URL.");
  }
  const used = new Set<string>();
  function account(value: string) {
    if (typeof value !== "string" || !/^[1-9]\d*$/.test(value) || used.has(value))
      throw new Error("Firefly destination IDs must be unique positive integer strings.");
    used.add(value);
  }
  for (const [id, value] of Object.entries(config.accounts)) {
    if (!identifier(id) || inventory.creditAccountIds.includes(id))
      throw new Error("Invalid Mercury bank ID.");
    account(value);
  }
  for (const [id, card] of Object.entries(config.cards)) {
    if (
      !identifier(id) ||
      !card ||
      !identifier(card.accountId) ||
      card.accountId in config.accounts ||
      id in config.accounts
    )
      throw new Error("Invalid Mercury credit card mapping.");
    account(card.fireflyId);
  }
  if (config.paypalWalletId !== undefined) account(config.paypalWalletId);
  if (config.externalAccounts !== undefined) {
    const external = config.externalAccounts;
    if (!external || typeof external !== "object" || Array.isArray(external))
      throw new Error("Expected external accounts by Mercury counterparty ID.");
    for (const [id, mapping] of Object.entries(external)) {
      if (
        !identifier(id) ||
        Object.hasOwn(config.accounts, id) ||
        Object.hasOwn(config.cards, id) ||
        inventory.creditAccountIds.includes(id) ||
        !mapping ||
        typeof mapping !== "object" ||
        Array.isArray(mapping)
      )
        throw new Error("Invalid external bank mapping.");
      const keys = Object.keys(mapping);
      if ("transferId" in mapping) {
        if (keys.length !== 1)
          throw new Error("A mapped transfer cannot also use a revenue or expense account.");
        account(mapping.transferId);
      } else {
        if (!keys.length || keys.some((k) => k !== "revenueId" && k !== "expenseId"))
          throw new Error("Expected an explicit revenue or expense account.");
        for (const value of Object.values(mapping)) account(value);
      }
    }
  }
  for (const id of config.paypalSettlementAccountIds)
    if (!Object.hasOwn(config.accounts, id) || !config.paypalWalletId)
      throw new Error("PayPal settlements require a mapped Mercury bank account and PayPal wallet.");
  if (config.repaymentAllocations !== undefined) {
    if (
      !config.repaymentAllocations ||
      typeof config.repaymentAllocations !== "object" ||
      Array.isArray(config.repaymentAllocations)
    )
      throw new Error("Expected repayment allocations keyed by Mercury checking transaction ID.");
    for (const [payment, parts] of Object.entries(config.repaymentAllocations)) {
      if (
        !identifier(payment) ||
        !parts ||
        typeof parts !== "object" ||
        Array.isArray(parts) ||
        !Object.keys(parts).length
      )
        throw new Error("Invalid repayment allocation for " + payment);
      for (const [card, amount] of Object.entries(parts))
        if (
          !Object.hasOwn(config.cards, card) ||
          typeof amount !== "string" ||
          !/^(0|[1-9]\d{0,11})\.\d{2}$/.test(amount) ||
          amount === "0.00"
        )
          throw new Error(
            "Each repayment allocation requires a mapped Mercury card and positive USD amount with two decimal places.",
          );
    }
  }
  const missing = [
    ...inventory.accounts.filter((row) => !Object.hasOwn(config.accounts, row.id)).map((row) => row.id),
    ...inventory.cards
      .filter((row) => config.cards[row.id]?.accountId !== row.accountId)
      .map((row) => row.id),
  ];
  if (missing.length) throw new Error("Missing or changed Mercury mappings: " + missing.join(", "));
}
