# Firefly Sync

A Bun worker for bringing Mercury and PayPal activity into Firefly III. It starts a scan immediately and then checks every 15 minutes. It runs without a public HTTP endpoint. The default mode previews changes.

## What it records

- Mercury checking, savings and individual credit cards map to separate USD asset accounts. Only posted, settled activity reaches the ledger. Purchases retain foreign merchant amounts and a link to the Mercury transaction when available.
- Internal transfers and card repayments use Firefly transfers. A repayment spanning multiple cards is allocated only when provider evidence or the posted balances establish the amounts. An ambiguous allocation stays in review.
- Linked external banks use Mercury's `counterpartyId` across both directions, even after a nickname change. New bank IDs and missing directions stay in review. Other transactions continue to sync.
- PayPal payment and fee journals are linked. Wallet conversions use a transfer with both currencies. Holds do not change total funds. A withdrawal matched to a Mercury deposit is recorded once, on bank posting. A delayed or ambiguous match is reported separately.
- Rules run on creation. Existing categories, tags, notes and descriptions are left alone. A changed amount, account, posting date or previously confirmed journal identity stops the affected import for review.
- A USD Mercury card purchase can be split in Firefly. Keep the provider external ID on the original journal alone so receipts and links stay attached. Each line must be a positive USD withdrawal with the same card, payee account and posting time, no foreign amount, and a distinct journal ID. The lines must add up exactly to the posted charge. Apply tags to individual lines in Firefly.
- Mercury receipts, bills and identifiable invoice attachments are uploaded to the exact Firefly transaction journal. PDF, JPEG and PNG files up to 16 MiB are supported. The worker verifies the downloaded copy and skips check images and unrelated files.
- For Mercury Invoicing, the worker attaches the generated invoice PDF when a payment identifies a posted transaction on the invoice's destination account. It recognizes the receiving side of paired transfers. Manual and card payments without a Mercury transaction ID are skipped. An invoice alone never creates income.
- The first successful write-mode scan learns Mercury names by stable account and card IDs, keeping existing Firefly labels. Later provider renames update only the name. A conflicting manual change or duplicate target name needs review.

## Configure

Use a read-only Mercury token with access to accounts, cards, credit and transactions. To retrieve generated invoices, allow read access to Mercury Invoicing too. The PayPal application needs Transaction Search and balance reporting. The Firefly user must have access to the intended administration, transactions, accounts, links and attachments. Enable the relevant currencies and native link types first.

Copy [mapping.example.json](mapping.example.json) to a private location and replace every example value. Use the Firefly URL and the user ID from `GET /api/v1/about/user`. Use an asset account ID for each bank, card and wallet. Mercury's `paypalSettlementAccountIds` contains **Mercury bank IDs**. PayPal's `settlementBankAccountIds` contains the corresponding **Firefly IDs**. Use the same USD wallet on both sides. A new bank or card requires explicit mapping. For a verified split, `mercury.repaymentAllocations` accepts a map from checking transaction ID to card IDs and exact decimal USD strings.

### External bank transfers

For posted Mercury `externalTransfer` transactions, set `mercury.externalAccounts` in your private mapping. Use the ID returned on the transaction, never a display name or account suffix.

```json
{
  "externalAccounts": {
    "linked-bank-id": { "transferId": "21" },
    "another-bank-id": { "revenueId": "22", "expenseId": "23" }
  }
}
```

Use `transferId` for a linked account that posts transfers in both directions. It must be an active USD asset excluded from net worth. For deposits or withdrawals use the corresponding revenue or expense account ID. You can configure just one direction. A directional mapping also identifies a domestic `other` payment by counterparty ID, even if the display name changes. An unmatched `externalTransfer` goes to review.

Keep classification in Firefly. The importer submits new transactions with `apply_rules` enabled. A native rule or a manual edit can convert a mapped deposit or withdrawal to a transfer against an explicitly mapped `transferId`. Only the counterparty can change. The provider fingerprint, linked journal, bank account, direction, date, currency and amount must still agree. Editing one existing journal has no effect on future imports. Use a strict Firefly rule with the counterparty account ID and transaction type for recurring conversions or tags.

When upgrading from the previous schema, rename `ownerEquityId` to `transferId` in the private mapping and configure any desired tagging in Firefly. Preview before enabling writes. The worker can adopt a verified in-place correction from the old name-based importer. It never rewrites historical postings itself.

### Runtime settings

