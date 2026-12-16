import type { Product } from "@prisma/client";
import { z } from "zod";
import { linkKey, linkVerdict, productPageKey, type LinkAllowance } from "@/server/content/post-links";
import { byExternalId, groupKey, handleOf, personOwned, productName, REMOVED_PRODUCT_NAME } from "@/shared";

export { byExternalId, groupKey, handleOf, productName, REMOVED_PRODUCT_NAME };

/**
 * Product rules for content (docs/superpowers/specs/2026-11-05-products-in-content-design.md): stock, prices,
 * Quality's product rows, the gate's issues and the Brief writer's candidates. Pure: no database. Rows come from
 * `linkedProducts` (server/catalog/linked.ts) or the Brief writer's one query.
 */

/** A catalogue row as these rules read it. Prices may be Prisma Decimals, strings or numbers. */
export type ProductRow = Pick<
  Product,
  | "id" | "source" | "externalId" | "title" | "url" | "category" | "materials" | "dimensions" | "certifications"
  | "currency" | "inStock" | "stockQuantity" | "stockCheckedAt" | "imageUrl" | "archivedAt"
> & { price: Money; compareAtPrice: Money };
type Money = { toString(): string } | string | number | null;
type StockFields = Pick<ProductRow, "source" | "inStock" | "stockQuantity" | "stockCheckedAt">;

export type StockState = "gone" | "in" | "unconfirmed" | "out" | "unknown";
/** The states the gate refuses, least bad first (an override recorded at one covers it and the ones before). */
export const BAD_STATES = ["unconfirmed", "out", "gone"] as const;
export type BadState = (typeof BAD_STATES)[number];
export type PriceField = "price" | "compareAtPrice";

/** One linked product as `linkedProducts` returns it. `id` is the link id; `row` null = gone. */
export type LinkedProduct = { id: string; row: ProductRow | null; group: ProductRow[]; name: string; state: StockState };

/** A price recorded as said about a product: what the gate re-checks. */
export const PriceEntry = z.object({ productId: z.string(), field: z.enum(["price", "compareAtPrice"]), amount: z.number() });
/** A check's price snapshot, read back from its rows: every row carrying a whole PriceEntry is one entry. */
export const snapshotOf = (results: unknown): PriceEntry[] =>
  (Array.isArray(results) ? results : []).flatMap((r) => (r?.productId && r.field ? (PriceEntry.safeParse(r).data ?? []) : []));
export type PriceEntry = z.infer<typeof PriceEntry>;
export type Snapshot = PriceEntry[];

/**
 * `ApprovalDecision.productOverride`: the products approved anyway and the state each was in then, and `offers`, the
 * campaign ids whose offer had ended (server/content/offer-checks.ts `offerIssues`). `quality`: the quality check's
 * blockers approved anyway, by name. `said`: for a person's draft saved before its version kept them (`saidOf`) and
 * approved without a check, the prices its text says, as they were at the approval, which the gate compares later;
 * `carried`: an approval given on another version with the same content, which a chosen main version kept
 * (publishing.ts makeMainVersion). `anyway` false marks a row kept only for those two, which overrode nothing.
 */
export const ProductOverride = z.object({
  productIds: z.array(z.string()), states: z.record(z.string(), z.enum(BAD_STATES)), offers: z.array(z.string()).optional(),
  quality: z.array(z.string()).optional(), said: z.array(z.record(z.string(), z.unknown())).optional(), anyway: z.literal(false).optional(),
  carried: z.object({ decisionId: z.string(), from: z.number() }).optional(),
});
export type ProductOverride = z.infer<typeof ProductOverride>;
/** A decision's override when it approved something anyway; null for none, or for one that only keeps what the text said. */
export function overrideOf(stored: unknown): ProductOverride | null {
  const o = ProductOverride.safeParse(stored);
  return o.success && o.data.anyway !== false ? o.data : null;
}

/**
 * A Quality row: `CheckResult` (server/content/rules.ts) plus the product keys. Parse AI rows with the plain
 * CheckResult schema, which strips these keys, so only these rules can set them.
 */
export type ProductCheckResult = {
  check: string;
  status: "pass" | "warn" | "blocker";
  note: string;
  /** What to change, for a person or the Creator (shown under the note). */
  fix?: string;
  /** Only a person can fix it (the post's products or its pin's link, which the Creator keeps as they are). */
  person?: true;
  kind?: "availability" | "price";
  productId?: string;
  field?: PriceField;
  amount?: number;
};

