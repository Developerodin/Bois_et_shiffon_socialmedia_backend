/** Pages outside the app a cause sends people to: constants, never an address from a provider's answer. */
export const PROBLEM_LINKS = {
  accountQuality: { label: "Open Account Quality", url: "https://www.facebook.com/accountquality" },
  adsManager: { label: "Open Ads Manager", url: "https://adsmanager.facebook.com/" },
  facebook: { label: "Open Facebook", url: "https://www.facebook.com/" },
  googleAccount: { label: "Open Google account", url: "https://myaccount.google.com/security" },
  googleAnalytics: { label: "Open Google Analytics", url: "https://analytics.google.com/" },
  googleAds: { label: "Open Google Ads", url: "https://ads.google.com/" },
  searchConsole: { label: "Open Search Console", url: "https://search.google.com/search-console" },
  shopifyAdmin: { label: "Open Shopify admin", url: "https://admin.shopify.com/" },
} as const;

/** `choose`: choose another account or website; the rest of the names are PROBLEM_LINKS. */
export type ProblemButton = "reconnect" | "connections" | "choose" | "sync" | keyof typeof PROBLEM_LINKS;

type AccountProblem = {
  /** One fixed sentence. `{provider}` and `{date}` are filled in by problemText. */
  text: string;
  /** What to do, in order. None: nothing to do but wait. */
  steps: readonly string[];
  buttons: readonly ProblemButton[];
  /** Whether people are notified: at once and then weekly, once it has lasted two daily syncs, one time only, or never. */
  bell: "now" | "lasting" | "once" | "never";
};

const SYNC = "Press Sync now.";
const RECONNECT = "Press Reconnect.";

