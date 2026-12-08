# Social Post Preview workspace (2026-12-08, branch `post-preview`, server + web)

Owner brief: `backups/sma-preview/owner-brief.md`. Today's cut: shell, Instagram (feed, carousel, Reels, Stories), Facebook Pages, Pinterest. Threads, LinkedIn, X and YouTube come in a later branch.

## As built (supersedes the sections below where they differ)

The sections below are the plan as first written. After the plan review and the pre-merge review it was built as
follows:

- **Text on the server only.** `shared/publish-content.ts` holds `publishContent` (`{ channel, text, title, altText,
  link, mediaKeys, videoKey }`: no `provider`, no `frames`), `platformFields` and `payloadText`.
  `executePublication` sends `payloadText(publishContent(...))`. The web never builds the text: the server returns
  `text` and `fields` (`PlatformFields`) for a saved version (GET) and for an unsaved draft (POST, merged over the
  latest saved body as saving would merge it).
- **No `channel=` parameter.** The page is `/calendar/[postId]/preview?v=&account=&device=`; the account switcher lists
  only the post's own platform's active accounts, and only to people who publish or approve.
- **Version states** are `approvedCurrent`, `approvedEarlier` and `none` (no `latest` state; `latest` is a flag on the
  chosen version). The latest version is never `approvedEarlier`.
- **Unsaved draft:** the editor's button stores the draft in `sessionStorage` under a one-shot key and opens the
  preview in a new tab (opener cleared); the page POSTs it. A blocked pop-up says so under the button.