/** A product gate issue. `refuses`: approval, scheduling and publishing stop on it; `overridable`: "Approve anyway" can cover it. */
export type GateIssue = { productId: string; kind: "availability" | "price"; message: string; refuses: boolean; overridable: boolean };

/** A gate issue read in a draft's text: a discount no offer backs (refuses, for everyone), or a price no linked product has. */
export type TextIssue = { kind: "text"; message: string; refuses: boolean; overridable: false };

const STALE_MS = 50 * 3_600_000; // two missed daily syncs
// A page the site reader read stays true for a week (it re-reads after 7 days) and a day of slack.
const SITE_STALE_MS = 8 * 86_400_000;
/** Every text a draft carries, its notes included: what the price and discount rules read. */
export const draftText = (body: unknown) => {
  const b = (body ?? {}) as { hook?: string; caption?: string; slides?: string[]; script?: string[]; pinTitle?: string };
  return [b.hook ?? "", b.caption ?? "", ...(b.slides ?? []), ...(b.script ?? []), b.pinTitle ?? ""].join("\n");
};
/**
 * `body.said` on a version a person wrote: the rows a check would have kept (the prices its text says about its
 * products, its offer's terms), as they were when it was saved (publishing.ts saidOn). What the gate compares with
 * later, since no check has to run on such a draft. Null: none kept (an agent's version, or one saved before this).
 * Not part of the post: leave it out (`withoutSaid`) of anything shown, compared or given to a writer.
 */
export const saidOf = (body: unknown): unknown[] | null => {
  const said = (body as { said?: unknown } | null | undefined)?.said;
  return Array.isArray(said) ? said : null;
};
export function withoutSaid<T>(body: T): T {
  if (!body || typeof body !== "object" || !("said" in body)) return body;
  const { said: _, ...rest } = body as T & { said: unknown };
  return rest as T;
}
/** The product ids a version body links (`body.productIds`). */
export const linkedIds = (body: unknown) => (body as { productIds?: string[] } | null | undefined)?.productIds ?? [];

/** A row's stock report is fresh: person-owned rows always; a synced row when stockCheckedAt is null or recent (stockState's rule). */
export const stockFresh = (r: Pick<StockFields, "source" | "stockCheckedAt">, now: Date) =>
  personOwned(r.source) || r.stockCheckedAt === null || now.getTime() - r.stockCheckedAt.getTime() <= (r.source === "SITE" ? SITE_STALE_MS : STALE_MS);

/**
 * stockState(group of live variant rows, now) → gone (empty group) / in (a fresh variant claims stock) /
 * unconfirmed (only stale variants claim stock) / out (none claims, one reports) / unknown (none reports).
 * Person-owned rows (MANUAL, IMPORT) are always fresh; a synced row is fresh when its `stockCheckedAt` is null or at most 50 h old
 * (8 days for SITE rows, read from product pages once a week).
 * ponytail: rows past the sync's MAX_ROWS cap are never stamped, so their stock turns unconfirmed after 50 h;
 * paging the sync past the cap is the upgrade.
 */
export function stockState(group: StockFields[], now: Date): StockState {
  if (!group.length) return "gone";
  const claims = (r: StockFields) => (r.stockQuantity !== null && r.stockQuantity > 0) || r.inStock === true;
  const fresh = (r: StockFields) => stockFresh(r, now);
  if (group.some((r) => claims(r) && fresh(r))) return "in";
  if (group.some(claims)) return "unconfirmed";
  return group.some((r) => r.inStock !== null || r.stockQuantity !== null) ? "out" : "unknown";
}

const AMOUNT = "\\d{1,3}(?:[ \\u00A0\\u202F.,]\\d{3})+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?";
const CODES = "EUR|USD|GBP|CHF|CAD";
const PRICE = new RegExp(`(?:[€$£]|\\b(?:${CODES})\\b)\\s?(${AMOUNT})|(${AMOUNT})\\s?(?:[€$£]|(?:${CODES}|euros?)\\b)`, "gi");

/** "1 299,00" / "1.299,00" / "1,299.00" / "1299" → 1299: a trailing 1–2 digit group is the decimals. */
export function amountOf(s: string) {
  const t = s.replace(/\s/g, "");
  const dec = /[.,](\d{1,2})$/.exec(t);
  const whole = (dec ? t.slice(0, -dec[0].length) : t).replace(/[.,]/g, "");
  return Math.round(Number(`${whole}.${dec?.[1] ?? "0"}`) * 100) / 100;
}

