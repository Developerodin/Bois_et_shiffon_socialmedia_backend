/**
 * The one place that names Meta's API version (tests/meta-version.test.ts keeps it so); no imports, so scripts can load it.
 * Before raising it, read the changelog against every call. Meta gives no end date for v26.0's ads calls yet (2026-12-23).
 */
export const META_GRAPH_VERSION = "v26.0";
export const GRAPH = `https://graph.facebook.com/${META_GRAPH_VERSION}`;
/** Instagram Login accounts have their own Graph host. */
export const IG_GRAPH = `https://graph.instagram.com/${META_GRAPH_VERSION}`;
export const META_DIALOG = `https://www.facebook.com/${META_GRAPH_VERSION}/dialog/oauth`;