- **Media:** `PictureStage` (shared with the drawer's MediaStage) keys each picture on its media key; after a failed
  load the preview re-fetches once and bumps `nonce` so the picture takes the fresh link; a second failure shows the
  placeholder. A reel shows its own video (`#t=0.1`), never the cover.
- **Attempts:** the preview and the drawer say which version a scheduled or published attempt carries.
- **Entry points:** the drawer link above Approve and Schedule, the editor, and an eye link per post in the calendar
  day popover (all behind `posteditor`).
- **Story:** no Copy text (a story posts frames only).
- API: `docs/API_CONTRACTS.md` "Post Preview". Components: `docs/DESIGN_SYSTEM.md` (`PictureStage`,
  `StoryFrameStrip`, the Post Preview registry).

## What exists (and is reused)

- `shared/channel-spec.ts` `CHANNEL_SPEC`: limits, media kinds, alt text, notPosted. `shared/post-text.ts` `postText`: the posted text.
- `server/services/publishing.ts`: `approvedMedia`, `pinTitleOf`, `pinDestination`; `executePublication` assembles the publisher payload inline (line ~1192); `releaseState` already returns `posted` (text, Pin title and link) for the drawer.
- `server/integrations/publishers.ts` `PUBLISHERS`: what each platform is sent (META: photo `caption` or feed `message`, never a link; INSTAGRAM: `caption`, `alt_text`, carousel children in order, REELS `video_url`; PINTEREST: `title` and `description` cut to the spec caps, `alt_text`, `link`, one image).
- Approval only ever covers the LATEST version (`currentApproval`): an approved v2 under a newer v3 no longer publishes; v3 is what goes out once approved.
- Web: `PreviewSection`/`MediaStage` (drawer picture stage), `ChannelPostPreview`, `StoryFrames` (content-panels), `useStableSignedUrl`, the editor page (`/calendar/[postId]/edit`).

## 1. Shared publish representation (`shared/publish-content.ts`)

`publishContent({ channel, body, itemTitle, websiteUrl })` returns `PublishContent`:
`{ channel, provider, text, title, altText, link, mediaKeys, videoKey, frames }`, exactly the content fields `executePublication` puts in the `PostPayload` (text = `postText`, title = `pinTitleOf`, link = `pinDestination`, mediaKeys = `approvedMedia`, videoKey on reels and YouTube). `pinTitleOf`, `pinDestination` and `approvedMedia` move to shared (server re-exports them; no caller changes).

Plus `platformFields(content)`: per provider, the fields the publisher actually sends, cut exactly as it cuts them (Pinterest `title`/`description`/`alt_text` slices; Facebook `caption` vs `message`; Instagram `caption` + `alt_text`, none for stories). The preview renders from this, never from the body.

`executePublication` builds its payload from `publishContent` (behaviour unchanged). Parity tests (`tests/publish-content.test.ts`): for each format, run the real `PUBLISHERS[provider]` with a mocked `fetch`, capture the request params, and compare them to `platformFields` (caption, alt text, child order, title, description, link, no Facebook link). Creative notes (hook when not in the caption, slides, script) never appear.

## 2. Server: the preview read

`GET .../content/[contentId]/preview?v=N` (brand.read). One version only, never mixed:
- the version's number, `PublishContent`, `platformFields`, its pictures signed (own keys only, `ownMediaKey`, missing ones as `null` with their key), its video signed (`ownVideoKey`), a story's frames from that version's own body;
- `versions`: each version number with its state: `latest`, `approvedCurrent` (the approval that publishes), `approvedEarlier` (an approval since superseded: does NOT publish), or none;
- readiness (`publishReadiness`, as releaseState words it) only for the latest version; an older version says "not what publishes";
- the destination accounts (displayName) for the provider, the brand's name, scheduled date and zone.
A version number that doesn't exist is a 404. Signing reuses `signedMediaUrl`; the web holds links with `useStableSignedUrl`.

## 3. Web route and shell

`/calendar/[postId]/preview?v=&channel=&account=&device=` (flag `posteditor`, brand.read). Back to post (drawer `postDrawerHref`), Open editor (only when `editorRefusal` is null), Copy text.
- Header: title, platform, format, account, version badge (Approved, publishes / Approved earlier, superseded / Not approved / Unsaved), status.
- Controls: account (the provider's connected accounts; brand name when none), version (where several), device: Mobile, Desktop, Expanded.
- Main: `PlatformFrame` → `InstagramPost` (feed + carousel), `InstagramReel`, `InstagramStory`, `FacebookPost`, `PinterestPin`, one file each under `components/workspace/post-preview/`. A registry `PREVIEWS: Partial<Record<SpecChannel, Component>>` is the extension point; Threads, LinkedIn, X and YouTube fall back to "Preview for this channel comes later" with `ChannelPostPreview`.
- Secondary panel (outside the post): version, media count, readiness (each refusal as the server words it), quality, approval, scheduled date + zone, and the note "accurate composition approximation, not a pixel-identical screenshot".
- Entry points: the drawer (a Preview link in the Preview section heading), the editor page (Preview unsaved: the local body goes to `sessionStorage`, opened in a new tab, labelled Unsaved, text built client-side by the same `publishContent`), the calendar popover where it has room.

## 4. Platform rules

- Instagram feed/carousel: avatar initial, account name, media at the picture's own ratio clamped to 4:5..1.91:1 (contain, no crop), swipe + arrows + dots + "n/total", caption under it with "… more". Reels: 9:16 player with the approved video (poster = first frame), never the Studio cover. Stories: 9:16 frames in sequence with progress bars, taps to advance; no caption.
- Facebook: page avatar and name, the posted text with See more, one picture or text only; no link card (the publisher sends none).
- Pinterest: the picture, title and description as cut by the publisher, the destination domain, the board name (planned board) where set, a visual Save.
- Missing/broken picture: an in-place placeholder with "Picture n couldn't be shown", never another picture. Failed video: "The video couldn't be played".

## Tasks (commit after each)

a. `shared/publish-content.ts` + publisher payload from it + parity tests + sync to web.
b. Server preview route + DB test; web route, shell, controls, panel, entry points.
c. Instagram feed, carousel, Reels, Stories.
d. Facebook. e. Pinterest.
f. Readiness notices, error states, responsive (1440, 1024, 390); Playwright screenshots in `backups/sma-preview/screens`.

## Open questions (recommended answers)

1. Approved v2 under unapproved v3: v3 is what publishes once approved; v2's approval no longer publishes. Default view: the latest version, labelled "Not approved"; v2 selectable, labelled "Approved earlier, superseded". Recommended: yes.
2. Pin title or description over the cap: show it cut as the publisher cuts it, with "Publishing blocked: title over 100" outside. Recommended: yes (the drawer shows it whole; the preview shows what Pinterest would get).
3. Accent: the brief says restrained purple, DESIGN_SYSTEM says no purple (owner). Recommended: follow DESIGN_SYSTEM (ink).
4. Account avatars: connections store no picture. Recommended: an initial on a neutral circle today; a stored avatar later.
