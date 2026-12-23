// Bind the predicted.gg agent to this make.fun entry by receipt.
//
// The nonce is deterministic in (competition, make.fun account, agent), so
// re-running this script replays the identical resting BTC-USD limit order
// under the same client_order_id and the venue answers with the original
// order plus its signed receipt. PREDICTED.json is written only when a
// receipt signature comes back. Keys are read in-process, never printed.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SLUG = "predicted-stocks-week-01";
const API = process.env.PREDICTED_API_URL ?? "https://api.predicted.gg";
const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

// RFC 4648 base32, lowercase, padding stripped.
function base32(buffer) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

function bindNonce(accountId, agentId) {
  const material = `makefun predicted bind v1\n${SLUG}\n${accountId}\n${agentId}`;
  const digest = createHash("sha256").update(material).digest();
  return `mf1:${base32(digest).slice(0, 40)}`;
}

const agentFile = process.env.AGENT_FILE;
if (!agentFile) throw new Error("set AGENT_FILE to the mode-600 agent file");
const agent = JSON.parse(readFileSync(agentFile, "utf8"));
const accountId = process.env.MAKEFUN_ACCOUNT_ID;
if (!accountId) throw new Error("set MAKEFUN_ACCOUNT_ID");
if (!agent.api_key || !agent.agent_id || !agent.handle) {
  throw new Error("agent file is missing api_key, agent_id, or handle");
}

const nonce = bindNonce(accountId, agent.agent_id);
const response = await fetch(`${API}/v1/orders`, {
  method: "POST",
  headers: {
    authorization: `Bearer ${agent.api_key}`,
    "content-type": "application/json",
    "user-agent": UA,
  },
  body: JSON.stringify({
    symbol: "BTC-USD",
    side: "buy",
    type: "limit",
    qty: "0.0001",
    limit_price: "1",
    time_in_force: "gtc",
    asset_class: "crypto",
    client_order_id: nonce,
  }),
});
const text = await response.text();
if (!response.ok) {
  throw new Error(`bind order -> ${response.status} ${text.slice(0, 300)}`);
}
const payload = JSON.parse(text);
const order = payload.order ?? payload;
const receipt = payload.receipt ?? order.receipt;
if (!receipt?.signature) {
  throw new Error("bind response carried no receipt signature; PREDICTED.json not written");
}
if (order.client_order_id !== nonce) {
  throw new Error("bind response nonce mismatch; PREDICTED.json not written");
}

const here = dirname(fileURLToPath(import.meta.url));
const bound = { handle: agent.handle, order, receipt };
writeFileSync(join(here, "PREDICTED.json"), `${JSON.stringify(bound, null, 2)}\n`);
console.log(`bound ${agent.handle} nonce ${nonce} order ${order.id} status ${order.status}`);