/**
 * pricesIn(text) → every amount written with a currency: "1 299,00 €" (normal, no-break or narrow no-break
 * spaces), "1.299,00 €", "€1,299.00", "1299 €", "EUR 1299", "1299 euros". `text` is the match as written.
 * ponytail: a number right before a spaced price joins it ("Top 3 299 €" reads 3299); rare in captions.
 */
export function pricesIn(text: string): { amount: number; text: string }[] {
  return [...text.matchAll(PRICE)].map((m) => ({ amount: amountOf(m[1] ?? m[2]!), text: m[0] }));
}

const currencyOf = (link: LinkedProduct) => link.group.find((r) => r.currency)?.currency ?? null;
const cents = (v: Money) => (v === null ? null : Math.round(Number(v.toString()) * 100));

/**
 * stillPriced(group, field, amount) → "unknown" when field is price and every variant's price is null; "yes" when
 * some variant's value in that field equals the amount; else "no". The one price rule Quality and the gate share.
 */
export function stillPriced(group: Pick<ProductRow, "price" | "compareAtPrice">[], field: PriceField, amount: number): "yes" | "no" | "unknown" {
  const values = group.map((r) => cents(r[field]));
  if (field === "price" && values.every((v) => v === null)) return "unknown";
  return values.includes(Math.round(amount * 100)) ? "yes" : "no";
}

function money(amount: number, currency: string | null) {
  try {
    if (currency) return new Intl.NumberFormat("en", { style: "currency", currency }).format(amount);
  } catch {
    // unknown code: plain number below
  }
  return `${amount.toFixed(2)}${currency ? ` ${currency}` : ""}`;
}

/** "€10.00 is no longer a price of Milo Sofa (now €12.00)", or "the offer on Milo Sofa ended". */
function noLongerPriced(link: LinkedProduct, entry: PriceEntry) {
  const currency = currencyOf(link);
  const values = link.group.flatMap((r) => (r[entry.field] === null ? [] : [Number(r[entry.field]!.toString())])).sort((a, b) => a - b);
  if (!values.length) return entry.field === "compareAtPrice" ? `The offer on ${link.name} ended` : `Price of ${link.name} unknown`;
  const now = values[0] === values.at(-1) ? money(values[0]!, currency) : `${money(values[0]!, currency)}–${money(values.at(-1)!, currency)}`;
  return `${money(entry.amount, currency)} is no longer a price of ${link.name} (now ${now})`;
}

const STOP = new Set([
  "the", "and", "for", "with", "our", "your", "you", "new", "this", "that", "from", "les", "des", "une", "pour", "avec",
  "dans", "sur", "par", "notre", "nos", "votre", "vos", "est", "qui", "que", "aux", "plus", "tout", "tous", "son", "ses",
]);
/** Folded words of ≥ 3 letters, stop words out: "Canapé Milo" → milo, canape. */
export function words(text: string) {
  const folded = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  return new Set((folded.match(/\p{L}{3,}/gu) ?? []).filter((w) => !STOP.has(w)));
}
const overlap = (a: Set<string>, b: Set<string>) => [...a].filter((w) => b.has(w)).length;

const AVAILABILITY: Record<BadState, (name: string) => string> = {
  gone: (n) => `${n} is no longer in the catalogue`,
  out: (n) => `${n} is out of stock`,
  unconfirmed: (n) => `${n}'s stock hasn't been confirmed for over two days`,
};
const isBad = (s: StockState): s is BadState => (BAD_STATES as readonly string[]).includes(s);
const entryKey = (e: PriceEntry) => `${e.productId}|${e.field}|${e.amount}`;

/**
 * productRows(linked, draftText, previousSnapshot) → Quality's "Product: <name>" rows; the snapshot to store is read
 * back from them (`snapshotOf`). Availability: gone/out/unconfirmed warn (kind "availability"), unknown warns, in passes. Prices (live links
 * only): an amount some variant of a named product has is attributed (pass, recorded); an earlier entry whose amount
 * is still in the text is kept as it was and re-judged (no → blocker, unknown → warn); any other amount warns.
 * `previousSnapshot` is the newest earlier checked version's (null for none). No rows when nothing is linked.
 */
