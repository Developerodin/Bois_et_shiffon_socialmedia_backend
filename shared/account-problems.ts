/** Pages outside the app a cause sends people to: constants, never an address from a provider's answer. */
export const PROBLEM_LINKS = {
  accountQuality: { label: "Open Account Quality", url: "https://www.facebook.com/accountquality" },
  adsManager: { label: "Open Ads Manager", url: "https://adsmanager.facebook.com/" },
  googleAccount: { label: "Open Google account", url: "https://myaccount.google.com/security" },
  googleAds: { label: "Open Google Ads", url: "https://ads.google.com/" },
  searchConsole: { label: "Open Search Console", url: "https://search.google.com/search-console" },
  shopifyAdmin: { label: "Open Shopify admin", url: "https://admin.shopify.com/" },
} as const;

/** `choose`: choose another account or website; the rest of the names are PROBLEM_LINKS. */
export type ProblemButton = "reconnect" | "connections" | "choose" | "sync" | keyof typeof PROBLEM_LINKS;

type AccountProblem = {
  /** One fixed sentence. `{provider}` is filled in by problemText. */
  text: string;
  /** What to do, in order. None: nothing to do but wait. */
  steps: readonly string[];
  buttons: readonly ProblemButton[];
  /** Whether people are notified: at once, once it has lasted two daily syncs, or never. */
  bell: "now" | "lasting" | "never";
};

const SYNC = "Press Sync now.";

/**
 * Why a connection or a sync doesn't work, in fixed words: no names, no ids, nothing a provider wrote. Pure, so the
 * server and the apps word a cause the same way. Stored as `cause` beside a result's `reason` (DataSyncResult,
 * CatalogSync), which keeps its own values: an older reader ignores the cause and still finds its reason. The server's
 * clients turn a provider's code into one of these; a code they don't know stores no cause.
 */
