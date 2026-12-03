import { describe, expect, it } from "vitest";
import { publicRefusal, REFUSALS, refusalFromText, scrubRefusal } from "@/shared/publish-refusal";

describe("publish refusals in plain words (shared/publish-refusal)", () => {
  it("words each kind with the platform's name", () => {
    expect(REFUSALS.expired.message("META")).toBe("Facebook's access expired or was withdrawn — reconnect it.");
    expect(REFUSALS.expired.message("THREADS")).toBe("Threads' access expired or was withdrawn — reconnect it.");
    expect(REFUSALS["app-access"].message("INSTAGRAM")).toMatch(/^Instagram needs reconnecting — Meta refused this account for our app/);
    expect(REFUSALS["app-inactive"].message("META")).toBe("Meta has paused our app. Posts to Facebook can't go out until it's active again — nothing to reconnect.");
    expect(REFUSALS["app-inactive"].reconnect).toBe(false);
    expect(REFUSALS["app-inactive"].code).toBe("meta.appInactive");
  });

  it("masks Meta's ids and links, keeping its wording; other providers' text is left alone", () => {
    expect(scrubRefusal("META", "400 (#100) Invalid object 1234567 see https://developers.facebook.com/docs?x=1 for user 98765432")).toBe("400 (#100) Invalid object … see … for user …");
    expect(scrubRefusal("INSTAGRAM", "400 Media 12345 is too small")).toBe("400 Media 12345 is too small");
    expect(scrubRefusal("PINTEREST", "400 Board 1234567890 not found")).toBe("400 Board 1234567890 not found");
  });

  it("reads old rows' text as their kind", () => {
    expect(refusalFromText("META", "400 (#200) Cannot call API for app 1 on behalf of user 2")).toBe("app-access");
    expect(refusalFromText("THREADS", "400 App not active")).toBe("app-inactive");
    expect(refusalFromText("META", "400 Error validating access token: Session has expired")).toBe("expired");
    expect(refusalFromText("PINTEREST", "403 Apps with Trial access may not create Pins in production.")).toBe("pinterest-trial");
    expect(refusalFromText("META", "400 (#200) Subject does not have permission to post videos on this target")).toBeNull();
    expect(refusalFromText("YOUTUBE", "401 Cannot call API for app")).toBeNull();
  });

  it("publicRefusal: a coded row as stored, an old or story row worded, anything else masked", () => {
    const plain = REFUSALS["app-access"].message("META");
    expect(publicRefusal("META", plain, { errorCode: "connection.reconnect" })).toEqual({ error: plain, code: "connection.reconnect" });
    expect(publicRefusal("META", "400 (#200) Cannot call API for app 1234567 on behalf of user 7654321", {})).toEqual({ error: plain, code: "connection.reconnect" });
    expect(publicRefusal("INSTAGRAM", "400 (#200) Cannot call API for app 1234567 on behalf of user 7654321", { story: true, errorCode: "story.refused" }))
      .toEqual({ error: REFUSALS["app-access"].message("INSTAGRAM"), code: "connection.reconnect" });
    expect(publicRefusal("INSTAGRAM", "1 of 3 frames are posted. The next frame wasn't posted (400 (#200) Cannot call API for app 1234567 on behalf of user 7654321).", { story: true, errorCode: "story.partlyPosted" }))
      .toEqual({ error: `1 of 3 frames are posted. ${REFUSALS["app-access"].message("INSTAGRAM")}`, code: "connection.reconnect" });
    expect(publicRefusal("META", "400 (#100) Invalid object 1234567", null)).toEqual({ error: "400 (#100) Invalid object …", code: null });
    expect(publicRefusal("INSTAGRAM", "We couldn't confirm whether it posted (timeout). Check the account before trying again.", { story: true, errorCode: "story.unconfirmed" }).code).toBe("story.unconfirmed");
    expect(publicRefusal("META", null, null)).toEqual({ error: null, code: null });
  });
});
