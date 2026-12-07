/**
 * Is a new Scout idea the same as something the brand already has (an idea, a planned or published post, a campaign)?
 * Pure: no database, no AI.
 *
 * ponytail: words, not embeddings. The project has no embedding provider; this is a deterministic first version:
 * accent-folded tokens (English + French stop words dropped, a small synonym/stem table), Dice overlap weighted to the
 * title, then context: the theme (care, buying guidance, styling, ...), the products and the channels. Fails on
 * paraphrases that share no words ("Protect your oak top" vs "Caring for your wooden table" reads as separate) and on
 * languages other than English and French. Upgrade: an embedding per idea (needs a stored vector, see the scout
 * report's field requests) in place of `textScore`, keeping the theme/product/channel rules on top.
 */

import { IDEA_EXPIRABLE, IDEA_THEMES, type IdeaTheme } from "@/shared";

const STOP = new Set(
  (
    "a an the and or of for to in on at by with from your you our my is are be it this that these those how what why " +
    "when which into about up do does can get make ideas idea tips guide post " +
    "le la les un une des de du d l et ou pour avec sans en au aux dans sur par votre vos notre nos ce cet cette ces " +
    "comment quoi qui que est sont il elle se sa son ses leur leurs"
  ).split(" "),
);

/** Word forms read as the same word (after accent folding and lower-casing). */
const SAME: Record<string, string> = {
  caring: "care", cares: "care", cared: "care", entretien: "care", entretenir: "care", entretenez: "care", soin: "care", soins: "care",
  maintain: "care", maintenance: "care", protect: "care", protecting: "care", proteger: "care",
  measurement: "measure", measurements: "measure", measuring: "measure", measured: "measure", mesurer: "measure", mesure: "measure", mesures: "measure",
  choosing: "choose", choice: "choose", chose: "choose", choisir: "choose", choix: "choose", picking: "choose", pick: "choose", buying: "buy", acheter: "buy", achat: "buy",
  styling: "style", styled: "style", styles: "style", decorate: "style", decorating: "style", decor: "style", deco: "style", decoration: "style",
  wooden: "wood", bois: "wood", tables: "table", dining: "dining", salle: "dining", manger: "dining",
  winter: "winter", hiver: "winter", christmas: "christmas", noel: "christmas", fetes: "christmas", holidays: "christmas",
  compare: "compare", comparing: "compare", comparison: "compare", versus: "compare", vs: "compare",
};

/** Accent-folded, lower-cased tokens of 2+ letters or digits ("tv" counts), stop words out, forms merged. */
export function tokens(text: string): Set<string> {
  const folded = text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const out = new Set<string>();
  for (const raw of folded.match(/[\p{L}\p{N}]{2,}/gu) ?? []) {
    if (STOP.has(raw)) continue;
    let w = SAME[raw] ?? raw;
    // Plain plurals ("chairs" = "chair"), not "ss" ("glass") or short words ("bus").
    if (!SAME[raw] && w.length > 4 && w.endsWith("s") && !w.endsWith("ss")) w = SAME[w.slice(0, -1)] ?? w.slice(0, -1);
    out.add(w);
  }
  return out;
}

const dice = (a: Set<string>, b: Set<string>) => {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return (2 * shared) / (a.size + b.size);
};

/** Words that put a text in a theme (folded, as `tokens` gives them, or a prefix with a trailing "*"). */
const THEME_WORDS: Record<IdeaTheme, string[]> = {
  care: ["care", "clean*", "nettoy*", "wax*", "oil*", "huile*", "stain*", "tache*", "scratch*", "rayure*", "repair*"],
  "buying guidance": ["choose", "buy", "buyer*", "which", "quel*", "right"],
  styling: ["style", "look*", "inspiration*", "mood*", "ambiance*", "dress*", "habiller"],
  comparison: ["compare", "difference*", "better"],
  seasonal: ["winter", "christmas", "summer", "ete", "spring", "printemps", "autumn", "fall", "automne", "black", "friday", "sale*", "solde*", "rentree", "easter", "paques", "valentine*", "season*", "saison*"],
  "room planning": ["measure", "space*", "size*", "taille*", "layout*", "plan*", "dimension*", "small", "petit*", "checklist*", "fit", "amenag*"],
  storytelling: ["story", "stories", "histoire*", "craft*", "artisan*", "atelier*", "behind", "coulisse*", "maker*", "made", "fabrication*", "heritage*"],
  "customer questions": ["faq*", "question*", "ask*", "asked", "answer*", "reponse*"],
  demo: ["demo*", "assembl*", "montage*", "unbox*", "tutorial*", "tuto*", "works", "test*"],
  education: ["material*", "materiau*", "matiere*", "learn*", "explain*", "know", "savoir", "understand*", "essence*", "grain*"],
};

