// Renders the tier board — one block per rank (S…F), each holding its +/bare/-
// lanes, plus the unranked pool — wires drag-and-drop via SortableJS, and lets
// each block's heading collapse it to a single line of cards.

import Sortable from "sortablejs";
import { artists } from "./data";
import * as store from "./store";
import { matchesTags, type FilterMode } from "./filter";
import { compareArtistNames } from "./sort";
import { artistTooltip, createThumb } from "./thumb";
import {
  ALL,
  BASE_TIERS,
  TIERS,
  UNRANKED,
  baseTier,
  blockOf,
  type Artist,
  type BaseTier,
  type BlockKey,
  type Cutoff,
  type Slot,
} from "./types";

/**
 * The icon on a collapsed block's expand button: three stacked chevrons
 * pointing down. Drawn rather than typed, so its size and weight don't depend
 * on which font happens to carry an arrow glyph. Hidden from assistive
 * technology, since the button's own label names it.
 */
const EXPAND_ICON =
  '<svg viewBox="0 0 24 32" aria-hidden="true" fill="none" stroke="currentColor" ' +
  'stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M5 5l7 6 7-6M5 14l7 6 7-6M5 23l7 6 7-6"/></svg>';

/** A single tier change, reported to `onChange` so the page can offer an undo. */
export interface MoveRecord {
  name: string;
  from: Slot;
  to: Slot;
}

export interface Board {
  /** Re-place every card according to the store (used after Reset). */
  rerender(): void;
  /**
   * Programmatically move an artist's card to a slot (DOM + store + counts),
   * exactly as a drag would. Used by the undo affordance; it reports no
   * `MoveRecord` of its own, so undoing never offers an undo-of-the-undo.
   */
  move(name: string, slot: Slot): void;
  /**
   * Reveal a picked artist's card large and centred, then animate it back into
   * its place in the grid (FLIP). Honours `prefers-reduced-motion`.
   */
  present(name: string): void;
  /**
   * Draw a divider line just below the last row `cutoff` reaches, to mark the
   * picker's eligible range (e.g. "D+" → between D- and E+, since a cutoff takes
   * a whole rank). "F+ (all ranked)" (the F cutoff) and UNRANKED ("unranked
   * only") both draw the line at the F/unranked boundary — for "F+ (all ranked)"
   * the eligible ranked tiers sit above it, for "unranked only" the eligible
   * unranked pool sits below it. "unrestricted" (the whole roster) draws no line
   * at all.
   */
  setCutoff(cutoff: Cutoff): void;
  /**
   * Dim every card whose artist does not match `selected` under `mode` — all of
   * the tags, or at least one (an empty selection dims nothing). Purely visual —
   * the matching restriction on 🎲 itself is applied by main.ts when it builds
   * the picker's slot map.
   */
  setTagFilter(selected: ReadonlySet<string>, mode: FilterMode): void;
}

// Insert `card` into `list` so the list stays in canonical artist-name order.
// Within-tier position carries no meaning (PRD §5), so every list is kept
// alphabetical for a predictable layout that survives drags, edits, and reloads.
function insertCardSorted(list: HTMLElement, card: HTMLElement): void {
  const name = card.dataset.artist ?? "";
  // Snapshot the children: we may move `card` (which is itself a child after a drag).
  for (const sibling of Array.from(list.children) as HTMLElement[]) {
    if (sibling === card) continue;
    if (compareArtistNames(name, sibling.dataset.artist ?? "") < 0) {
      list.insertBefore(card, sibling);
      return;
    }
  }
  list.appendChild(card);
}

function createCard(artist: Artist): HTMLElement {
  const card = document.createElement("div");
  card.className = "card";
  card.dataset.artist = artist.name;
  card.title = artistTooltip(artist); // hover reveals the name + tags

  const label = document.createElement("span");
  label.className = "name";
  label.textContent = artist.name;

  card.append(createThumb(artist), label);
  return card;
}

/**
 * Build the board into `container`. `onChange` is invoked after any drag or edit
 * that may have altered tier membership (so the page can refresh Reset/Save/🎲).
 * When the change actually relocated an artist between slots, the move is passed
 * so the page can offer an undo; a no-op (e.g. a within-tier reorder) passes none.
 */
