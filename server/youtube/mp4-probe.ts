/**
 * Duration, picture size and track counts of an MP4 or MOV, read from its container header (the moov box) with a few
 * ranged reads, never the whole file: a 2 GB upload costs a handful of 16-byte reads plus the moov itself, wherever it
 * sits (at the start of a "fast start" file, at the end of a phone recording).
 *
 * It refuses (ProbeRefused, a plain message) whatever it can't measure for certain rather than guess: not an
 * ISO-BMFF/QuickTime file, no moov, a fragmented MP4 (its length lives in the fragments), a box that doesn't fit, an
 * unknown duration. ffprobe is still what checks story clips (stories/probe.ts); this exists because ffprobe would need
 * the file on disk.
 */
export type Mp4Meta = { durationSec: number; width: number; height: number; videoTracks: number; audioTracks: number };
/** Bytes [start, end) of the file. */
export type RangeReader = (start: number, end: number) => Promise<Uint8Array>;

export class ProbeRefused extends Error {}

const UNREADABLE = "That clip couldn't be measured. Export it again as an MP4 (H.264) and upload it again.";
/** A moov is the file's index: tens of kB to a few MB even for an hour. Past this it isn't read (memory). */
const MOOV_MAX = 64 * 1024 * 1024;
/** Top-level boxes a real file has a handful of; a walk this long is a malformed or hostile file. */
const MAX_TOP_BOXES = 1000;
/** The first box of an MP4 or a QuickTime movie. */
const FIRST = new Set(["ftyp", "wide", "free", "skip", "mdat", "moov", "pnot", "uuid"]);

const refuse = (detail?: string): never => {
  throw new ProbeRefused(detail ?? UNREADABLE);
};
const typeOf = (b: Uint8Array, at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
const printable = (t: string) => /^[\x20-\x7e]{4}$/.test(t);

type Box = { type: string; start: number; size: number; header: number };

/** The box header at `at` of a buffer: size 1 = a 64-bit size after the type, 0 = up to `end`. */
function header(b: DataView, at: number, end: number): Box {
  if (end - at < 8) refuse();
  let size = b.getUint32(at);
  const type = typeOf(new Uint8Array(b.buffer, b.byteOffset, b.byteLength), at + 4);
  if (!printable(type)) refuse();
  let head = 8;
  if (size === 1) {
    if (end - at < 16) refuse();
    const big = b.getBigUint64(at + 8);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) refuse();
    size = Number(big);
    head = 16;
  } else if (size === 0) size = end - at;
  if (size < head || at + size > end) refuse();
  return { type, start: at, size, header: head };
}

/** The children of a box held in `buf`, from `from` to `to`. */
function* children(buf: DataView, from: number, to: number): Generator<Box> {
  let n = 0;
  for (let at = from; at < to; ) {
    if (++n > 10_000) refuse();
    const b = header(buf, at, to);
    yield b;
    at += b.size;
  }
}

const view = (u: Uint8Array) => new DataView(u.buffer, u.byteOffset, u.byteLength);

export async function probeMp4(size: number, read: RangeReader): Promise<Mp4Meta> {
  if (!(size > 16)) refuse();
  let moov: Uint8Array | null = null;
  let at = 0;
  for (let n = 0; at < size; n++) {
    if (n >= MAX_TOP_BOXES) refuse();
    const head = await read(at, Math.min(at + 16, size));
    const box = header(view(head), 0, size - at);
    if (n === 0 && !FIRST.has(box.type)) refuse("That isn't an MP4 or MOV video.");
    if (box.type === "moov") {
      if (box.size > MOOV_MAX) refuse();
      moov = await read(at, at + box.size);
      if (moov.length !== box.size) refuse();
      // Done: the first index is the one players read. Walking on would cost a read per box of a fragmented file.
      break;
    }
    at += box.size;
  }
  if (!moov) refuse("That video has no index (moov), so its length can't be read. Export it again as an MP4.");
  return parseMoov(view(moov!));
}

function parseMoov(m: DataView): Mp4Meta {
  const top = header(m, 0, m.byteLength);
  let durationSec: number | null = null;
  let videoTracks = 0;
  let audioTracks = 0;
  let size: { width: number; height: number } | null = null;
  for (const b of children(m, top.start + top.header, top.size)) {
    const body = b.start + b.header;
    if (b.type === "mvex") refuse("That video is a fragmented MP4, whose length can't be read in advance. Export it again as a regular MP4.");
    if (b.type === "mvhd") {
      const v = m.getUint8(body);
      const [timescale, duration] =
        v === 1 ? [m.getUint32(body + 20), Number(m.getBigUint64(body + 24))] : [m.getUint32(body + 12), m.getUint32(body + 16)];
      if (!timescale || !duration || (v === 0 && duration === 0xffffffff)) refuse();
      durationSec = duration / timescale;
    }
    if (b.type === "trak") {
      let handler = "";
      let dims: { width: number; height: number } | null = null;
      for (const t of children(m, body, b.start + b.size)) {
        const tb = t.start + t.header;
        if (t.type === "tkhd") {
          const base = tb + (m.getUint8(tb) === 1 ? 36 : 24) + 16; // after the times, ids and durations, then layer/volume
          if (base + 44 > t.start + t.size) refuse();
          const a = m.getInt32(base);
          const d = m.getInt32(base + 16);
          const w = Math.round(m.getUint32(base + 36) / 0x10000);
          const h = Math.round(m.getUint32(base + 40) / 0x10000);
          // A quarter turn (a = d = 0 in the display matrix) shows it the other way up, as phones record upright clips.
          dims = a === 0 && d === 0 ? { width: h, height: w } : { width: w, height: h };
        }
        if (t.type === "mdia") {
          for (const x of children(m, tb, t.start + t.size)) {
            if (x.type === "hdlr" && x.size >= x.header + 12) handler = typeOf(new Uint8Array(m.buffer, m.byteOffset, m.byteLength), x.start + x.header + 8);
          }
        }
      }
      if (handler === "vide") {
        videoTracks++;
        size ??= dims;
      }
      if (handler === "soun") audioTracks++;
    }
  }
  if (durationSec === null || !Number.isFinite(durationSec) || !size) refuse();
  return { durationSec: durationSec!, width: size!.width, height: size!.height, videoTracks, audioTracks };
}
