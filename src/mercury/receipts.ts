import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { Firefly, FireflyError, type Resource, type Group } from "../shared/firefly";
import { boundedBody, Throttled } from "../shared/http";
import { readGroups, verify, type Movement } from "../shared/import";
import { sourceKey } from "./normalize";
import { identifier, type Transaction } from "./provider";

type Document = NonNullable<Transaction["attachments"]>[number];
type Attachment = Resource<{
  attachable_id: string;
  attachable_type: string;
  notes: string | null;
  size: number;
  hash: string;
}>;
type Saved = { remote: string | null; journal: string; digest: string; verified: number };
export const maxBytes = 16 * 1024 * 1024;
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export function receiptUrl(raw: string) {
  const url = new URL(raw);
  // Never send provider credentials to object storage or follow redirects.
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    !/^mercury-technologies-user-uploads-prod\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(url.hostname)
  )
    throw new Error("Unexpected receipt origin");
  return url;
}

export async function downloadReceipt(file: Document) {
  const response = await fetch(receiptUrl(file.url), {
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(45000),
  });
  return boundedBody(response, maxBytes);
}

function filename(raw: string, bytes: Buffer) {
  const ext =
    bytes.subarray(0, 5).toString() === "%PDF-"
      ? "pdf"
      : bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
        ? "png"
        : bytes.subarray(0, 3).toString("hex") === "ffd8ff"
          ? "jpg"
          : null;
  if (!ext || !bytes.length || bytes.length > maxBytes) throw new Error("Unsupported receipt format");
  const name = raw
    .split(/[\\/]/)
    .pop()!
    .normalize("NFC")
    .replace(/\.[^.]*$/, "")
    .replace(/[^\p{L}\p{N} _.-]/gu, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 180);
  return (name || "Mercury receipt") + "." + ext;
}

export type DocumentJob = {
  movement: Movement;
  source: "attachment" | "invoice";
  id: string;
  fileName: string;
  download: () => Promise<Buffer>;
};

export function documentTargets(movements: Movement[]) {
  const result = new Map<string, Movement>();
  for (const m of movements) {
    for (const key of m.creditKey ? [m.key, m.creditKey] : [m.key]) {
      if (result.has(key)) throw new Error("Ambiguous document target");
      result.set(key, m);
    }
  }
  return result;
}

export async function syncReceipts(
  api: Firefly,
  db: Database,
  rows: Transaction[],
  movements: Movement[],
  apply: boolean,
  download = downloadReceipt,
) {
  const jobs: DocumentJob[] = [];
  const planned = documentTargets(movements);
  let review = 0,
    skipped = 0;
  for (const row of rows) {
    for (const file of row.attachments ?? []) {
      if (
        file.attachmentType !== "receipt" &&
        file.attachmentType !== "bill" &&
        file.attachmentType !== "invoice" &&
        !(file.attachmentType === "other" && /invoice|receipt/i.test(file.fileName))
      ) {
        skipped++;
        continue;
      }
      if (row.status !== "sent" || !row.postedAt) {
        skipped++;
        continue;
      }
      const movement = planned.get(sourceKey(row));
      if (!movement || !identifier(file.id)) {
        review++;
        continue;
      }
      jobs.push({
        movement,
        source: "attachment",
        id: file.id,
        fileName: file.fileName,
        download: () => download(file),
      });
    }
  }
  return syncDocuments(api, db, jobs, apply, review, skipped);
}