Supply credentials at runtime. Keep the mapping private too.

| Variable | Purpose |
| --- | --- |
| `FIREFLY_URL`, `FIREFLY_PAT` | HTTPS base URL and personal access token |
| `MERCURY_API_TOKEN` | Mercury API authentication |
| `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET` | OAuth client for the selected environment |
| `SYNC_MAPPING_FILE` or `SYNC_MAPPING_B64` | Path to a private JSON file, or the same JSON as single-line base64. File takes precedence. Base64 does not protect the contents. |
| `SYNC_STATE_DIR` | Durable SQLite directory, defaults to `./state` |
| `SYNC_APPLY` | Defaults to `false`. Set to `true` only after reviewing a preview and stopping any other importer. |
| `SYNC_INTERVAL_MINUTES` | 15 through 1440, defaults to 15 |
| `SYNC_NAMES`, `SYNC_RECEIPTS` | Optional booleans, both default to `true` |
| `SYNC_INVOICES` | Read Mercury Invoicing and download matched invoice PDFs. Defaults to the value of `SYNC_RECEIPTS`. Set to `false` for tokens without invoicing access. |

### Run

Use the Bun version in [.bun-version](.bun-version). With the environment injected by a trusted secret manager, run the following commands from the repository root.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check
bun run preview
```

`bun run preview` always blocks Firefly writes. It projects new bank postings for assessing PayPal matches. `bun run once` performs a single cycle in the configured mode. Exit code 2 indicates a review or failed check. `bun run start` keeps polling. Provider reads, token exchange and local state access also occur during preview.

### Railpack and Dokploy

Deploy a single application with Railpack from the repository root. The package manager and start script select Bun. Mount a persistent local volume at `/data`, set `SYNC_STATE_DIR=/data`, and use one replica with stop-first updates. No domain, exposed port, external cron or database server is needed.

Configure runtime environment references to an assigned Dokploy Infisical provider. For example, a provider named `infisical` rooted at `/` can resolve `FIREFLY_PAT=${{vault.infisical.ledger:FIREFLY_PAT}}` from the `ledger` folder on versions supporting nested paths. Reference each key individually. Keep credentials out of build arguments, source files and generated images. Deploy in preview mode, inspect the counts, stop the old writer, then deploy with `SYNC_APPLY=true`. Redeploy after changing vault values.

## Operation and recovery

A cycle reports counts, timestamps and fixed error codes in JSON on stdout and in `status.json` in the state directory. Check `finished`, `next`, `ok`, both provider results, receipt counts and balance differences. Review errors do not cause automatic adjusting entries. A bank transfer in transit can temporarily affect wallet comparisons. A failed provider does not stop the other provider's scan.

Mercury history is read in cursor pages to reconstruct card debt and catch receipts attached later. PayPal reporting can lag up to three hours. The worker checks through the previous minute with a seven-day overlap, reuses OAuth tokens, and audits the three-year reporting window weekly. Rate limits defer the affected work. Missed ticks do not overlap. The state lock covers a single shared local filesystem. Separate hosts with independent volumes cannot coordinate.

The first apply checks the destination and rebuilds bindings from provider external IDs. When taking over an existing compatible import, the optional `initialJournalHash` in the mapping pins the initial set of external IDs and journal IDs using [initialHash](src/state.ts). An empty volume after a cutover may intentionally fail this guard. Preserve the volume.

An interrupted submission is recovered from Firefly readback. If no journal can be found, inspect the provider, the destination and the private SQLite intent before retrying. Avoid deleting the state to clear an error. Stop the writer before restoring a complete snapshot. Up to fourteen daily sets of verified SQLite copies are retained on the volume. Back up the volume independently, along with Firefly and its attachment store. To roll back, stop the worker and verify the previous importer in preview before restarting it.

## API references

The worker uses [Mercury transactions](https://docs.mercury.com/reference/listtransactions), [invoice payments](https://docs.mercury.com/reference/listinvoicepayments), [invoice PDFs](https://docs.mercury.com/reference/getinvoicepdf), [PayPal Transaction Search](https://developer.paypal.com/api/transaction-search/v1/search-get), and the [Firefly III API](https://api-docs.firefly-iii.org/). See also [PayPal rate limits](https://developer.paypal.com/api/rate-limiting/), [Railpack Bun detection](https://railpack.com/languages/bun/) and [Dokploy Infisical configuration](https://docs.dokploy.com/docs/core/secrets-providers/infisical).
