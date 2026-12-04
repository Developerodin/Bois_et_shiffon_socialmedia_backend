import { Zip, ZipPassThrough } from "fflate";

/** One file of a download: fetched from a (signed) link, or written from text. `label` names a fetched one in errors. */
export type ZipEntry = { name: string; url: string; label: string } | { name: string; text: string };

/**
 * A zip of `entries`, in order, stored without compression and streamed one file at a time (a story's frames and
 * steps, a manual post's pictures and text). A file that can't be fetched fails the stream.
 * ponytail: chunks are enqueued without waiting for the reader; a 100 MB clip sits in memory if the client is slow.
 */
export function zipStream(entries: readonly ZipEntry[]) {
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const zip = new Zip((err, chunk, final) => {
        if (err) return controller.error(err);
        controller.enqueue(chunk);
        if (final) controller.close();
      });
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        for (const e of entries) {
          const file = new ZipPassThrough(e.name);
          if ("text" in e) {
            zip.add(file);
            file.push(new TextEncoder().encode(e.text), true);
            continue;
          }
          const res = await fetch(e.url, { signal: AbortSignal.timeout(60_000) });
          if (!res.ok || !res.body) throw new Error(`${e.label} unavailable`);
          zip.add(file);
          reader = res.body.getReader();
          for (let r = await reader.read(); !r.done; r = await reader.read()) file.push(r.value);
          file.push(new Uint8Array(0), true);
        }
        zip.end();
      } catch (e) {
        await reader?.cancel().catch(() => null);
        controller.error(e);
      }
    },
  });
}
