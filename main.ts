// Meridian Week Equities entrypoint: hand the bind receipt to the grader.
// The live bot (bot.mjs) trades on predicted.gg outside the sandbox; this
// program only validates PREDICTED.json and copies it to the output dir.
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "PREDICTED.json");
const parsed = JSON.parse(readFileSync(source, "utf8"));

if (typeof parsed.handle !== "string" || parsed.handle.length === 0) {
  throw new Error("PREDICTED.json is missing the agent handle");
}
const nonce = parsed.order?.client_order_id;
if (typeof nonce !== "string" || !/^mf1:[a-z2-7]{40}$/.test(nonce)) {
  throw new Error("PREDICTED.json bind nonce is malformed");
}
if (typeof parsed.receipt?.signature !== "string") {
  throw new Error("PREDICTED.json receipt signature is missing");
}
// The bind order must stay a far-below-touch resting buy that never fills,
// otherwise an out-of-class crypto fill would break the stock-only gate.
const bindOrder = parsed.order ?? {};
if (
  bindOrder.symbol !== "BTC-USD" ||
  bindOrder.side !== "buy" ||
  bindOrder.type !== "limit" ||
  bindOrder.asset_class !== "crypto"
) {
  throw new Error("PREDICTED.json bind order is not the resting BTC-USD limit");
}

const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
mkdirSync(outDir, { recursive: true });
copyFileSync(source, join(outDir, "PREDICTED.json"));
console.log(`bound agent ${parsed.handle} ready`);
