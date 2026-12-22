import { Database } from "bun:sqlite";
import { type Asset, Firefly } from "../shared/firefly";
import { Throttled } from "../shared/http";
import type { Inventory } from "./provider";
import type { Config } from "./config";

type Snapshot = { destination: string; sourceName: string; destinationName: string };
const fold = (name: string) => name.normalize("NFKC").trim().toLowerCase();
export async function syncNames(
  api: Firefly,
  db: Database,
  inventory: Inventory,
  config: Config,
  apply: boolean,
) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS names (source TEXT PRIMARY KEY, destination TEXT, sourceName TEXT, destinationName TEXT)",
  );
  const read = db.query<Snapshot, [string]>("SELECT * FROM names WHERE source=?");
  const save = db.query("INSERT OR REPLACE INTO names VALUES (?,?,?,?)");
  const assets = await api.list<Asset>("/accounts?type=asset");
  const report = { baseline: 0, planned: 0, renamed: 0, review: 0 };
  const sources = [
    ...inventory.accounts.map((a) => ({ ...a, target: config.accounts[a.id] })),
    ...inventory.cards.map((c) => ({ ...c, target: config.cards[c.id]?.fireflyId })),
  ];
  for (const source of sources) {
    if (!source.target) continue;
    const asset = assets.find((a) => a.id === source.target);
    const name = source.name.trim(),
      old = read.get(source.id);
    if (
      !asset?.attributes.active ||
      asset.attributes.type !== "asset" ||
      asset.attributes.currency_code !== "USD" ||
      !name ||
      name.length > 255 ||
      /[\x00-\x1f]/.test(name) ||
      (old && old.destination !== asset.id)
    ) {
      report.review++;
      continue;
    }
    const current = asset.attributes.name;
    // Record the first observed pair. A customized Firefly display name is
    // intentional until the provider actually changes its name.
    if (!old || name === current) {
      if (!old) report.baseline++;
      if (apply && (!old || name !== old.sourceName || current !== old.destinationName))
        save.run(source.id, asset.id, name, current);
      continue;
    }
    if (name === old.sourceName) continue;
    if (
      old.destinationName !== current ||
      assets.some((a) => a.id !== asset.id && fold(a.attributes.name) === fold(name)) ||
      sources.some((s) => s.id !== source.id && fold(s.name) === fold(name))
    ) {
      report.review++;
      continue;
    }
    report.planned++;
    if (!apply) continue;
    try {
      const path = "/accounts/" + asset.id;
      const live = (await api.request<{ data: Asset }>(path)).data;
      if (
        live.id !== asset.id ||
        live.attributes.name !== current ||
        !live.attributes.active ||
        live.attributes.type !== "asset" ||
        live.attributes.currency_code !== "USD"
      )
        throw new Error("Concurrent account edit");
      await api.request(path, { name }, "PUT");
      const saved = (await api.request<{ data: Asset }>(path)).data;
      if (saved.id !== asset.id || saved.attributes.name !== name) throw new Error("Unconfirmed rename");
      save.run(source.id, asset.id, name, name);
      asset.attributes.name = name;
      report.renamed++;
    } catch (error) {
      if (error instanceof Throttled) throw error;
      report.review++;
    }
  }
  return report;
}
