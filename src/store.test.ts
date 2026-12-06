// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as store from "./store";
import { parseCsv } from "./csv";
import { artists, originalRows, COLUMN } from "./data";
import { compareArtistNames } from "./sort";
import { UNRANKED, type Slot } from "./types";

// Two real artists from the roster, with their shipped baseline slots (which may
// be any tier or unranked — the tests derive expectations from the data).
const A = artists[0]!.name;
const ABASE = artists[0]!.baselineSlot;
const B = artists[1]!.name;
const BBASE = artists[1]!.baselineSlot;
const STORAGE_KEY = "artist-tier-list:v1";
const COLLAPSED_KEY = "artist-tier-list:collapsed";

// A slot guaranteed to differ from a given baseline (so setSlot marks a change).
const otherSlot = (base: Slot): Slot => (base === "S" ? "A" : "S");

beforeEach(() => {
  localStorage.clear();
  store.reset();
});

describe("store", () => {
  it("falls back to the baseline before any change", () => {
    expect(store.currentSlot(A)).toBe(ABASE);
    expect(store.isChanged()).toBe(false);
  });

  it("overrides a slot and marks the arrangement changed", () => {
    const target = otherSlot(ABASE);
    store.setSlot(A, target);
    expect(store.currentSlot(A)).toBe(target);
    expect(store.isChanged()).toBe(true);
    expect(localStorage.getItem(STORAGE_KEY)).toContain(A);
  });

  it("drops an override that returns to the baseline", () => {
    store.setSlot(A, otherSlot(ABASE));
    store.setSlot(A, ABASE); // back to baseline
    expect(store.isChanged()).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("reset clears overrides and storage", () => {
    store.setSlot(A, otherSlot(ABASE));
    store.reset();
    expect(store.isChanged()).toBe(false);
    expect(store.currentSlot(A)).toBe(ABASE);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("getChanges lists changed artists (name, baseline, current) in name order", () => {
    expect(store.getChanges()).toEqual([]); // nothing changed yet

    const aTarget = otherSlot(ABASE);
    const bTarget = otherSlot(BBASE);
    store.setSlot(A, aTarget);
    store.setSlot(B, bTarget);

    const changes = store.getChanges();
    expect(changes).toHaveLength(2);
    // Each entry carries the shipped baseline and the locally assigned slot.
    expect(changes).toContainEqual({ name: A, baseline: ABASE, current: aTarget });
    expect(changes).toContainEqual({ name: B, baseline: BBASE, current: bTarget });
    // Sorted by canonical name order.
    const names = changes.map((c) => c.name);
    expect(names).toEqual([...names].sort(compareArtistNames));
  });

  it("getChanges drops an artist returned to its baseline", () => {
    store.setSlot(A, otherSlot(ABASE));
    store.setSlot(A, ABASE);
    expect(store.getChanges()).toEqual([]);
  });

  it("toCSV updates only the Tier column, preserving other columns", () => {
    const target = otherSlot(ABASE); // always a ranked tier (S or A)
    store.setSlot(A, target);
    const rows = parseCsv(store.toCSV());

    expect(rows[0]).toEqual(["Artist", "Tier", "ImageURL", "ImageSource", "Tags"]);
    expect(rows.length).toBe(artists.length + 1); // header + full roster, no extra rows

    const rowA = rows.find((r) => r[0] === A)!;
    expect(rowA[1]).toBe(target);

    // The Tags column survives the export verbatim.
    const originalA = originalRows.find((r) => r[COLUMN.artist] === A)!;
    expect(rowA[COLUMN.tags]).toBe(originalA[COLUMN.tags] ?? "");

    // An untouched artist keeps its baseline tier (blank when unranked).
    const rowB = rows.find((r) => r[0] === B)!;
    expect(rowB[1]).toBe(BBASE === UNRANKED ? "" : BBASE);
  });

  it("round-trips a +/- tier through storage and back out to CSV", () => {
    // The variants are ordinary slot values: ASCII "-", stored and exported as
    // written, with no migration needed for the base tiers already saved.
    store.setSlot(A, "S-");
    expect(store.currentSlot(A)).toBe("S-");
    expect(localStorage.getItem(STORAGE_KEY)).toContain('"S-"');

    store.setSlot(B, "A+");
    const rows = parseCsv(store.toCSV());
    expect(rows.find((r) => r[COLUMN.artist] === A)![COLUMN.tier]).toBe("S-");
    expect(rows.find((r) => r[COLUMN.artist] === B)![COLUMN.tier]).toBe("A+");
  });

  it("exports the data rows sorted by artist name", () => {
    store.setSlot(A, otherSlot(ABASE));
    const names = parseCsv(store.toCSV())
      .slice(1)
      .map((r) => r[0] ?? "");
    expect(names).toEqual([...names].sort(compareArtistNames));
  });

  it("prunes saved assignments matching the current value on load", async () => {
    // Seed storage with one redundant assignment (== baseline) alongside a
    // genuine override, then re-import so the module's load() runs against it.
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        version: 1,
        assignments: { [A]: ABASE, [B]: otherSlot(BBASE) },
      }),
    );
    vi.resetModules();
    await import("./store");

    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)!) as {
      assignments: Record<string, Slot>;
    };
    expect(stored.assignments).not.toHaveProperty(A); // redundant entry pruned
    expect(stored.assignments[B]).toBe(otherSlot(BBASE)); // genuine override kept
  });

  it("clears storage on load when every saved assignment matches the current value", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ version: 1, assignments: { [A]: ABASE, [B]: BBASE } }),
    );
    vi.resetModules();
    await import("./store");

    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("leaves storage untouched on load when nothing is redundant", async () => {
    const payload = JSON.stringify({
      version: 1,
      assignments: { [A]: otherSlot(ABASE) },
    });
    localStorage.setItem(STORAGE_KEY, payload);
    vi.resetModules();
    await import("./store");

    // No stale entries → no rewrite. The single genuine override survives.
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)!) as {
      assignments: Record<string, Slot>;
    };
    expect(stored.assignments[A]).toBe(otherSlot(ABASE));
  });

  it("remembers the last-used scheme id", () => {
    store.saveSchemeId("C:weighted");
    expect(store.loadSchemeId()).toBe("C:weighted");
  });

  it("remembers the last picked artist name", () => {
    expect(store.loadPickedName()).toBeNull();
    store.savePickedName("Radiohead");
    expect(store.loadPickedName()).toBe("Radiohead");
  });

  it("remembers the 🎲 filter tag selection", () => {
    expect(store.loadFilterTags()).toEqual([]);
    store.saveFilterTags(["2000s", "emo"]);
    expect(store.loadFilterTags()).toEqual(["2000s", "emo"]);
  });

  it("clears the filter storage when the selection empties", () => {
    store.saveFilterTags(["emo"]);
    store.saveFilterTags([]);
    expect(localStorage.getItem("artist-tier-list:filters")).toBeNull();
  });

  it("defaults the filter mode to any and remembers all", () => {
    expect(store.loadFilterMode()).toBe("any");
    store.saveFilterMode("all");
    expect(store.loadFilterMode()).toBe("all");
    // "any" is the default, so storing it just clears the key.
    store.saveFilterMode("any");
    expect(localStorage.getItem("artist-tier-list:filter-mode")).toBeNull();
  });

  it("ignores an invalid stored filter mode", () => {
    localStorage.setItem("artist-tier-list:filter-mode", "most");
    expect(store.loadFilterMode()).toBe("any");
  });

  it("collapses F by default", () => {
    expect(store.loadCollapsed()).toEqual(new Set(["F"]));
  });

  it("remembers which blocks are collapsed, stored in board order", () => {
    store.saveCollapsed(new Set([UNRANKED, "S", "C"]));
    expect(store.loadCollapsed()).toEqual(new Set(["S", "C", UNRANKED]));
    expect(JSON.parse(localStorage.getItem(COLLAPSED_KEY)!)).toEqual(["S", "C", UNRANKED]);
  });

  it("remembers that every block is expanded", () => {
    // Removing the key would read back as the default, collapsing F again.
    store.saveCollapsed(new Set());
    expect(localStorage.getItem(COLLAPSED_KEY)).toBe("[]");
    expect(store.loadCollapsed()).toEqual(new Set());
  });

  it("clears the collapsed storage when the default is restored", () => {
    store.saveCollapsed(new Set(["S"]));
    store.saveCollapsed(new Set(["F"]));
    expect(localStorage.getItem(COLLAPSED_KEY)).toBeNull();
  });

  it("ignores corrupt or mistyped collapsed storage", () => {
    localStorage.setItem(COLLAPSED_KEY, "not json");
    expect(store.loadCollapsed()).toEqual(new Set(["F"]));
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify({ F: true }));
    expect(store.loadCollapsed()).toEqual(new Set(["F"]));
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify(["S", "Z", "B+", 5]));
    expect(store.loadCollapsed()).toEqual(new Set(["S"]));
  });

  it("ignores corrupt or mistyped filter storage", () => {
    localStorage.setItem("artist-tier-list:filters", "not json");
    expect(store.loadFilterTags()).toEqual([]);
    localStorage.setItem("artist-tier-list:filters", JSON.stringify({ emo: true }));
    expect(store.loadFilterTags()).toEqual([]);
    localStorage.setItem("artist-tier-list:filters", JSON.stringify(["emo", 5]));
    expect(store.loadFilterTags()).toEqual(["emo"]);
  });
});
