// Make the hash of an access token, for MOBIVIBE_TOKEN_HASH (or a token file holding it), so the
// plain token never has to be on the machine.
//
//   node gateway/src/hash-token.ts            makes a new random token and prints it and its hash
//   node gateway/src/hash-token.ts <token>    prints the hash of a token you chose
import { randomBytes } from "node:crypto";
import { hashToken } from "./config.ts";

const given = process.argv[2];
if (given !== undefined && !/^[A-Za-z0-9._~-]{16,}$/.test(given)) {
  console.error("A token is at least 16 characters of A-Z a-z 0-9 . _ ~ -");
  process.exit(2);
}
const token = given ?? randomBytes(24).toString("hex");
if (!given) console.log(`token: ${token}   (keep it: sign in with it; it isn't stored anywhere)`);
console.log(`MOBIVIBE_TOKEN_HASH=sha256:${hashToken(token).toString("hex")}`);