/**
 * Why a connection or a sync doesn't work, in fixed words: no names, no ids, nothing a provider wrote. Pure, so the
 * server and the apps word a cause the same way. A sync's is stored as `cause` beside its result's `reason`
 * (DataSyncResult, CatalogSync), which keeps its own values: an older reader ignores the cause and still finds its
 * reason. A connection's is stored in IntegrationConnection.problem and sent as `problem` (ConnectionProblem). The
 * server's clients turn a provider's code into one of these; for a code they don't know a sync stores no cause, and a
 * connection the general one of its provider.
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
  /** The stored credentials can't be opened though this server holds the right key. */
  "saved-access-unreadable": {
    text: "Our saved access can't be read any more.", steps: [RECONNECT], buttons: ["reconnect"], bell: "now",
  },
  /** Pinterest, LinkedIn and X. */
  "access-ended": {
    text: "This account's access stopped working.", steps: [RECONNECT], buttons: ["reconnect"], bell: "now",
  },
  /** LinkedIn: on a connection that still works (ACTIVE), as "meta-access-ending". */
  "access-ending": {
    text: "This account's access ends {date}.", steps: ["Press Reconnect before then."], buttons: ["reconnect"], bell: "once",
  },
  /** No button and no notice until Reddit's access can be renewed: a reconnect lasts a day at most. */
  "reddit-access-ended": {
    text: "Reddit's access ended, and we can't renew it by ourselves yet.", steps: [], buttons: [], bell: "never",
  },

  /** Facebook, Instagram, Threads and Meta Ads: the general one, when Meta doesn't say more. */
  "meta-access-ended": {
    text: "Meta no longer accepts this login.",
    steps: [RECONNECT, "Sign in and allow everything asked."], buttons: ["reconnect"], bell: "now",
  },
  "meta-password-changed": {
    text: "The password was changed, so Meta ended our access.",
    steps: [RECONNECT, "Sign in with the new password."], buttons: ["reconnect"], bell: "now",
  },
  "meta-confirm-account": {
    text: "Meta is asking this person to confirm something on their account.",
    steps: ["Open facebook.com and sign in.", "Do what it asks.", "Press Reconnect."], buttons: ["facebook", "reconnect"], bell: "now",
  },
  /** Instagram and Threads, where the person signs in with that app. */
  "meta-confirm-in-app": {
    text: "Meta is waiting for this person to confirm something in the app.",
    steps: ["Open Instagram or Threads and sign in.", "Do what it asks.", "Press Reconnect."], buttons: ["reconnect"], bell: "now",
  },
  /** The login works, but not with our app: reconnecting alone changes nothing. */
  "meta-app-access": {
    text: "Meta refused this account for our app.",
    steps: ["Ask an admin to add this person to the Meta app: it may not be active for them, or they lost their role.", "Then press Reconnect."], buttons: ["reconnect"], bell: "now",
  },
  "meta-app-removed": {
    text: "Our app was removed from this Meta account.",
    steps: [RECONNECT, "Allow access again."], buttons: ["reconnect"], bell: "now",
  },
  "meta-page-role-lost": {
    text: "The person who connected this Page no longer has a role on it.",
    steps: ["Ask a Page admin to give the role back.", "Or reconnect with someone who has one."], buttons: ["reconnect"], bell: "now",
  },
  /** On a connection that still works (ACTIVE): its access ends within 7 days and can't renew itself. */
  "meta-access-ending": {
    text: "Meta's access to this ad account ends {date}.",
    steps: ["Press Reconnect before then."], buttons: ["reconnect"], bell: "once",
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

  /** The general one for every Google login. */
  "google-access-ended": {
    text: "Google ended our access to this account. Usually it was removed in the Google account, or not used for a long time.",
    steps: [RECONNECT, "Sign in and allow access."], buttons: ["reconnect"], bell: "now",
  },
  "google-workspace-blocked": {
    text: "This account's Google Workspace rules don't allow our access.",
    steps: ["Ask the Workspace administrator to allow our app.", RECONNECT], buttons: ["reconnect"], bell: "now",
  },
  /** Met only when someone opens the reviews, so no notice. */
  "google-business-access": {
    text: "This Google account can't manage this Business Profile any more.",
    steps: ["Ask the profile's owner to add this account again.", RECONNECT], buttons: ["reconnect"], bell: "never",
  },
  "google-scope-missing": {
    text: "Google access was given without permission to read this.",
    steps: ["Press Reconnect.", "Tick every box on Google's page."], buttons: ["reconnect"], bell: "now",
  },
  "google-site-access": {
    text: "This Google account can't read this website in Search Console any more.",
    steps: ["Ask an owner in Search Console to add this account again.", "Or choose another website.", SYNC], buttons: ["searchConsole", "choose", "sync"], bell: "now",
  },
  /** Met only when someone opens the website's numbers, so no notice. */
  "google-analytics-access": {
    text: "This Google account can't read this Analytics property any more.",
    steps: ["Ask an Analytics administrator to add this account again.", "Or choose another website."], buttons: ["googleAnalytics", "choose"], bell: "never",
  },
  "google-ads-access": {
    text: "This Google login can't open this Google Ads account.",
    steps: ["In Google Ads, open Access and security and add this login.", "Or reconnect with another login.", SYNC], buttons: ["googleAds", "connections", "sync"], bell: "now",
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
    steps: ["Turn it on in the Google account.", "Reconnect.", SYNC], buttons: ["googleAccount", "connections", "sync"], bell: "now",
  },
  /** Our own cap (google-ads-budget.ts), not Google's limit. */
  "google-ads-allowance": {
    text: "We've read as much from Google Ads as we may today. The rest comes tomorrow.", steps: [], buttons: [], bell: "never",
  },

  "shopify-token-refused": {
    text: "Shopify no longer accepts this access token. The app was probably removed or its token changed.",
    steps: ["In Shopify admin, install the custom app again.", "Press Reconnect and paste the new token."], buttons: ["shopifyAdmin", "reconnect"], bell: "now",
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
  "askcart-access-ended": {
    text: "AskCart no longer accepts our access to this store.",
    steps: ["Press Reconnect and choose AskCart."], buttons: ["reconnect"], bell: "now",
  },
  "askcart-not-installed": {
    text: "AskCart can't reach the store.",
    steps: ["Open or install AskCart in Shopify admin.", RECONNECT], buttons: ["shopifyAdmin", "reconnect"], bell: "now",
  },
  "askcart-permission": {
    text: "Our AskCart access doesn't cover this data.",
    steps: ["Press Reconnect, choose AskCart and allow access."], buttons: ["reconnect"], bell: "now",
  },
  "askcart-store-lapsed": {
    text: "AskCart lost its access to the store.",
    steps: ["Open AskCart once in Shopify admin.", SYNC], buttons: ["shopifyAdmin", "sync"], bell: "now",
  },
  /** AskCart's own app lacks a Shopify permission: reconnecting here only renews our access to AskCart. */
  "askcart-data-access": {
    text: "AskCart isn't allowed to read this data from your store.",
    steps: ["In Shopify admin, open Settings, Apps, AskCart and approve any permission it asks for.", "Open AskCart once.", SYNC], buttons: ["shopifyAdmin", "sync"], bell: "now",
  },
} as const satisfies Record<string, AccountProblem>;
export type AccountProblemId = keyof typeof ACCOUNT_PROBLEMS;

/**
 * A connection's `problem` in the API: for one that doesn't work, and for a working one whose access ends within 7 days
 * and can't renew itself ("meta-access-ending", "access-ending", with `until`: when it ends, ISO). Absent: nothing known to say beyond
 * `status` and `lastError` (rows an older version marked).
 */
export type ConnectionProblem = { cause: AccountProblemId; until?: string };

/**
 * Why an attempt to connect failed, where no cause above says it: `?connectProblem=<id>` on the way back from a
 * provider, and `connectProblem` in the connect routes' error answers. Both also carry causes from ACCOUNT_PROBLEMS (a
 * store that refuses its token, `ours`). `bell`: whether the person who tried is notified, once, or never.
 */
export const CONNECT_PROBLEMS = {
  "connect-cancelled": { text: "Nothing was connected: access wasn't allowed. Press Connect to try again.", bell: "never" },
  "connect-refused": { text: "Nothing was connected: the platform refused. Press Connect to try again.", bell: "once" },
  "connect-permission-missing": { text: "A permission was left off. Connect again and leave everything ticked.", bell: "once" },
  "connect-no-account": { text: "This login has no account we can use here. Sign in with the one that has.", bell: "once" },
  "connect-expired": { text: "This connect link expired or was already used. Press Connect to start again.", bell: "once" },
  "connect-signed-out": { text: "You were signed out. Press Connect to start again.", bell: "never" },
  "connect-not-allowed": { text: "You can't connect accounts for this business. Ask someone who manages connections.", bell: "never" },
  "connect-no-answer": { text: "The platform didn't answer. Try again in a few minutes.", bell: "once" },
  "connect-daily-limit": { text: "You've connected Google Ads too many times today. Try again tomorrow.", bell: "once" },
  "connect-too-many-accounts": { text: "This login can see too many ad accounts. Use one that has only this business's accounts.", bell: "once" },
  // What one platform says exactly; the server's own message is this very sentence (cantConnect, providers.ts).
  "connect-youtube-permission": { text: "Google didn't grant YouTube access. Connect again and allow YouTube to upload videos and see your channel.", bell: "once" },
  "connect-google-ads-permission": { text: "Google didn't grant Google Ads access. Connect again and allow access to your Google Ads accounts.", bell: "once" },
  "connect-meta-ads-permission": { text: "Meta didn't grant ad access. Connect again and allow access to your ad accounts.", bell: "once" },
  "connect-no-youtube-channel": { text: "This Google account has no YouTube channel. Create one on youtube.com, then connect again.", bell: "once" },
  "connect-no-google-ads": { text: "This Google login has no Google Ads accounts.", bell: "once" },
  "connect-no-meta-ads": { text: "This Meta login has no active ad accounts. Sign in with the account that runs your ads.", bell: "once" },
  "connect-no-page": { text: "No Facebook Pages were granted. Connect again and tick your Page.", bell: "once" },
  "connect-no-linkedin-page": { text: "This LinkedIn login can't post to any company Page. Sign in with someone who is an admin or a content admin of the Page.", bell: "once" },
  "connect-too-many-pages": { text: "This LinkedIn login can post to too many company Pages to connect them all at once. Connect on the website, where you can choose.", bell: "once" },
  "connect-no-business-profile": { text: "This Google account doesn't manage a Business Profile. Sign in with the account that does.", bell: "once" },
  // Our own daily share of Google Ads, not the person's tries (connect-daily-limit).
  "connect-google-ads-allowance": { text: "Nothing was connected: we've asked Google Ads as much as we may today. Try again tomorrow.", bell: "once" },
  "connect-x-one-account": { text: "This business already has an X account connected. Disconnect it first, then connect the other one.", bell: "once" },
  "connect-x-daily-limit": { text: "You've connected X too many times today. Try again tomorrow.", bell: "once" },
  "connect-other-store": { text: "AskCart answered for a different store. Open the right store in Shopify, then connect again.", bell: "once" },
} as const satisfies Record<string, { text: string; bell: "once" | "never" }>;
/** LinkedIn while it can't be connected: it hasn't approved our app, or it is switched off. */
export const LINKEDIN_NOT_YET = "Connecting isn't available yet. You can still write and approve LinkedIn posts, and post them by hand.";
export type ConnectProblemId = keyof typeof CONNECT_PROBLEMS;
/** What `connectProblem` can hold. */
export type ConnectFailureId = ConnectProblemId | AccountProblemId;

/** Whether an id from an address or an answer is one this version knows (own keys only: "constructor" isn't one). */
export const isConnectFailure = (id: unknown): id is ConnectFailureId =>
  typeof id === "string" && (Object.hasOwn(CONNECT_PROBLEMS, id) || Object.hasOwn(ACCOUNT_PROBLEMS, id));

/**
 * A cause's sentence, with the provider's name filled in; undefined for an id this version doesn't know (a stored one).
 * `date`: the day access ends, already in the reader's format ("20 December"); without it the sentence says "soon".
 */
export const problemText = (id: ConnectFailureId, provider: string, date?: string): string | undefined =>
  (({ ...ACCOUNT_PROBLEMS, ...CONNECT_PROBLEMS }) as Record<string, { text: string } | undefined>)[id]?.text.replace("{provider}", provider).replace("{date}", date ? `on ${date}` : "soon");
