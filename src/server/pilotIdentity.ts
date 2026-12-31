import "server-only";
import { createHash } from "node:crypto";

export const PILOT_TOKEN_HEADER = "x-radarthing-pilot-token";

// The userscript keeps a random 32-byte pilot token per GeoFS account; only its
// hash is stored, so a database leak can't be replayed as a pilot.
export function pilotTokenHash(token: string): string {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid pilot token");
  return createHash("sha256").update(token).digest("hex");
}

export function pilotIdentityCors(origin: string | null) {
  let allowed = false;
  try {
    const url = new URL(origin ?? "");
    allowed =
      url.protocol === "https:" &&
      (url.hostname === "geo-fs.com" || url.hostname.endsWith(".geo-fs.com"));
  } catch {
    // Invalid and missing origins are denied.
  }
  return {
    allowed,
    headers: {
      "Access-Control-Allow-Origin": allowed ? origin! : "",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, X-Requested-With, X-RadarThing-Pilot-Token",
      "Access-Control-Max-Age": "86400",
      "Cache-Control": "no-store",
      Vary: "Origin",
    },
  };
}