export function productRows(linked: LinkedProduct[], draftText: string, previousSnapshot: Snapshot | null) {
  const rows: ProductCheckResult[] = [];
  const snapshot = new Map<string, PriceEntry>();
  const row = (link: LinkedProduct, status: ProductCheckResult["status"], note: string, extra: Partial<ProductCheckResult> = {}) =>
    rows.push({ check: `Product: ${link.name}`, status, note, productId: link.id, ...extra });

  for (const link of linked) {
    if (isBad(link.state)) row(link, "warn", AVAILABILITY[link.state](link.name), { kind: "availability" });
    else row(link, link.state === "in" ? "pass" : "warn", link.state === "in" ? "In stock" : "Stock not confirmed");
  }

  const mentions = pricesIn(draftText);
  const inText = new Set(mentions.map((m) => m.amount));
  const byId = new Map(linked.map((l) => [l.id, l]));
  for (const entry of previousSnapshot ?? []) {
    const link = byId.get(entry.productId);
    if (!link || !inText.has(entry.amount)) continue; // unlinked, or the amount left the text
    snapshot.set(entryKey(entry), entry);
    // Every kept entry gets a row: the gate reads the snapshot back from these rows.
    const verdict = link.row ? stillPriced(link.group, entry.field, entry.amount) : "gone"; // gone: its availability row stands for it
    if (verdict === "no") row(link, "blocker", noLongerPriced(link, entry), { kind: "price", ...entry });
    else if (verdict === "unknown") row(link, "warn", `Price of ${link.name} unknown`, { kind: "price", ...entry });
    else if (verdict === "gone") row(link, "pass", `${money(entry.amount, null)} is kept as said about ${link.name} until it's taken out of the text`, { kind: "price", ...entry });
    else row(link, "pass", `${money(entry.amount, currencyOf(link))} is still the ${entry.field === "price" ? "price" : "was-price"} of ${link.name}`, { kind: "price", ...entry });
  }

  const live = linked.filter((l) => l.row);
  const textWords = words(draftText);
  const named = linked.length === 1 ? live : live.filter((l) => overlap(words(l.name), textWords) > 0);
  const handled = new Set([...snapshot.values()].map((e) => e.amount));
  for (const m of mentions) {
    if (handled.has(m.amount)) continue;
    handled.add(m.amount);
    let attributed = false;
    for (const link of named) {
      const field = (["price", "compareAtPrice"] as const).find((f) => stillPriced(link.group, f, m.amount) === "yes");
      if (!field) continue;
      const entry = { productId: link.id, field, amount: m.amount };
      snapshot.set(entryKey(entry), entry);
      row(link, "pass", `${m.text} is a current ${field === "price" ? "price" : "compare-at price"} of ${link.name}`, { kind: "price", ...entry });
      attributed = true;
      break;
    }
    if (!attributed && live.length) rows.push({ check: "Product prices", status: "warn", note: `${m.text} isn't a price of a linked product; fine if it's about something else`, kind: "price", amount: m.amount });
  }
  return rows;
}

/**
 * gateIssues(linked, snapshot, override) → every product issue on a version. Availability (gone/out/unconfirmed)
 * refuses unless `override` lists the product at a state at least as bad (unconfirmed < out < gone). A snapshot
 * entry of a live link that `stillPriced` calls "no" always refuses; "unknown" is an issue that doesn't refuse.
 * Pass `override: null` to list what an override would have to cover.
 */
export function gateIssues(linked: LinkedProduct[], snapshot: Snapshot, override: ProductOverride | null): GateIssue[] {
  const issues: GateIssue[] = [];
  for (const link of linked) {
    if (!isBad(link.state)) continue;
    const recorded = override?.productIds.includes(link.id) ? override.states[link.id] : undefined;
    const covered = recorded !== undefined && BAD_STATES.indexOf(recorded) >= BAD_STATES.indexOf(link.state);
    issues.push({ productId: link.id, kind: "availability", message: AVAILABILITY[link.state](link.name), refuses: !covered, overridable: true });
  }
  const byId = new Map(linked.map((l) => [l.id, l]));
  for (const entry of snapshot) {
    const link = byId.get(entry.productId);
    if (!link?.row) continue; // unlinked, or gone (its availability issue stands for it)
    const verdict = stillPriced(link.group, entry.field, entry.amount);
    if (verdict === "no") issues.push({ productId: link.id, kind: "price", message: noLongerPriced(link, entry), refuses: true, overridable: false });
    else if (verdict === "unknown") issues.push({ productId: link.id, kind: "price", message: `Price of ${link.name} unknown`, refuses: false, overridable: false });
  }
  return issues;
}

/*
 * Phase 5 rows (docs/superpowers/plans/2026-11-27-product-aware-content-workflow.md, "New deterministic Quality
 * rows"): the post's products against its workflow, its product links against the catalogue, and the Creator's
 * needsConfirmation. Pure; Quality reads the rows they need.
 */

