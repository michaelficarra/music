// The static baseline: the artist roster, images, and shipped tier assignments,
// read from data/artists.csv embedded at build time.

import csvText from "../data/artists.csv?raw";
import { isOnMap } from "./cloud-layout";
import { parseCsv } from "./csv";
import { compareArtistNames } from "./sort";
import { broadTags, isSoundTag, withDerivedTags } from "./tag-registry";
import { UNRANKED, isTier, type Artist, type Slot } from "./types";

/** Column order in data/artists.csv (see ARCHITECTURE §3). */
export const COLUMN = {
  artist: 0,
  tier: 1,
  imageURL: 2,
  imageSource: 3,
  tags: 4,
} as const;

const rows = parseCsv(csvText);

/**
 * The original parsed rows (including the header), kept verbatim so that the
 * clipboard "Save" can update only the Tier column while preserving row order
 * and every other column.
 */
export const originalRows: readonly (readonly string[])[] = rows;

const bodyRows = rows.slice(1).filter((r) => (r[COLUMN.artist] ?? "").length > 0);

const tagged = bodyRows.map((r) => {
  const tierRaw = (r[COLUMN.tier] ?? "").trim();
  const baselineSlot: Slot = isTier(tierRaw) ? tierRaw : UNRANKED;
  // Semicolon-delimited in the CSV; blank (e.g. a freshly added artist) → [].
  const ownTags = (r[COLUMN.tags] ?? "")
    .split(";")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  return {
    name: r[COLUMN.artist] ?? "",
    baselineSlot,
    imageURL: r[COLUMN.imageURL] ?? "",
    imageSource: r[COLUMN.imageSource] ?? "",
    ownTags,
    // The row lists only the most specific tags; the rest are derived from those
    // via data/tags.csv (see tag-registry.ts).
    tags: withDerivedTags(ownTags),
  };
});

/**
 * The tags too broad to describe this roster — `rock`, `pop`, `North America`.
 *
 * A second pass, because breadth is a property of the collection as a whole
 * rather than of any one row: it depends on how often a tag was *stated* across
 * everyone who carries it (tag-registry.ts). Exported for measurement — the
 * threshold is meant to be re-checked against the roster after a retag
 * (ARCHITECTURE §3b) — not because anything renders it.
 */
export const broadTagSet: ReadonlySet<string> = broadTags(tagged);

/** The artist roster, in CSV order. */
export const artists: readonly Artist[] = tagged.map((artist) => {
  const specificTags = artist.tags.filter((tag) => !broadTagSet.has(tag));
  return {
    ...artist,
    specificTags,
    // The ☁️ map's set: the specific tags that describe the music rather than
    // the artist's origins or dates. Narrowed from `specificTags` rather than
    // from `tags`, so the breadth rule still applies — a genre on a fifth of
    // the roster fails to distinguish whatever else is dropped alongside it.
    soundTags: specificTags.filter((tag) => isSoundTag(tag)),
  };
});

/** Baseline slot for each artist, keyed by name. */
export const baselineByName: ReadonlyMap<string, Slot> = new Map(
  artists.map((a) => [a.name, a.baselineSlot]),
);

/**
 * Every distinct tag in the roster, for the 🎲 filter panel. Sorted with the
 * same case-insensitive compare as artist names, so mixed-case tags (proper
 * nouns, acronyms) interleave naturally instead of grouping by capitalisation.
 */
export const allTags: readonly string[] = [...new Set(artists.flatMap((a) => a.tags))].sort(
  compareArtistNames,
);

/** The artists the ☁️ map draws, in CSV order: the roster minus the F tier
    (`isOnMap`). */
export const mapArtists: readonly Artist[] = artists.filter(isOnMap);

/**
 * Every distinct tag that *places* an artist on the ☁️ map — the union of the
 * map's artists' `soundTags` — for the map's 🔍 search.
 *
 * A strict subset of `allTags`, and deliberately so: the map is a picture of how
 * the collection sounds, so a region, decade or notable aspect groups nobody on
 * it and a too-broad genre groups everybody. Offering `Sweden` as something to
 * search for would promise a neighbourhood the map does not draw (ARCHITECTURE
 * §7a). For the same reason a genre only the F tier carries is left out: it
 * would spotlight nobody. Sorted like its neighbour above.
 */
export const allSoundTags: readonly string[] = [
  ...new Set(mapArtists.flatMap((a) => a.soundTags)),
].sort(compareArtistNames);
