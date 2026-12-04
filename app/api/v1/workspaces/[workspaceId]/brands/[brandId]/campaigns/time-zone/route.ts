import type { BrandRouteParams } from "@/server/api/brand-route";
import { PUT as setBrandZone } from "../../time-zone/route";

/** Set the brand timezone from the Campaigns section: the brand's own time-zone route (.../time-zone), same rules. */
export async function PUT(request: Request, context: { params: Promise<BrandRouteParams> }) {
  return setBrandZone(request, context);
}