const listNames = (links: { name: string }[]) => [...new Set(links.map((l) => l.name))].join(", ");

/**
 * productIdentityRow(linked, locked) → a manual workflow's post may feature only the products the person chose for
 * it (`locked`, the workflow's productIds): any other linked product is a blocker. Null outside a manual workflow
 * (`locked` null) or when the post links nothing (productPresentRow speaks for that).
 */
export function productIdentityRow(linked: LinkedProduct[], locked: string[] | null): ProductCheckResult | null {
  if (!locked || !linked.length) return null;
  const allowed = new Set(locked);
  const other = linked.filter((l) => !allowed.has(l.id));
  return other.length
    ? { check: "Product identity", status: "blocker", note: `${listNames(other)} ${other.length === 1 ? "isn't" : "aren't"} among this workflow's chosen products`, fix: "Change the post's product to one the workflow was started with.", person: true }
    : { check: "Product identity", status: "pass", note: "Only this workflow's chosen products" };
}

/**
 * productPresentRow(linked, focused) → a product-focused post (planned with products, or in a manual workflow) must
 * still feature at least one live catalogue product: none linked, or every one gone, is a blocker (also after an
 * approver's switch found no product in stock: a person picks one or drops the post). Null for a brand post (owner
 * answer 3: a product is optional).
 */
export function productPresentRow(linked: LinkedProduct[], focused: boolean): ProductCheckResult | null {
  if (!focused) return null;
  const live = linked.filter((l) => l.row);
  if (live.length) return { check: "Product present", status: "pass", note: `Features ${listNames(live)}` };
  return {
    check: "Product present",
    status: "blocker",
    note: linked.length ? `This post was planned around ${listNames(linked)}, no longer in the catalogue` : "This post was planned around a product but links none",
    fix: "Link a product from the catalogue to the post, or remove the post.",
    person: true,
  };
}

/** A catalogue row a link in the post points at (a live row whose url has the same productPageKey). */
export type CatalogueLink = { id: string; url: string; name: string };

/**
 * productLinkRows(links, linked, catalogue) → for each link (in the text, or the pin's) that is a catalogue product's
 * page (productPageKey: the query doesn't matter): a pass when it is one of the post's linked products' pages, a blocker when it is another product's. Links that
 * aren't product pages get no row here (the "Link in the post" warning and the security grader cover them). A pin
 * link's blocker is the person's to fix (the Creator keeps the pin's link). One row per distinct link.
 */
export function productLinkRows(links: { url: string; pin: boolean }[], linked: LinkedProduct[], catalogue: CatalogueLink[]): ProductCheckResult[] {
  const ownPages = new Map<string, LinkedProduct>();
  for (const l of linked) for (const r of l.row ? [l.row, ...l.group] : []) {
    const key = productPageKey(r.url);
    if (key && !ownPages.has(key)) ownPages.set(key, l);
  }
  const pages = new Map(catalogue.flatMap((c) => (productPageKey(c.url) ? [[productPageKey(c.url)!, c] as const] : [])));
  const rows: ProductCheckResult[] = [];
  const seen = new Set<string>();
  for (const { url, pin } of links) {
    const key = productPageKey(url);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const own = ownPages.get(key);
    const where = pin ? "The pin's link" : "The link";
    if (own) {
      rows.push({ check: "Product link", status: "pass", note: `${where} goes to ${own.name}'s page`, productId: own.id });
      continue;
    }
    const other = pages.get(key);
    if (!other) continue;
    const right = linked.find((l) => l.row && linkKey(l.row.url));
    const fix = right ? `Link ${right.name}'s page (${right.row!.url}) instead, or take the link out.` : "Take the link out, or link the product it shows to the post.";
    rows.push({ check: "Product link", status: "blocker", note: `${where} ${url} is the page of ${other.name}, which this post isn't about`, fix, ...(pin ? { person: true as const } : {}) });
  }
  return rows;
}

/**
 * pinLinkRow(pinLink, allowance) → a warning when the pin leads somewhere other than the brand's own site or one of the
 * post's product pages (owner decision 2026-12-03: those two are fine). A person sets the pin's link, so it warns
 * rather than blocks; another catalogue product's page is productLinkRows' blocker instead. Null when it is fine.
 */
