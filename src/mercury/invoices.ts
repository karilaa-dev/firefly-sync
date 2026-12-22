import type { Firefly } from "../shared/firefly";
import { Throttled } from "../shared/http";
import type { Movement } from "../shared/import";
import type { State } from "../state";
import type { Mercury } from "./provider";
import { sourceKey } from "./normalize";
import { type DocumentJob, documentTargets, maxBytes, syncDocuments } from "./receipts";

type PaymentCache = {
  version: string;
  checked: number;
  payments: Awaited<ReturnType<Mercury["invoicePayments"]>>;
};

// Generate no accounting entries. Only a posted payment's exact provider ID
// and the invoice's destination account can identify an existing journal.
export async function syncInvoices(
  mercury: Mercury,
  api: Firefly,
  state: State,
  movements: Movement[],
  apply: boolean,
  now = Date.now(),
) {
  const invoices = await mercury.invoices();
  const targets = documentTargets(movements);
  const jobs: DocumentJob[] = [];
  let review = 0,
    skipped = 0;
  for (const invoice of invoices) {
    if (invoice.status === "Cancelled" || (invoice.amountPaid === 0 && invoice.status === "Unpaid")) {
      skipped++;
      continue;
    }
    const key = "invoice-payments:" + invoice.id;
    const cache = state.get<PaymentCache>(key);
    try {
      // Check modified invoices immediately, audit settled matches daily and
      // revisit pending payments on the next tick. Cache no PDF or signed URL.
      const current =
        cache?.version === invoice.updatedAt &&
        cache.checked <= now &&
        now - cache.checked < 86_400_000 &&
        cache.payments.length > 0 &&
        cache.payments.every((p) => !p || p.status === "sent");
      const payments = current ? cache.payments : await mercury.invoicePayments(invoice.id);
      if (!current && apply) state.set(key, { version: invoice.updatedAt, checked: now, payments });
      const used = new Set<string>();
      for (const payment of payments) {
        if (!payment || payment.status !== "sent") {
          skipped++;
          continue;
        }
        const target = sourceKey({ accountId: invoice.destinationAccountId, id: payment.id });
        const movement = targets.get(target);
        if (!movement || (movement.journal.type !== "deposit" && movement.creditKey !== target)) {
          review++;
          continue;
        }
        if (used.has(movement.key)) continue;
        used.add(movement.key);
        jobs.push({
          movement,
          source: "invoice",
          id: invoice.id,
          fileName: "Mercury invoice " + invoice.id + ".pdf",
          download: () => mercury.invoicePdf(invoice.id, maxBytes),
        });
      }
    } catch (error) {
      if (error instanceof Throttled) throw error;
      review++;
    }
  }
  return { scanned: invoices.length, ...(await syncDocuments(api, state.db, jobs, apply, review, skipped)) };
}
