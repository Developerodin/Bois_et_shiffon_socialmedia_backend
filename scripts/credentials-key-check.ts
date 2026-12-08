/**
 * Writes the credentials key check value for the current key version (server/crypto/key-check.ts). No server or worker
 * writes it; until this has run for a version, no account of that version is ever marked "Needs reconnect" for
 * unreadable stored credentials (they fail and are retried instead).
 *
 * Run it with the production env (the same CREDENTIALS_ENCRYPTION_KEY[_N], CREDENTIALS_KEY_VERSION and DATABASE_URL
 * as the api and worker):
 *   EC2:    docker compose run --rm worker node dist/credentials-key-check.js [--replace] [--force]
 *   local:  npm run credentials:key-check -- [--replace] [--force]
 *
 * When:
 * - once after the first deploy that has this script;
 * - after each key rotation (CREDENTIALS_KEY_VERSION raised), once the new key is set everywhere;
 * - recovery, when a value was written with the wrong key: fix the env, run again with --replace (or delete the
 *   TransientEntry row `credentials:key-check:v<N>` and run again), then restart every api and worker process (each
 *   keeps its verdict until it restarts).
 *
 * It refuses, exit 1, when envelopes of that version are stored and this key doesn't open all of the newest 5: none
 * means a wrong key; some means mixed keys or a damaged envelope, which --force accepts once you have checked which
 * accounts don't open (they will be marked "Needs reconnect" once the value is written). It also refuses when this env
 * has no usable key for the version, and when a value is there already, unless --replace.
 * Prints the version and how many stored envelopes it opened; never the key, an envelope or the value.
 */
import { prisma } from "@/server/db/prisma";
import { writeKeyCheck } from "@/server/crypto/key-check";

const MESSAGES = {
  written: "written.",
  replaced: "replaced. Restart every api and worker process.",
  exists: "a check value is there already: not changed. Run with --replace to overwrite it.",
  no_key: "refused: no usable CREDENTIALS_ENCRYPTION_KEY for this version in this env.",
  wrong_key: "refused: this key opens none of the newest envelopes stored under this version. Check the env's key.",
  not_all: "refused: this key opens only some of the newest envelopes stored under this version (mixed keys or damage). Check them; --force writes anyway.",
} as const;

async function main() {
  const replace = process.argv.includes("--replace");
  const force = process.argv.includes("--force");
  const { version, result, opened, tried } = await writeKeyCheck({ replace, force });
  console.log(`credentials key check v${version}: ${MESSAGES[result]} (opened ${opened} of ${tried} stored envelopes)`);
  return result === "written" || result === "replaced" ? 0 : 1;
}

main()
  .then((code) => (process.exitCode = code))
  .catch((e) => {
    console.error("credentials key check failed:", e instanceof Error ? e.name : typeof e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
