/**
 * The brand's zone as every endpoint gives it (owner, 2026-12-04: times show the brand zone first, the viewer's own
 * beside it when different). `timeZone` is always a real IANA zone: the brand's, or UTC when it never set one (or a
 * stored one no runtime knows). `timeZoneSet` false = that UTC is the fallback: the apps say so and offer to set it.
 * The server judges brand-local days and times (the Planner's 09:00, "today", same-day checks) in this same zone.
 */
export type BrandZoneDto = { timeZone: string; timeZoneSet: boolean };

/**
 * Zones ICU (Node, Chrome) still names by their older, CLDR spelling → today's IANA name (owner, 2026-12-04: store and
 * show "Asia/Kolkata", not "Asia/Calcutta"). Only renames of the same zone, never tzdata links that merge two zones.
 * Every value is a name Intl accepts that resolves back to its key (tests/brand-zone.test.ts); add a pair when an ICU
 * update reports another old name.
 */
export const RENAMED_ZONES: Readonly<Record<string, string>> = {
  "Africa/Asmera": "Africa/Asmara",
  "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
  "America/Catamarca": "America/Argentina/Catamarca",
  "America/Coral_Harbour": "America/Atikokan",
  "America/Cordoba": "America/Argentina/Cordoba",
  "America/Godthab": "America/Nuuk",
  "America/Indianapolis": "America/Indiana/Indianapolis",
  "America/Jujuy": "America/Argentina/Jujuy",
  "America/Louisville": "America/Kentucky/Louisville",
  "America/Mendoza": "America/Argentina/Mendoza",
  "Asia/Calcutta": "Asia/Kolkata",
  "Asia/Katmandu": "Asia/Kathmandu",
  "Asia/Rangoon": "Asia/Yangon",
  "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Atlantic/Faeroe": "Atlantic/Faroe",
  "Europe/Kiev": "Europe/Kyiv",
  "Pacific/Enderbury": "Pacific/Kanton",
  "Pacific/Ponape": "Pacific/Pohnpei",
  "Pacific/Truk": "Pacific/Chuuk",
};

/** A zone by today's IANA name ("Asia/Calcutta" → "Asia/Kolkata"); any other name as given. */
export const modernZoneName = (zone: string): string => RENAMED_ZONES[zone] ?? zone;