export const ACCOUNT_PROBLEMS = {
  /** A setting missing on our server, or a provider refusing our app: never the customer's account. */
  ours: { text: "This is a problem on our side and we're working on it. There is nothing for you to do.", steps: [], buttons: [], bell: "never" },
  "provider-busy": { text: "{provider} asked us to slow down. The next sync carries on from here.", steps: [], buttons: ["sync"], bell: "lasting" },
  "provider-down": { text: "{provider} didn't answer. We try again by ourselves.", steps: [], buttons: ["sync"], bell: "lasting" },
  "ad-account-changed": {
    text: "This ad account's currency or time zone changed, so new numbers can't be added to the old ones.",
    steps: ["Choose the account again in Connections."], buttons: ["choose"], bell: "now",
  },
  "account-skipped": {
    text: "One account was skipped because it needs reconnecting.",
    steps: ["Reconnect it in Connections.", SYNC], buttons: ["connections", "sync"], bell: "never",
  },

  "meta-permission": {
    text: "This login doesn't allow us to read these numbers.",
    steps: ["Press Reconnect in Connections.", "Leave every permission ticked.", SYNC], buttons: ["connections", "sync"], bell: "now",
  },
  "meta-account-access": {
    text: "The connected Meta login can't see this ad account any more.",
    steps: ["In Meta Business settings, give the person access to it.", "Or reconnect with a login that has it.", SYNC], buttons: ["connections", "sync"], bell: "now",
  },
  "meta-payment-due": {
    text: "Payment is due on this ad account, so Meta refuses its numbers.",
    steps: ["In Ads Manager, open Billing & payments and pay.", SYNC], buttons: ["adsManager", "sync"], bell: "now",
  },
  "meta-account-disabled": {
    text: "Meta disabled this ad account.",
    steps: ["Open Account Quality to see why.", "Ask for a review there.", "When it is back, press Sync now."], buttons: ["accountQuality", "sync"], bell: "now",
  },
  "meta-account-review": {
    text: "Meta is reviewing this ad account.",
    steps: ["Wait for Meta's answer.", SYNC], buttons: ["adsManager", "sync"], bell: "now",
  },
  "meta-account-closed": {
    text: "This ad account is closed, or being closed, in Meta.",
    steps: ["Reopen it in Ads Manager.", "Or choose another in Connections."], buttons: ["choose"], bell: "now",
  },

  "google-scope-missing": {
    text: "Google access was given without permission to read this.",
    steps: ["Press Reconnect.", "Tick every box on Google's page."], buttons: ["reconnect"], bell: "now",
  },
  "google-site-access": {
    text: "This Google account can't read this website in Search Console any more.",
    steps: ["Ask an owner in Search Console to add this account again.", "Or choose another website.", SYNC], buttons: ["searchConsole", "choose", "sync"], bell: "now",
  },
  "google-ads-access": {
    text: "This Google login can't open this Google Ads account.",
    steps: ["In Google Ads, open Access and security and add this login.", "Or reconnect with another login.", SYNC], buttons: ["googleAds", "sync"], bell: "now",
  },
  "google-ads-inactive": {
    text: "This Google Ads account isn't active.",
    steps: ["Reactivate it in Google Ads, or finish signing up.", "If it is closed for good, choose another.", SYNC], buttons: ["googleAds", "choose", "sync"], bell: "now",
  },
  "google-ads-suspended": {
    text: "Google suspended this Google Ads account.",
    steps: ["Open Google Ads to see why.", "Appeal, or contact Google support.", SYNC], buttons: ["googleAds", "sync"], bell: "now",
  },
  "google-two-step": {
    text: "This Google account must turn on 2-Step Verification before Google Ads lets us in.",
    steps: ["Turn it on in the Google account.", "Reconnect.", SYNC], buttons: ["googleAccount", "connections"], bell: "now",
  },
  /** Our own cap (google-ads-budget.ts), not Google's limit. */
  "google-ads-allowance": {
    text: "We've read as much from Google Ads as we may today. The rest comes tomorrow.", steps: [], buttons: [], bell: "never",
  },

  "shopify-frozen": {
    text: "This Shopify store is frozen because of an unpaid bill.",
    steps: ["The store owner pays the bill in Shopify.", SYNC], buttons: ["shopifyAdmin", "sync"], bell: "now",
  },
  "shopify-locked": {
    text: "Shopify has blocked or locked this store.",
    steps: ["The store owner contacts Shopify support.", SYNC], buttons: ["shopifyAdmin", "sync"], bell: "now",
  },
  "shopify-not-found": {
    text: "Shopify can't find this store. It may be closed, or its address changed.",
    steps: ["Check that the store opens in Shopify admin.", "Reconnect with its current .myshopify.com address."], buttons: ["connections"], bell: "now",
  },
  "shopify-permission": {
    text: "The Shopify app isn't allowed to read this.",
    steps: ["In Shopify admin, give the custom app permission to read products, stock and orders.", "Install it again.", "Reconnect with the new token."],
    buttons: ["shopifyAdmin", "connections"], bell: "now",
  },
  "shopify-customer-data": {
    text: "Shopify needs approval before the app may read customer data.",
    steps: ["In the app's settings in Shopify, request protected customer data access.", SYNC], buttons: ["shopifyAdmin", "sync"], bell: "now",
  },
  "shopify-mcp-unavailable": {
    text: "This store can't be read through Shopify MCP any more, or MCP doesn't give this data.",
    steps: ["Reconnect with AskCart or an access token."], buttons: ["connections"], bell: "now",
  },
  "askcart-store-lapsed": {
    text: "AskCart lost its access to the store.",
    steps: ["Open AskCart once in Shopify admin.", SYNC], buttons: ["shopifyAdmin", "sync"], bell: "now",
  },
} as const satisfies Record<string, AccountProblem>;
export type AccountProblemId = keyof typeof ACCOUNT_PROBLEMS;

/** A cause's sentence, with the provider's name filled in; undefined for an id this version doesn't know (a stored one). */
export const problemText = (id: AccountProblemId, provider: string): string | undefined =>
  (ACCOUNT_PROBLEMS[id] as AccountProblem | undefined)?.text.replace("{provider}", provider);