export function createBoard(container: HTMLElement, onChange: (move?: MoveRecord) => void): Board {
  const cardsByName = new Map<string, HTMLElement>();
  // One drop list per tier: a rank's three lanes are separate lists inside one
  // block, so a card still knows exactly which row it is in.
  const lists = new Map<Slot, HTMLElement>();
  // The blocks the board is actually built from — one per rank, plus the
  // unranked pool — each holding a single heading and the lanes beneath it.
  const blocks = new Map<BlockKey, HTMLElement>();
  const headings = new Map<BlockKey, HTMLButtonElement>();
  const counts = new Map<BlockKey, HTMLElement>();
  const lanesByBlock = new Map<BlockKey, Slot[]>();
  // Each list's SortableJS instance, kept so collapsing a block can disable its lanes.
  const sortables = new Map<Slot, Sortable>();

  // The blocks currently collapsed to a single line, as last saved (F by default).
  const collapsed = store.loadCollapsed();

  // In-flight pick presentation (the real card, its flying clone, and timers).
  let activeCard: HTMLElement | null = null;
  let presenter: HTMLElement | null = null;
  let presentAnim: Animation | null = null;
  let settleTimer: number | undefined;
  // Fires partway through the fly-back to release the dim spotlight as the card
  // starts heading home, rather than waiting for the landing (see present()).
  let dimTimer: number | undefined;

  // The card wearing the persistent "last picked" glow, kept until the next pick.
  let lastPickedCard: HTMLElement | null = null;

  // Click-to-edit tier popup state.
  let editorCard: HTMLElement | null = null;
  let justDragged = false; // suppresses the click that fires right after a drag

  // Divider marking the picker cutoff; reparented between rows by setCutoff().
  // Two small labels sit on top of the line, centred side by side — "eligible"
  // then "ineligible" — each painted over the line; setCutoff() fills their arrows.
  const cutoffEl = document.createElement("div");
  cutoffEl.className = "cutoff";
  cutoffEl.setAttribute("aria-hidden", "true");

  const cutoffLine = document.createElement("div");
  cutoffLine.className = "cutoff-line";
  const cutoffEligible = document.createElement("div");
  cutoffEligible.className = "cutoff-label";
  const cutoffIneligible = document.createElement("div");
  cutoffIneligible.className = "cutoff-label";

  cutoffEl.append(cutoffLine, cutoffEligible, cutoffIneligible);

  /**
   * Build one block: a single heading on the left, and `lanes` stacked to its
   * right — one drop list per lane, in the order given (best first). The heading
   * is a button that collapses and expands the block (`setCollapsed`), and an
   * expand button on the right, shown only while collapsed, expands it too.
   *
   * A rank is one block rather than three rows because its `+`, bare and `-`
   * lanes are one rank refined, not three separate ranks: the letter and the
   * count belong to the rank, and the lanes below the letter say which third of
   * it a card sits in by their position (PRD §3).
   */
  function addBlock(key: BlockKey, label: string, lanes: readonly Slot[], title?: string): void {
    const row = document.createElement("div");
    row.className = "tier-row";
    // The rank behind the block, which is what the stylesheet paints. Absent on
    // the unranked block, which wears no tier colour.
    if (key !== UNRANKED) row.dataset.base = key;
    blocks.set(key, row);
    lanesByBlock.set(key, [...lanes]);

    const laneColumnId = `tier-lanes-${key}`;
    const heading = document.createElement("button");
    heading.type = "button";
    heading.className = "tier-label";
    heading.setAttribute("aria-controls", laneColumnId);
    if (title !== undefined) heading.title = title;
    heading.addEventListener("click", () => setCollapsed(key, !collapsed.has(key)));
    headings.set(key, heading);

    const letter = document.createElement("span");
    letter.className = "tier-letter";
    letter.textContent = label;

    // Live count of cards across the whole rank, kept small so three digits
    // still fit the narrow label column.
    const count = document.createElement("span");
    count.className = "tier-count";
    counts.set(key, count);

    heading.append(letter, count);

    const laneColumn = document.createElement("div");
    laneColumn.className = "tier-lanes";
    laneColumn.id = laneColumnId;
    for (const slot of lanes) {
      const list = document.createElement("div");
      list.className = "tier-list";
      list.dataset.slot = slot;
      lists.set(slot, list);
      laneColumn.appendChild(list);
    }

    // The sign that a block is collapsed, and a second way to open it (the
    // stylesheet hides it while expanded).
    const expandButton = document.createElement("button");
    expandButton.type = "button";
    expandButton.className = "tier-expand";
    expandButton.innerHTML = EXPAND_ICON;
    expandButton.setAttribute("aria-label", `Expand ${blockName(key)}`);
    expandButton.setAttribute("aria-controls", laneColumnId);
    expandButton.addEventListener("click", () => {
      // The button vanishes as the block opens, so hand keyboard focus to the
      // heading rather than letting it drop back to the page.
      const hadFocus = document.activeElement === expandButton;
      setCollapsed(key, false);
      if (hadFocus) heading.focus();
    });

    row.append(heading, laneColumn, expandButton);
    container.appendChild(row);
  }

  function placeCards(): void {
    for (const artist of artists) {
      const slot = store.currentSlot(artist.name);
      const list = lists.get(slot) ?? lists.get(UNRANKED);
      const card = cardsByName.get(artist.name);
      if (list && card) {
        insertCardSorted(list, card);
        markMoved(artist.name);
      }
    }
    updateCounts();
  }

  // Flag a card whose current tier differs from its shipped baseline, so unsaved
  // moves are visually distinct.
  function markMoved(name: string): void {
    cardsByName.get(name)?.classList.toggle("moved", store.isMoved(name));
  }

  // Move the persistent blue glow to `name`'s card, removing it from the previous
  // pick. Unlike the transient `.picked` highlight (which drives the fly + dim
  // spotlight and clears after a moment), this stays until the next roll.
  function setLastPicked(name: string): void {
    lastPickedCard?.classList.remove("last-picked");
    lastPickedCard = cardsByName.get(name) ?? null;
    lastPickedCard?.classList.add("last-picked");
  }

  // Refresh each block's counter: a rank's tally is its three lanes together,
  // since the heading names the rank rather than any one of its rows. The
  // heading's accessible name carries the count too, read as words rather than
  // the letter and digits run together ("B25").
  function updateCounts(): void {
    for (const [key, count] of counts) {
      const held = (lanesByBlock.get(key) ?? []).reduce(
        (sum, slot) => sum + (lists.get(slot)?.childElementCount ?? 0),
        0,
      );
      count.textContent = String(held);
      headings
        .get(key)
        ?.setAttribute(
          "aria-label",
          `${blockName(key)}, ${held} ${held === 1 ? "artist" : "artists"}`,
        );
    }
  }

  /** How a block is named to assistive technology: its rank's letter, or "Unranked". */
  function blockName(key: BlockKey): string {
    return key === UNRANKED ? "Unranked" : key;
  }

  /**
   * Collapse or expand a block (PRD §3). Collapsed, the stylesheet runs its
   * lanes together into one line that scrolls sideways, and that line is a
   * preview only: each lane's Sortable is disabled, which both stops its cards
   * being dragged out and stops SortableJS inserting a dragged card into it.
   * Drops onto the block are caught by the drop-target tracking below instead.
   * `persist` is false only for the initial pass that applies the saved state.
   */
  function setCollapsed(key: BlockKey, value: boolean, persist = true): void {
    if (value) collapsed.add(key);
    else collapsed.delete(key);
    blocks.get(key)?.classList.toggle("collapsed", value);
    headings.get(key)?.setAttribute("aria-expanded", String(!value));
    for (const slot of lanesByBlock.get(key) ?? []) sortables.get(slot)?.option("disabled", value);
    if (persist) store.saveCollapsed(collapsed);
  }

  /** Whether the artist's card sits in a collapsed block, where it is a preview only. */
  function isCollapsedArtist(name: string): boolean {
    return collapsed.has(blockOf(store.currentSlot(name)));
  }

  // Build blocks: one per rank, each holding its +, bare and - lanes (F holds
  // only its single row), then the always-visible unranked pool.
  container.innerHTML = "";
  for (const rank of BASE_TIERS) {
    addBlock(
      rank,
      rank,
      TIERS.filter((tier) => baseTier(tier) === rank),
    );
  }
  addBlock(UNRANKED, "?", [UNRANKED], "Unranked — artists not sorted into a tier");

  for (const artist of artists) cardsByName.set(artist.name, createCard(artist));
  placeCards();

  // Re-apply the persisted glow so the last pick stays marked across reloads.
  const persistedPick = store.loadPickedName();
  if (persistedPick !== null) setLastPicked(persistedPick);

  // --- Dropping onto a collapsed block. Its lanes are disabled, so SortableJS
  // never moves the dragged card into it; instead, while a drag is in flight,
  // the pointer is hit-tested against each collapsed block, and the one beneath
  // it is marked as the drop target for onEnd to land the card in. Coordinates
  // rather than event targets, because a touch pointer stays captured by the
  // card it started on, and the dragged clone sits under the pointer.
  let dropTarget: BlockKey | undefined;
  let pointer: { x: number; y: number } | undefined;

  function collapsedBlockAt(x: number, y: number): BlockKey | undefined {
    for (const key of collapsed) {
      const rect = blocks.get(key)?.getBoundingClientRect();
      if (rect && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom) return key;
    }
    return undefined;
  }

  // Move the .drop-target highlight to whichever collapsed block is now under
  // the pointer (or clear it, once tracking has forgotten the pointer).
  function updateDropTarget(): void {
    const next = pointer === undefined ? undefined : collapsedBlockAt(pointer.x, pointer.y);
    if (next === dropTarget) return;
    if (dropTarget !== undefined) blocks.get(dropTarget)?.classList.remove("drop-target");
    if (next !== undefined) blocks.get(next)?.classList.add("drop-target");
    dropTarget = next;
  }

  function trackPointer(event: PointerEvent): void {
    pointer = { x: event.clientX, y: event.clientY };
    updateDropTarget();
  }

  function startDropTracking(): void {
    document.addEventListener("pointermove", trackPointer);
    // Auto-scroll slides the blocks under a pointer that is holding still.
    window.addEventListener("scroll", updateDropTarget, { passive: true });
  }

  /** Stop tracking, returning the collapsed block the drag ended over, if any. */
  function stopDropTracking(): BlockKey | undefined {
    document.removeEventListener("pointermove", trackPointer);
    window.removeEventListener("scroll", updateDropTarget);
    const target = dropTarget;
    pointer = undefined;
    updateDropTarget();
    return target;
  }

  // One Sortable per list, all sharing a group so cards drag between any list.
  const options: Sortable.Options = {
    group: "artists",
    animation: 150,
    // Auto-scroll the page while dragging near a viewport edge, so a card can be
    // dragged between distant tiers on a tall board without first scrolling.
    // `forceFallback` is essential: in native HTML5 drag mode SortableJS leaves
    // window scrolling to the browser (which Chrome doesn't do for the page body),
    // so auto-scroll silently no-ops on desktop. Forcing the pointer-based fallback
    // routes auto-scroll through the plugin's own scroller, which scrolls the window
    // — and matches the path touch input already uses. bubbleScroll lets that target
    // the window rather than only a nested scroll container.
    forceFallback: true,
    scroll: true,
    scrollSensitivity: 80,
    scrollSpeed: 12,
    bubbleScroll: true,
    onStart: () => {
      closeEditor();
      startDropTracking();
    },
    // Keep the dragged card at its canonical (alphabetical) position in the list it
    // is over, instead of following the pointer's x, so the live drop preview shows
    // the real landing slot (the board is always sorted — PRD §5).
    //
    // Split across onMove + onChange so the card is sorted the instant it enters a
    // tier, not only after it's nudged around inside one:
    //  - onMove blocks SortableJS's pointer-based reordering *within* a list
    //    (return false), but leaves *cross-list entry* to SortableJS (return
    //    undefined) — cancelling entry would corrupt its drop bookkeeping so onEnd
    //    would read the wrong tier.
    //  - onChange fires right after SortableJS inserts the card into a list (at the
    //    pointer); we then re-seat it at its sorted slot. Intra-list moves are
    //    blocked above, so they never reach onChange — no fight with the pointer.
    onMove: (evt) => (evt.dragged.parentNode === evt.to ? false : undefined),
    onChange: (evt) => insertCardSorted(evt.to, evt.item),
    onEnd: (evt) => {
      justDragged = true;
      window.setTimeout(() => {
        justDragged = false;
      }, 0);
      const name = evt.item.dataset.artist;
      const from = (evt.from as HTMLElement).dataset.slot;
      // A drop onto a collapsed block lands in the block's key, which is also its
      // bare row (or the unranked pool). Otherwise the card stays in the list
      // SortableJS left it in, which is the one the pointer last entered.
      const to = stopDropTracking() ?? (evt.to as HTMLElement).dataset.slot;
      if (name !== undefined && to !== undefined) {
        store.setSlot(name, to as Slot);
        // SortableJS dropped the card wherever the pointer released; re-seat it
        // into the list's canonical name order (drop position is meaningless).
        const list = lists.get(to as Slot);
        if (list) insertCardSorted(list, evt.item);
        markMoved(name);
        updateCounts();
        // Only a cross-slot drop is a real change worth offering to undo; a
        // within-tier reorder leaves membership untouched.
        onChange(from !== to ? { name, from: from as Slot, to: to as Slot } : undefined);
      }
    },
  };
  for (const [slot, list] of lists) sortables.set(slot, new Sortable(list, options));

  // Apply the saved collapsed state, now that there are Sortables to disable.
  for (const key of blocks.keys()) setCollapsed(key, collapsed.has(key), false);

  // --- Click-to-edit: a small tier-selection popup shown when a card is clicked.
  // Appended to <body> (not a tier row) so the rows' overflow:hidden can't clip it.
  const editorEl = document.createElement("div");
  editorEl.className = "tier-editor";
  editorEl.hidden = true;

  const editorSelect = document.createElement("select");
  editorSelect.className = "tier-editor-select";
  editorSelect.setAttribute("aria-label", "Set tier");
  for (const tier of TIERS) {
    const option = document.createElement("option");
    option.value = tier;
    option.textContent = tier;
    editorSelect.appendChild(option);
  }
  const unrankedOption = document.createElement("option");
  unrankedOption.value = UNRANKED; // shown as "?" among the ranked tier symbols
  unrankedOption.textContent = "?";
  editorSelect.appendChild(unrankedOption);

  const saveButton = document.createElement("button");
  saveButton.type = "button";
  saveButton.textContent = "Save";
  const cancelButton = document.createElement("button");
  cancelButton.type = "button";
  cancelButton.textContent = "Cancel";

  // Stack vertically: dropdown, then Save, then Cancel.
  editorEl.append(editorSelect, saveButton, cancelButton);
  document.body.appendChild(editorEl);

  function openEditor(card: HTMLElement): void {
    const name = card.dataset.artist;
    if (name === undefined) return;
    if (editorCard && editorCard !== card) editorCard.classList.remove("editing");
    editorCard = card;
    card.classList.add("editing"); // dim the card beneath the form
    const slot = store.currentSlot(name);
    editorSelect.value = slot; // option values are the Slot strings (incl. UNRANKED)

    editorEl.hidden = false;
    // Centre the form over the card (clamped to the viewport), then convert to
    // document coordinates so the absolutely-positioned form scrolls with the card.
    const rect = card.getBoundingClientRect();
    const ew = editorEl.offsetWidth;
    const eh = editorEl.offsetHeight;
    const left = rect.left + rect.width / 2 - ew / 2;
    const top = rect.top + rect.height / 2 - eh / 2;
    const clampedLeft = Math.max(8, Math.min(left, window.innerWidth - ew - 8));
    const clampedTop = Math.max(8, Math.min(top, window.innerHeight - eh - 8));
    editorEl.style.left = `${clampedLeft + window.scrollX}px`;
    editorEl.style.top = `${clampedTop + window.scrollY}px`;
    editorSelect.focus();
  }

  function closeEditor(): void {
    editorEl.hidden = true;
    if (editorCard) {
      editorCard.classList.remove("editing");
      editorCard = null;
    }
  }

  function saveEditor(): void {
    if (!editorCard) return;
    const name = editorCard.dataset.artist;
    if (name !== undefined) {
      const from = store.currentSlot(name);
      const slot: Slot = editorSelect.value as Slot;
      store.setSlot(name, slot);
      const list = lists.get(slot);
      if (list) insertCardSorted(list, editorCard);
      markMoved(name);
      updateCounts();
      onChange(from !== slot ? { name, from, to: slot } : undefined);
    }
    closeEditor();
  }

  editorSelect.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      saveEditor();
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeEditor();
    }
  });
  saveButton.addEventListener("click", saveEditor);
  cancelButton.addEventListener("click", closeEditor);

  // One document-level handler: clicking a card opens (or moves) the editor to
  // it; clicks inside the editor are left to its own controls; any other click —
  // including one on a collapsed block's preview card — closes the editor.
  document.addEventListener("click", (event) => {
    if (justDragged) return;
    const target = event.target as HTMLElement;
    if (editorEl.contains(target)) return;
    const card = target.closest<HTMLElement>(".card");
    if (card && container.contains(card) && !isCollapsedArtist(card.dataset.artist ?? "")) {
      openEditor(card);
    } else {
      closeEditor();
    }
  });

  // Tear down any in-progress presentation, restoring the real card.
  function clearPresentation(): void {
    if (settleTimer !== undefined) window.clearTimeout(settleTimer);
    settleTimer = undefined;
    if (dimTimer !== undefined) window.clearTimeout(dimTimer);
    dimTimer = undefined;
    if (presentAnim) {
      presentAnim.cancel();
      presentAnim = null;
    }
    if (presenter) {
      presenter.remove();
      presenter = null;
    }
    if (activeCard) {
      activeCard.classList.remove("presenting");
      activeCard.classList.remove("picked");
      activeCard = null;
    }
  }

  return {
    rerender(): void {
      placeCards();
    },
    move(name: string, slot: Slot): void {
      const card = cardsByName.get(name);
      if (!card) return;
      store.setSlot(name, slot);
      const list = lists.get(slot);
      if (list) insertCardSorted(list, card);
      markMoved(name);
      updateCounts();
      onChange(); // no MoveRecord: undoing a move shouldn't offer to undo the undo
    },
    present(name: string): void {
      const card = cardsByName.get(name);
      if (!card) return;
      clearPresentation();

      // Drop the previous pick's glow the instant the roll begins, rather than
      // letting it linger through the fly animation until the new glow settles
      // on the chosen card at the end.
      lastPickedCard?.classList.remove("last-picked");
      lastPickedCard = null;

      // Reveal a pick in place: a collapsed block is opened (and kept open), so
      // the card flies home to its real slot and wears its glow in full view.
      const block = blockOf(store.currentSlot(name));
      if (collapsed.has(block)) setCollapsed(block, false);

      // Bring the card into view so its final (landing) position is on-screen.
      card.scrollIntoView({ behavior: "auto", block: "center", inline: "center" });
      activeCard = card;
      card.classList.add("picked"); // engages the outline + the dim spotlight

      // Reduced motion: skip the fly; just hold the highlight, then release. The
      // card never leaves its slot, so the glow can settle on it right away.
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        setLastPicked(name);
        settleTimer = window.setTimeout(clearPresentation, 2500);
        return;
      }

      const rect = card.getBoundingClientRect();

      // A fixed-position clone occupying the card's final slot (FLIP "Last").
      const clone = card.cloneNode(true) as HTMLElement;
      clone.classList.add("pick-presenter");
      clone.classList.remove("picked");
      clone.classList.remove("last-picked"); // glow shows on the settled card, not the flying clone
      Object.assign(clone.style, {
        position: "fixed",
        margin: "0",
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      });
      document.body.appendChild(clone);
      presenter = clone;
      // Leave the real card in its slot but show it as a neutral placeholder (its
      // artwork rides along on the flying clone), so the grid keeps its shape and
      // the slot the card will return to stays visible.
      card.classList.add("presenting");

      // FLIP "Invert": the transform that maps the final slot to a large, centred state.
      const scale = Math.min(6, Math.max(2.5, (0.5 * window.innerHeight) / rect.height));
      const dx = window.innerWidth / 2 - (rect.left + rect.width / 2);
      const dy = window.innerHeight / 2 - (rect.top + rect.height / 2);
      const big = `translate(${dx}px, ${dy}px) scale(${scale})`;
      const enter = `translate(${dx}px, ${dy}px) scale(${scale * 0.85})`;

      const duration = 2400;
      const holdEnd = 0.65; // offset at which the clone stops holding and flies home

      presentAnim = clone.animate(
        [
          { transform: enter, opacity: 0, offset: 0, easing: "ease-out" },
          { transform: big, opacity: 1, offset: 0.08 }, // pop in, large + centred
          { transform: big, opacity: 1, offset: holdEnd, easing: "cubic-bezier(0.4, 0, 0.2, 1)" }, // hold longer
          { transform: "none", opacity: 1, offset: 1 }, // fly back into place
        ],
        { duration, fill: "both" },
      );

      // Release the dim spotlight the moment the clone leaves centre and starts
      // flying home, so the board brightens back as the card travels rather than
      // snapping back only once it has landed and the glow is applied.
      dimTimer = window.setTimeout(() => {
        activeCard?.classList.remove("picked");
        dimTimer = undefined;
      }, duration * holdEnd);

      presentAnim.finished
        .then(() => {
          // Reveal the real card where the clone landed (swapping the placeholder
          // back to its artwork) and settle the persistent glow onto it; the dim
          // is already lifting from when the card began its flight home, and
          // clearPresentation tidies up the leftover state shortly after.
          if (activeCard) {
            setLastPicked(name);
            activeCard.classList.remove("presenting");
          }
          if (presenter) {
            presenter.remove();
            presenter = null;
          }
          presentAnim = null;
          settleTimer = window.setTimeout(clearPresentation, 900);
        })
        .catch(() => {
          /* cancelled by a newer pick — that call already cleaned up */
        });
    },
    setCutoff(cutoff: Cutoff): void {
      cutoffEl.remove();
      // "unrestricted" makes the whole board eligible, so there is no eligible/
      // ineligible boundary to draw — leave the divider detached (no line, no arrows).
      if (cutoff === ALL) return;
      // The line always sits just below its anchor block, which is the whole
      // point of a cutoff naming a rank: it can only ever fall between two
      // ranks, never between a rank's own lanes (e.g. "D+" → below the D block,
      // between D- and E+). "F+ (all ranked)" (the F cutoff) and "unranked only"
      // both anchor on the F block, drawing the line at the F/unranked boundary
      // — for "F+ (all ranked)" every ranked tier above is eligible; for
      // "unranked only" the unranked pool below is.
      const anchor: BaseTier = cutoff === UNRANKED ? BASE_TIERS[BASE_TIERS.length - 1]! : cutoff;
      blocks.get(anchor)?.after(cutoffEl);
      // "eligible"/"ineligible" stay put (left/right); the arrows point at each
      // region's side of the line. Normally the eligible pool is above and the
      // ineligible below, but "unranked only" inverts that — so the arrows flip.
      const swap = cutoff === UNRANKED;
      const eligibleArrow = swap ? "↓" : "↑";
      const ineligibleArrow = swap ? "↑" : "↓";
      cutoffEligible.textContent = `${eligibleArrow} 🎲 eligible ${eligibleArrow}`;
      cutoffIneligible.textContent = `${ineligibleArrow} 🎲 ineligible ${ineligibleArrow}`;
    },
    setTagFilter(selected: ReadonlySet<string>, mode: FilterMode): void {
      for (const artist of artists) {
        cardsByName
          .get(artist.name)
          ?.classList.toggle("filtered-out", !matchesTags(artist, selected, mode));
      }
    },
  };
}
