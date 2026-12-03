# Tomorrow (2026-12-04): strict approved-media rule for non-Studio Reels
Owner decision 2026-12-03. Separate change: not part of the carousel or date merges.

| Scenario | Expected |
|---|---|
| Video recorded in approved draft | Allow publishing |
| Different video supplied at publish time | Reject |
| Video from older draft version | Reject |
| Video changed after approval | Require new approval |
| Video from another brand/workspace | Reject |
| No video recorded in draft | Refuse publishing |
| Approved video unavailable | Stop and request correction |

Requirements:
1. Record the exact video asset (not just a URL) in the initial draft version.
2. Tie it to the approved post version / approval record.
3. Server validates asset + version + workspace + brand immediately before publishing.
4. Reject arbitrary video URLs sent through direct API calls.
5. A video change = new version + Quality re-run + re-approval.
6. Preserve Studio Reels and non-Studio publishing. Do NOT disable Reels publishing as a shortcut.

Tests: direct API requests, stale versions, cross-brand assets, missing video records, publish retries. No real publishing. Local Docker DB only.
