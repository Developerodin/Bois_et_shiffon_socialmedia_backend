/**
 * The brand's zone as every endpoint gives it (owner, 2026-12-04: times show the brand zone first, the viewer's own
 * beside it when different). `timeZone` is always a real IANA zone: the brand's, or UTC when it never set one (or a
 * stored one no runtime knows). `timeZoneSet` false = that UTC is the fallback: the apps say so and offer to set it.
 * The server judges brand-local days and times (the Planner's 09:00, "today", same-day checks) in this same zone.
 */
export type BrandZoneDto = { timeZone: string; timeZoneSet: boolean };