export function pinLinkRow(pinLink: string, allowance: LinkAllowance): ProductCheckResult | null {
  if (linkVerdict(pinLink, allowance) !== "refused") return null;
  return {
    check: "Pin link",
    status: "warn",
    note: `The pin leads to ${pinLink}, which is neither the brand's site nor a page of this post's products`,
    fix: "Check the destination is right, or link the brand's site or the product's page instead.",
  };
}

/** confirmRow(needsConfirmation) → the Creator's list of claims to confirm, as one warning; null when it listed none. */
export function confirmRow(needsConfirmation: unknown): ProductCheckResult | null {
  const items = (Array.isArray(needsConfirmation) ? needsConfirmation : []).filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim());
  if (!items.length) return null;
  return { check: "Needs confirmation", status: "warn", note: items.slice(0, 10).join("; "), fix: "Confirm each point before approving, or take it out of the draft." };
}

/** What the Brief writer ranks: the ranking fields of active rows, read with `RANK_SELECT`. */
export type RankRow = Pick<ProductRow, "id" | "source" | "externalId" | "title" | "url" | "category" | "inStock" | "stockQuantity" | "stockCheckedAt">;
export const RANK_SELECT = {
  id: true, source: true, externalId: true, title: true, url: true, category: true, inStock: true, stockQuantity: true, stockCheckedAt: true,
} as const satisfies Record<keyof RankRow, true>;
/** A product the Brief writer may link: `id` is its group's representative. */
export type Candidate = { id: string; name: string; category: string | null; state: "in" | "unknown"; score: number };

const MAX_CANDIDATES = 15;
const MIN_SCORED = 5;

/**
 * rankCandidates(active rows, post text (title + angle + idea), now) → up to 15 products, one per variant group,
 * only in stock or unknown. Scored by shared words between the post and the product's name + category; score ≥ 1,
 * in stock first, then score. With fewer than 5 scored, one in-stock product per category (largest first) fills.
 * ponytail: words + categories, not embeddings.
 */
/** Every variant group in stock or unknown, as its representative, scored against the text. */
function sellable(rows: RankRow[], text: string, now: Date): Candidate[] {
  const groups = new Map<string, RankRow[]>();
  for (const r of rows) groups.set(groupKey(r), [...(groups.get(groupKey(r)) ?? []), r]);
  const post = words(text);
  const all: Candidate[] = [];
  for (const group of groups.values()) {
    const state = stockState(group, now);
    if (state !== "in" && state !== "unknown") continue;
    const rep = [...group].sort(byExternalId)[0]!;
    const name = productName(rep.title);
    all.push({ id: rep.id, name, category: rep.category, state, score: overlap(words(`${name} ${rep.category ?? ""}`), post) });
  }
  return all;
}

export function rankCandidates(rows: RankRow[], postText: string, now: Date): Candidate[] {
  const all = sellable(rows, postText, now);
  const chosen = all
    .filter((c) => c.score >= 1)
    .sort((a, b) => Number(b.state === "in") - Number(a.state === "in") || b.score - a.score)
    .slice(0, MAX_CANDIDATES);
  if (chosen.length >= MIN_SCORED) return chosen;
  const sizes = new Map<string, number>();
  for (const c of all) if (c.category) sizes.set(c.category, (sizes.get(c.category) ?? 0) + 1);
  const taken = new Set(chosen.map((c) => c.id));
  for (const [category] of [...sizes].sort((a, b) => b[1] - a[1])) {
    if (chosen.length >= MAX_CANDIDATES) break;
    const pick = all.find((c) => c.category === category && c.state === "in" && !taken.has(c.id));
    if (pick) chosen.push(pick);
  }
  return chosen;
}

/**
 * scoutCandidates(active rows, brand text, now) → the products Scout may recommend in a workflow: rankCandidates'
 * choice against the brand's own words, then the other sellable products (in stock first, by name) up to the same
 * cap. Scout has no post yet to rank against, and a small or uncategorised catalogue would otherwise give it nothing.
 * ponytail: 15 products a run; a bigger catalogue is sampled by these words, not searched. Upgrade: let the person
 * narrow it (a category or collection) or rank by sales once the Analyst learns them.
 */
export function scoutCandidates(rows: RankRow[], brandText: string, now: Date): Candidate[] {
  const ranked = rankCandidates(rows, brandText, now);
  const taken = new Set(ranked.map((c) => c.id));
  const rest = sellable(rows, brandText, now)
    .filter((c) => !taken.has(c.id))
    .sort((a, b) => Number(b.state === "in") - Number(a.state === "in") || a.name.localeCompare(b.name));
  return [...ranked, ...rest].slice(0, MAX_CANDIDATES);
}