export async function syncDocuments(
  api: Firefly,
  db: Database,
  jobs: DocumentJob[],
  apply: boolean,
  review: number,
  skipped: number,
) {
  const report = { eligible: jobs.length, existing: 0, planned: 0, uploaded: 0, review, skipped };
  if (!jobs.length) return report;
  const journals = readGroups(await api.list<Group>("/transactions"), "mercury");
  const attachments = await api.list<Attachment>("/attachments");
  db.exec(
    "CREATE TABLE IF NOT EXISTS receipts (key TEXT PRIMARY KEY, remote TEXT, journal TEXT NOT NULL, digest TEXT NOT NULL, verified INTEGER NOT NULL)",
  );
  const read = db.query<Saved, [string]>("SELECT * FROM receipts WHERE key=?");
  const remember = db.query(
    "INSERT OR REPLACE INTO receipts (key,remote,journal,digest,verified) VALUES (?,?,?,?,?)",
  );
  const seen = new Set<string>();
  for (const file of jobs) {
    const { movement } = file;
    try {
      const key = movement.key + (file.source === "invoice" ? ":invoice:" : ":") + file.id;
      if (seen.has(key)) continue;
      seen.add(key);
      const item = journals.get(movement.key);
      if (!item) {
        if (apply) throw new Error("Missing receipt journal");
        report.planned++;
        continue;
      }
      verify(movement, item);
      const journal = String(item.journal.transaction_journal_id);
      const marker = "Mercury " + file.source + " " + file.id;
      const local = read.get(key);
      if (local && local.journal !== journal) throw new Error("Receipt journal changed");
      const onJournal = (a: Attachment) =>
        a.attributes.attachable_type === "TransactionJournal" &&
        String(a.attributes.attachable_id) === journal;
      const marked = attachments.filter((a) => a.attributes.notes === marker && onJournal(a));
      if (marked.length > 1) throw new Error("Ambiguous receipt");
      let remote = local?.remote ? attachments.find((a) => a.id === local.remote) : marked[0];
      if (local?.remote && !remote && !local.verified)
        remote = (await api.request<{ data: Attachment }>("/attachments/" + encodeURIComponent(local.remote)))
          .data;
      if ((local && !remote) || (remote && !onJournal(remote))) throw new Error("Missing or moved receipt");
      if (local?.verified && remote?.attributes.size && remote.attributes.hash === local.digest) {
        report.existing++;
        continue;
      }
      if (!apply && !remote && !attachments.some(onJournal)) {
        report.planned++;
        continue;
      }
      const bytes = await file.download();
      const safeName = filename(file.fileName, bytes);
      // Firefly exposes an MD5 checksum. Confirm actual file bytes separately.
      const digest = createHash("md5").update(bytes).digest("hex");
      if (local && local.digest !== digest) throw new Error("Changed source receipt");
      remote ??= attachments.find(
        (a) => onJournal(a) && a.attributes.hash === digest && a.attributes.size === bytes.length,
      );
      if (remote?.attributes.size) {
        if (
          remote.attributes.hash !== digest ||
          hash(await api.download(remote.id, maxBytes)) !== hash(bytes)
        )
          throw new Error("Different remote content");
        if (apply) remember.run(key, remote.id, journal, digest, 1);
        report.existing++;
        continue;
      }
      report.planned++;
      if (!apply) continue;
      if (!remote) {
        remember.run(key, null, journal, digest, 0);
        try {
          remote = (
            await api.request<{ data: Attachment }>("/attachments", {
              filename: safeName,
              title: safeName,
              notes: marker,
              attachable_type: "TransactionJournal",
              attachable_id: journal,
            })
          ).data;
        } catch (error) {
          if (
            error instanceof Throttled ||
            (error instanceof FireflyError && [400, 401, 403, 422].includes(error.status))
          )
            db.run("DELETE FROM receipts WHERE key=? AND remote IS NULL", [key]);
          throw error;
        }
      }
      if (
        !onJournal(remote) ||
        remote.attributes.notes !== marker ||
        remote.attributes.size !== 0 ||
        !/^[1-9]\d*$/.test(remote.id)
      )
        throw new Error("Unexpected attachment target");
      remember.run(key, remote.id, journal, digest, 0);
      await api.request("/attachments/" + remote.id + "/upload", bytes);
      const saved = (await api.request<{ data: Attachment }>("/attachments/" + remote.id)).data;
      if (
        !onJournal(saved) ||
        saved.attributes.size !== bytes.length ||
        saved.attributes.hash !== digest ||
        hash(await api.download(remote.id, maxBytes)) !== hash(bytes)
      )
        throw new Error("Receipt readback failed");
      remember.run(key, remote.id, journal, digest, 1);
      attachments.push(saved);
      report.uploaded++;
    } catch (error) {
      if (error instanceof Throttled) throw error;
      report.review++;
    }
  }
  return report;
}