/** The themes a text reads as (none when no theme word is in it). */
export function themesOf(text: string): Set<IdeaTheme> {
  const ws = [...tokens(text)];
  const found = new Set<IdeaTheme>();
  for (const theme of IDEA_THEMES) {
    if (THEME_WORDS[theme].some((t) => (t.endsWith("*") ? ws.some((w) => w.startsWith(t.slice(0, -1))) : ws.includes(t)))) found.add(theme);
  }
  return found;
}

/** Something to compare a new idea with: an idea, a post or a campaign, by its words and context. */
export type Comparable = {
  title: string;
  angle?: string | null;
  summary?: string | null;
  productIds?: string[];
  channels?: string[];
  /** Set when known (a post's pillar); otherwise read from the words. */
  themes?: IdeaTheme[];
};

export type Verdict =
  | { kind: "duplicate"; score: number }
  | { kind: "variation"; score: number; why: string }
  | { kind: "separate"; score: number };

export const DUPLICATE_AT = 0.6;
export const VARIATION_AT = 0.35;

/** Text likeness, 0..1: the titles count most; the angle and summary add context when they have words. */
export function textScore(a: Comparable, b: Comparable): number {
  const title = dice(tokens(a.title), tokens(b.title));
  const all = dice(tokens(`${a.title} ${a.angle ?? ""} ${a.summary ?? ""}`), tokens(`${b.title} ${b.angle ?? ""} ${b.summary ?? ""}`));
  return Math.round((0.7 * title + 0.3 * all) * 1000) / 1000;
}

const themeSet = (c: Comparable) => (c.themes?.length ? new Set(c.themes) : themesOf(`${c.title} ${c.angle ?? ""}`));
const disjoint = <T>(a: Iterable<T>, b: Set<T>) => [...a].every((x) => !b.has(x));

/**
 * compare(new idea, existing thing) → duplicate (same concept: don't create it), variation (close, but a different
 * angle, products or channel: allowed, with `why`) or separate.
 * - Different themes on both sides ("Choosing a dining table" vs "Styling a dining table for winter") are separate
 *   concepts even when they share a product; only near-identical words (≥ 0.9) override that.
 * - A shared product alone never makes a duplicate: the words must match.
 * Thresholds: DUPLICATE_AT 0.6 and VARIATION_AT 0.35 of `textScore`, tuned on the brief's pairs (tests/idea-similarity.test.ts).
 * - Close words with different products, no channel in common, or a theme the existing one lacks make a variation.
 */
export function compare(next: Comparable, existing: Comparable): Verdict {
  const score = textScore(next, existing);
  if (score < VARIATION_AT) return { kind: "separate", score };
  const ta = themeSet(next);
  const tb = themeSet(existing);
  if (ta.size && tb.size && disjoint(ta, tb) && score < 0.9) return { kind: "separate", score };
  const reasons: string[] = [];
  const pa = next.productIds ?? [];
  const pb = existing.productIds ?? [];
  if (pa.length && pb.length && disjoint(pa, new Set(pb))) reasons.push("features different products");
  const ca = next.channels ?? [];
  const cb = existing.channels ?? [];
  if (ca.length && cb.length && disjoint(ca, new Set(cb))) reasons.push(`is for ${ca.join(", ")} rather than ${cb.join(", ")}`);
  // A theme the existing one lacks ("... care in winter" against "... care") is a new angle, unless the words are
  // near-identical.
  const extra = tb.size && score < 0.9 ? [...ta].filter((t) => !tb.has(t)) : [];
  if (score >= DUPLICATE_AT && !reasons.length && !extra.length) return { kind: "duplicate", score };
  if (extra.length) reasons.unshift(`adds a ${extra.join(" and ")} angle`);
  else if (score < DUPLICATE_AT) reasons.unshift("takes a different angle on the same topic");
  return { kind: "variation", score, why: reasons.join("; ") };
}

