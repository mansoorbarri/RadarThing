import { NextRequest, NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { convex, api } from "~/server/convex";
import {
  PILOT_TOKEN_HEADER,
  pilotIdentityCors,
  pilotTokenHash,
} from "~/server/pilotIdentity";

// GeoFS v4 hides the pilot's Google ID, so the userscript links its GeoFS
// session to a RadarThing account and swaps a pilot token for that ID here.
//   GET    → { status: "linked", googleId, … } | { status: "pending", code } | { status: "none" }
//   POST   { geofsId, callsign } → a fresh link code

function guard(request: NextRequest) {
  const cors = pilotIdentityCors(request.headers.get("origin"));
  if (
    !cors.allowed ||
    request.headers.get("x-requested-with") !== "GeoFS-RadarThing"
  )
    return {
      cors,
      error: NextResponse.json(
        { error: "Forbidden" },
        { status: 403, headers: cors.headers },
      ),
    };
  let tokenHash: string;
  try {
    tokenHash = pilotTokenHash(request.headers.get(PILOT_TOKEN_HEADER) ?? "");
  } catch {
    return {
      cors,
      error: NextResponse.json(
        { error: "Invalid pilot token" },
        { status: 400, headers: cors.headers },
      ),
    };
  }
  return { cors, tokenHash };
}

export function OPTIONS(request: NextRequest) {
  const cors = pilotIdentityCors(request.headers.get("origin"));
  return new NextResponse(null, {
    status: cors.allowed ? 204 : 403,
    headers: cors.headers,
  });
}

export async function GET(request: NextRequest) {
  const { cors, tokenHash, error } = guard(request);
  if (error) return error;
  try {
    const identity = await convex.query(api.geofsLinks.getPilotIdentity, {
      tokenHash,
      systemSecret: process.env.CONVEX_SYSTEM_SECRET!,
    });
    return NextResponse.json(identity, { headers: cors.headers });
  } catch (err) {
    console.error("Pilot identity lookup failed:", err);
    return NextResponse.json(
      { error: "Could not check your RadarThing link" },
      { status: 500, headers: cors.headers },
    );
  }
}

export async function POST(request: NextRequest) {
  const { cors, tokenHash, error } = guard(request);
  if (error) return error;
  let geofsId: string;
  let callsign: string | undefined;
  try {
    const body: unknown = await request.json();
    const record = (body ?? {}) as Record<string, unknown>;
    const rawId = record.geofsId;
    geofsId =
      typeof rawId === "string" || typeof rawId === "number"
        ? String(rawId).trim()
        : "";
    callsign =
      typeof record.callsign === "string" ? record.callsign : undefined;
    if (!/^\d{1,12}$/.test(geofsId)) throw new Error("bad geofsId");
  } catch {
    return NextResponse.json(
      { error: "Sign in to GeoFS first" },
      { status: 400, headers: cors.headers },
    );
  }

  const secret = process.env.CONVEX_SYSTEM_SECRET!;
  const sourceIp = (
    request.headers.get("x-vercel-forwarded-for") ??
    request.headers.get("x-forwarded-for") ??
    "unknown"
  )
    .split(",")[0]!
    .trim();
  const ipHash = createHash("sha256")
    .update(`${secret}:geofs-link:${sourceIp}`)
    .digest("hex");

  try {
    const result = await convex.mutation(api.geofsLinks.startLink, {
      tokenHash,
      geofsId,
      callsign,
      ipHash,
      systemSecret: secret,
    });
    if (result.status === "rate_limited")
      return NextResponse.json(
        { error: "Too many link codes requested; try again in an hour" },
        { status: 429, headers: cors.headers },
      );
    return NextResponse.json(result, { headers: cors.headers });
  } catch (err) {
    console.error("GeoFS link start failed:", err);
    return NextResponse.json(
      { error: "Could not create a link code" },
      { status: 500, headers: cors.headers },
    );
  }
}
