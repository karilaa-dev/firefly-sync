import { expect, test } from "bun:test";
import { Firefly, type Group } from "./firefly";

function part(id: string, ...ids: string[]): Group {
  return {
    id,
    attributes: {
      transactions: ids.map((transaction_journal_id) => ({
        transaction_journal_id,
        date: "2026-01-02",
        type: "withdrawal",
        currency_code: "USD",
        amount: "1.00",
      })),
    },
  };
}

function fixture(pages: unknown[][], total: number) {
  const api = new Firefly("https://example.invalid", "fixture", undefined, false);
  api.request = async <T>(path: string): Promise<T> => {
    const page = Number(new URL(path, api.base).searchParams.get("page"));
    return structuredClone({
      data: pages[page - 1],
      meta: { pagination: { current_page: page, total_pages: pages.length, total } },
    }) as T;
  };
  return api;
}

test("Firefly counts journals even when several are grouped on the same page", async () => {
  const rows = [part("1", "41", "42"), part("2", "43")];
  expect(await fixture([rows], 3).list("/transactions")).toEqual(rows);
  await expect(fixture([rows], 4).list("/transactions")).rejects.toThrow("Incomplete");
});

test("transaction groups spanning pages are combined without losing lines", async () => {
  const api = fixture(
    [
      [part("1", "41"), part("2", "42")],
      [part("2", "43", "44"), part("3", "45")],
    ],
    5,
  );
  const groups = await api.list<Group>("/transactions?type=withdrawal");
  expect(groups).toEqual([part("1", "41"), part("2", "42", "43", "44"), part("3", "45")]);
});

test("duplicate journal identities and repeated non-transaction resources still fail", async () => {
  for (const group of ["1", "2"]) {
    await expect(fixture([[part("1", "41")], [part(group, "41")]], 2).list("/transactions")).rejects.toThrow(
      "repeated Firefly journal",
    );
  }
  await expect(fixture([[{ id: "1" }], [{ id: "1" }]], 2).list("/accounts")).rejects.toThrow(
    "Duplicate Firefly",
  );
  await expect(fixture([[part("1")]], 0).list("/transactions")).rejects.toThrow(
    "Invalid Firefly transaction group",
  );
});