/** What the new idea is checked against, and what happens when it matches. */
export type Existing = Comparable & {
  ref: { kind: "idea"; id: string; status: string; claimable: boolean } | { kind: "post" | "published" | "campaign"; id: string };
};

export type Action =
  | { do: "create" }
  | { do: "variation"; of: Existing; why: string }
  | { do: "refresh"; of: Existing } // the same idea, still NEW and this run may rewrite it
  | { do: "merge"; of: Existing } // the same idea, open but not this run's to rewrite: add the new sources only
  | { do: "flag"; of: Existing }; // reads like a planned or dismissed idea, a post or a campaign: saved, noted as a possible repeat

/** An open idea: one in the lifecycle's open statuses (shared IDEA_EXPIRABLE). */
const OPEN: ReadonlySet<string> = new Set(IDEA_EXPIRABLE);

/**
 * decide(new idea, existing things) → what to do with it, by the best match: duplicates first, an open idea's before
 * a post's before a dismissed one's (so an idea never gets saved again beside an open copy), then the highest score. An open idea's duplicate refreshes it (NEW and ours to rewrite) or adds its sources to it (nothing is lost
 * either way); a planned or dismissed idea's, a post's or a campaign's duplicate is flagged, not dropped: word overlap
 * is not sure enough to discard an idea a person never saw (the caller drops only exact-title repeats); a variation is
 * created with its difference stated (and, of a dismissed idea, marked so).
 * ponytail: every pair compared, O(new × existing); fine at 8 new × a few hundred existing.
 */
export function decide(next: Comparable, pool: Existing[]): Action {
  let dup: { e: Existing; score: number } | null = null;
  let vari: { e: Existing; score: number; why: string } | null = null;
  for (const e of pool) {
    const v = compare(next, e);
    if (v.kind === "duplicate" && (!dup || rank(e) < rank(dup.e) || (rank(e) === rank(dup.e) && v.score > dup.score))) dup = { e, score: v.score };
    if (v.kind === "variation" && (!vari || v.score > vari.score)) vari = { e, score: v.score, why: v.why };
  }
  if (dup) {
    const r = dup.e.ref;
    if (r.kind === "idea" && OPEN.has(r.status)) return r.status === "NEW" && r.claimable ? { do: "refresh", of: dup.e } : { do: "merge", of: dup.e };
    return { do: "flag", of: dup.e };
  }
  if (vari) return { do: "variation", of: vari.e, why: vari.why };
  return { do: "create" };
}

/** Among duplicates an open idea wins (its evidence is kept), then a post, then a planned or dismissed idea. */
const rank = (e: Existing) => (e.ref.kind === "idea" ? (OPEN.has(e.ref.status) ? 0 : 2) : 1);

/** The note a likely repeat carries in its reason. */
export function repeatNote(of: Existing): string {
  return `Possible repeat of ${what(of)} "${of.title}".`;
}

const what = (of: Existing) =>
  of.ref.kind === "idea" ? (of.ref.status === "DISMISSED" ? "an idea you dismissed" : of.ref.status === "PLANNED" ? "a planned idea" : "the idea") : of.ref.kind === "campaign" ? "the campaign" : of.ref.kind === "published" ? "the published post" : "the planned post";

/** The note a variation carries in its reason (no column for the link yet). */
export function variationNote(of: Existing, why: string): string {
  return `Variation of ${what(of)} "${of.title}": ${why}.`;
}

/**
 * A refreshed idea's new reason, keeping the repeatNote or variationNote its stored reason starts with (they have no
 * column of their own). ponytail: the note is found by its words; a matched title holding `".` (a repeat) or `": ` (a
 * variation) cuts it short there. Upgrade: store the note, or the matched idea, in its own column.
 */
export function keepNote(stored: string, reason: string): string {
  const note = /^(?:Possible repeat of [^"]*"[\s\S]*?"\.|Variation of [^"]*"[\s\S]*?": [^"]*?\.)(?= )/.exec(stored)?.[0];
  return note && !reason.startsWith(note) ? `${note} ${reason}`.slice(0, 2000) : reason;
}
