/** Tiny ISO-BMFF (MP4/MOV) files for the container probe's tests: just the boxes it reads. */
export const box = (type: string, ...payload: Uint8Array[]) => {
  const body = Buffer.concat(payload);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};
export const u32 = (...n: number[]) => {
  const b = Buffer.alloc(4 * n.length);
  n.forEach((v, i) => b.writeUInt32BE(v >>> 0, 4 * i));
  return b;
};
export const u64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};
export const zeros = (n: number) => Buffer.alloc(n);

export const mvhd = (timescale: number, duration: number, version = 0) =>
  version === 0 ? box("mvhd", u32(0, 0, 0, timescale, duration), zeros(80)) : box("mvhd", u32(0x01000000), u64(0), u64(0), u32(timescale), u64(duration), zeros(80));
/** tkhd v0 with an identity (or quarter-turn) display matrix and a width × height in 16.16. */
export const tkhd = (w: number, h: number, quarterTurn = false) => {
  const matrix = quarterTurn ? u32(0, 0x10000, 0, 0xffff0000, 0, 0, 0, 0, 0x40000000) : u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);
  return box("tkhd", u32(0x00000003, 0, 0, 1, 0, 0), zeros(16), matrix, u32(w * 0x10000, h * 0x10000));
};
export const hdlr = (kind: string) => box("hdlr", u32(0, 0), Buffer.from(kind, "latin1"), zeros(12), Buffer.from("x\0"));
export const trak = (kind: "vide" | "soun", w = 0, h = 0, turn = false) => box("trak", tkhd(w, h, turn), box("mdia", box("mdhd", zeros(24)), hdlr(kind)));
export const ftyp = box("ftyp", Buffer.from("isom", "latin1"), u32(512), Buffer.from("isomiso2mp41", "latin1"));
export const moov = (...children: Buffer[]) => box("moov", ...children);

/** A whole small file: ftyp, the index, then the media. */
export const mp4 = (o: { seconds: number; width: number; height: number; audio?: boolean }) =>
  Buffer.concat([ftyp, moov(mvhd(1000, Math.round(o.seconds * 1000)), trak("vide", o.width, o.height), ...(o.audio === false ? [] : [trak("soun")])), box("mdat", zeros(1000))]);
