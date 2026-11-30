import { describe, expect, it } from "vitest";
import { probeMp4, ProbeRefused } from "@/server/youtube/mp4-probe";
import { youtubeClipProblem } from "@/shared";

import { box, ftyp, moov, mvhd, trak, u32, u64, zeros } from "./fixtures/mp4";

/** A reader over a buffer that counts what it was asked for. */
function reader(file: Buffer) {
  const asked = { bytes: 0, calls: 0 };
  return { asked, size: file.length, read: async (s: number, e: number) => (asked.calls++, (asked.bytes += e - s), new Uint8Array(file.subarray(s, e))) };
}

describe("probeMp4: duration and size from the container header, by ranged reads", () => {
  it("reads a moov at the start", async () => {
    const file = Buffer.concat([ftyp, moov(mvhd(1000, 125_500), trak("vide", 1080, 1920), trak("soun")), box("mdat", zeros(5000))]);
    const r = reader(file);
    expect(await probeMp4(r.size, r.read)).toEqual({ durationSec: 125.5, width: 1080, height: 1920, videoTracks: 1, audioTracks: 1 });
  });

  it("reads a moov at the end after a 2 GB mdat without touching the media", async () => {
    const moovBox = moov(mvhd(600, 600 * 3000, 1), trak("vide", 1920, 1080));
    const mdatHead = Buffer.concat([u32(1), Buffer.from("mdat", "latin1"), u64(2_000_000_000)]);
    const moovAt = ftyp.length + 2_000_000_000;
    const size = moovAt + moovBox.length;
    const asked = { bytes: 0 };
    const read = async (s: number, e: number) => {
      asked.bytes += e - s;
      const out = Buffer.alloc(e - s);
      const put = (src: Buffer, at: number) => {
        for (let i = Math.max(s, at); i < Math.min(e, at + src.length); i++) out[i - s] = src[i - at];
      };
      put(ftyp, 0);
      put(mdatHead, ftyp.length);
      put(moovBox, moovAt);
      return new Uint8Array(out);
    };
    expect(await probeMp4(size, read)).toMatchObject({ durationSec: 3000, width: 1920, height: 1080, videoTracks: 1, audioTracks: 0 });
    expect(asked.bytes).toBeLessThan(10_000);
  });

  it("turns a quarter-rotated phone clip upright", async () => {
    const r = reader(Buffer.concat([ftyp, moov(mvhd(1000, 30_000), trak("vide", 1920, 1080, true)), box("mdat")]));
    expect(await probeMp4(r.size, r.read)).toMatchObject({ width: 1080, height: 1920 });
  });

  it("reads a QuickTime file that starts with wide and mdat", async () => {
    const r = reader(Buffer.concat([box("wide"), box("mdat", zeros(100)), moov(mvhd(600, 6000), trak("vide", 640, 480))]));
    expect(await probeMp4(r.size, r.read)).toMatchObject({ durationSec: 10, width: 640 });
  });

  it.each([
    ["not an MP4 or MOV", Buffer.concat([Buffer.from("RIFF\0\0\0\0AVI LIST", "latin1"), zeros(40)])],
    ["no moov", Buffer.concat([ftyp, box("mdat", zeros(100))])],
    ["a fragmented MP4 (durations live in the fragments)", Buffer.concat([ftyp, moov(mvhd(1000, 0), box("mvex", zeros(8)), trak("vide", 1080, 1920)), box("moof", zeros(8))])],
    ["an unknown duration", Buffer.concat([ftyp, moov(mvhd(0, 1000), trak("vide", 1080, 1920))])],
    ["a box that runs past the end", Buffer.concat([ftyp, u32(9999), Buffer.from("moov", "latin1"), zeros(20)])],
    ["a box smaller than its header", Buffer.concat([ftyp, u32(4), Buffer.from("free", "latin1")])],
  ])("refuses %s rather than guess", async (_what, file) => {
    const r = reader(file);
    await expect(probeMp4(r.size, r.read)).rejects.toBeInstanceOf(ProbeRefused);
  });

  it("refuses a moov too large to read safely", async () => {
    const head = Buffer.concat([u32(200 * 1024 * 1024), Buffer.from("moov", "latin1")]);
    const size = ftyp.length + 200 * 1024 * 1024;
    const read = async (s: number, e: number) => {
      if (e - s > 1024) throw new Error("read the moov");
      const all = Buffer.concat([ftyp, head]);
      return new Uint8Array(Buffer.concat([all, zeros(Math.max(0, e - all.length))]).subarray(s, e));
    };
    await expect(probeMp4(size, read)).rejects.toBeInstanceOf(ProbeRefused);
  });
});

describe("youtubeClipProblem: what a YouTube upload may be", () => {
  const ok = { durationSec: 1800, width: 1920, height: 1080, videoTracks: 1, audioTracks: 1 };
  it("takes up to 60 minutes", () => {
    expect(youtubeClipProblem(ok)).toBeNull();
    expect(youtubeClipProblem({ ...ok, durationSec: 3600 })).toBeNull();
    expect(youtubeClipProblem({ ...ok, durationSec: 3601 })).toMatch(/60 minutes/);
  });
  it("needs exactly one video track, at most one audio track, a sane size", () => {
    expect(youtubeClipProblem({ ...ok, videoTracks: 0 })).toMatch(/video track/);
    expect(youtubeClipProblem({ ...ok, videoTracks: 2 })).toMatch(/video track/);
    expect(youtubeClipProblem({ ...ok, audioTracks: 2 })).toMatch(/audio track/);
    expect(youtubeClipProblem({ ...ok, width: 100 })).toMatch(/240/);
    expect(youtubeClipProblem({ ...ok, width: 8000 })).toMatch(/7680/);
    expect(youtubeClipProblem({ ...ok, durationSec: 0 })).toMatch(/couldn't/);
  });
});
