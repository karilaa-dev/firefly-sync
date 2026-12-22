import { expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { Database } from "bun:sqlite";
import { State } from "../state";
import type { Firefly } from "../shared/firefly";
import type { Movement } from "../shared/import";
import { syncInvoices } from "./invoices";
import { Mercury } from "./provider";
import { syncReceipts } from "./receipts";

const paid = {
  id: "invoice",
  destinationAccountId: "checking",
  amountPaid: 15,
  status: "Paid",
  updatedAt: "2026-04-15T12:34:56Z",
  pdfUrl: "https://danger.example/never-use",
  customerId: "private",
};
const deposit: Movement = {
  key: "mercury:checking:credit",
  journal: {
    type: "deposit",
    date: paid.updatedAt,
    currency_code: "USD",
    amount: "15.00",
    source_name: "Company",
    destination_id: "42",
    description: "Invoice payment",
  },
};
const pdf = Buffer.from("%PDF-example");
const payment = { type: "transaction", transaction: { id: "credit", status: "sent" } };
function ledger(m: Movement) {
  let created = 0,
    posted = 0,
    downloaded = 0;
  const files: { id: string; attributes: Record<string, unknown> }[] = [];
  const api = {
    list: async (path: string) => {
      if (path === "/transactions")
        return [
          {
            id: "22",
            attributes: {
              transactions: [
                {
                  ...m.journal,
                  external_id: m.key,
                  transaction_journal_id: "55",
                },
              ],
            },
          },
        ];
      if (path === "/attachments") return files.slice();
      throw new Error("Unexpected list");
    },
    request: async (path: string, data?: Record<string, unknown> | Buffer) => {
      if (path === "/attachments") {
        created++;
        files.push({ id: "77", attributes: { ...data, size: 0, hash: "" } });
      } else if (path === "/attachments/77/upload") {
        if (!Buffer.isBuffer(data) || !data.equals(pdf)) throw new Error("Unexpected upload");
        posted++;
        files[0].attributes.size = pdf.length;
        files[0].attributes.hash = Bun.MD5.hash(pdf, "hex");
      } else if (path !== "/attachments/77") throw new Error("Unexpected write");
      return { data: files[0] };
    },
    download: async (id: string) => {
      if (id !== "77") throw new Error("Wrong file");
      downloaded++;
      return pdf;
    },
  } as unknown as Firefly;
  return { api, files, counts: () => [created, posted, downloaded] };
}
test("invoice lookup uses authenticated Mercury routes, exact payment IDs and readback, with no replay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "invoice-fixture-"));
  const state = new State(dir);
  const firefly = ledger(deposit);
  let payments = 0,
    downloads = 0;
  let updatedAt = paid.updatedAt;
  const mercury = new Mercury("example", (async (input: URL, init: RequestInit) => {
    const headers = new Headers(init.headers);
    if (
      input.origin !== "https://api.mercury.com" ||
      init.redirect !== "error" ||
      headers.get("authorization") !== "Bearer example"
    )
      throw new Error("Unexpected endpoint");
    if (input.pathname === "/api/v1/ar/invoices")
      return Response.json({
        invoices: input.searchParams.has("start_after")
          ? []
          : [
              { ...paid, updatedAt },
              { ...paid, id: "open", status: "Unpaid", amountPaid: 0 },
              { ...paid, id: "void", status: "Cancelled" },
            ],
      });
    if (input.pathname === "/api/v1/ar/invoices/invoice/payments") {
      payments++;
      return Response.json({ payments: [payment, payment, { type: "manual" }, { type: "cardCharge" }] });
    }
    if (input.pathname === "/api/v1/ar/invoices/invoice/pdf" && headers.get("accept") === "application/pdf") {
      downloads++;
      return new Response(pdf);
    }
    throw new Error("Unexpected request");
  }) as unknown as typeof fetch);
  const run = (apply = true, time = 0) => syncInvoices(mercury, firefly.api, state, [deposit], apply, time);
  try {
    const invoices = await mercury.invoices();
    expect(invoices[0]).not.toHaveProperty("pdfUrl");
    expect(invoices[0]).not.toHaveProperty("customerId");
    expect(await run(false)).toMatchObject({ scanned: 3, eligible: 1, planned: 1, skipped: 4, review: 0 });
    expect(firefly.counts()).toEqual([0, 0, 0]);
    expect(downloads).toBe(0);
    expect(await run()).toMatchObject({ uploaded: 1, review: 0 });
    expect(firefly.files[0].attributes).toMatchObject({
      attachable_type: "TransactionJournal",
      attachable_id: "55",
      notes: "Mercury invoice invoice",
    });
    expect(await run(true, 900000)).toMatchObject({ existing: 1, uploaded: 0, review: 0 });
    expect(payments).toBe(2);
    updatedAt = "2026-04-16T12:34:56Z";
    expect(await run(true, 1800000)).toMatchObject({ existing: 1, uploaded: 0, review: 0 });
    expect(payments).toBe(3);
    await run(true, 1800000 + 86400000);
    expect(payments).toBe(4);
    expect(firefly.counts()).toEqual([1, 1, 1]);
    expect(downloads).toBe(1);
  } finally {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("invoice evidence cannot drift to an unrelated account, an expense, or an unposted transaction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "invoice-match-"));
  const state = new State(dir);
  let destinationAccountId = "wrong";
  const mercury = {
    invoices: async () => [{ ...paid, destinationAccountId }],
    invoicePayments: async () => [payment.transaction, { id: "pending", status: "pending" }],
    invoicePdf: async () => pdf,
  } as unknown as Mercury;
  const firefly = ledger(deposit);
  try {
    expect(await syncInvoices(mercury, firefly.api, state, [deposit], false)).toMatchObject({
      eligible: 0,
      review: 1,
      skipped: 1,
    });
    destinationAccountId = "checking";
    const expense = { ...deposit, journal: { ...deposit.journal, type: "withdrawal" } };
    expect(await syncInvoices(mercury, firefly.api, state, [expense], false)).toMatchObject({
      eligible: 0,
      review: 1,
      skipped: 1,
    });
    const routed = {
      key: "mercury:savings:outgoing",
      creditKey: deposit.key,
      journal: { ...deposit.journal, type: "transfer", source_id: "12" },
    };
    const bank = ledger(routed);
    expect(await syncInvoices(mercury, bank.api, state, [routed], true)).toMatchObject({
      uploaded: 1,
      review: 0,
      skipped: 1,
    });
    expect(bank.counts()).toEqual([1, 1, 1]);
    expect(firefly.counts()).toEqual([0, 0, 0]);
  } finally {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("invoice download refuses unknown payloads, oversize bodies, and path traversal", async () => {
  const client = new Mercury("example", (async () => new Response("not a pdf")) as unknown as typeof fetch);
  await expect(client.invoicePdf("id", 20)).rejects.toThrow("format");
  await expect(client.invoicePdf("id", 2)).rejects.toThrow("limit");
  await expect(client.invoicePdf("../bad", 20)).rejects.toThrow("ID");
  await expect(client.invoicePayments("../bad")).rejects.toThrow("ID");
});
test("bill documents follow the receiving side of a posted transfer and ignore check images", async () => {
  const db = new Database(":memory:");
  const movement = {
    ...deposit,
    key: "mercury:savings:debit",
    creditKey: deposit.key,
    journal: { ...deposit.journal, type: "transfer", source_id: "12" },
  };
  const firefly = ledger(movement);
  const bill = { id: "bill", attachmentType: "bill", fileName: "item.pdf", url: "unused" };
  const row = {
    id: "credit",
    accountId: "checking",
    kind: "internalTransfer",
    amount: 15,
    counterpartyName: "Savings",
    status: "sent",
    postedAt: paid.updatedAt,
    createdAt: paid.updatedAt,
    attachments: [bill, { ...bill, id: "check", attachmentType: "check" }],
  };
  try {
    const run = () => syncReceipts(firefly.api, db, [row], [movement], true, async () => pdf);
    expect(await run()).toMatchObject({ eligible: 1, uploaded: 1, skipped: 1, review: 0 });
    expect(await run()).toMatchObject({ existing: 1, uploaded: 0, review: 0 });
    expect(firefly.counts()).toEqual([1, 1, 1]);
  } finally {
    db.close();
  }
});
