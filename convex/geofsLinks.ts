import { ConvexError, v } from "convex/values";
import { internalMutation, mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { getCurrentUser, requireSystem } from "./lib/auth";

// GeoFS v4 no longer puts the pilot's Google ID on the page, so the userscript
// links a GeoFS session to a RadarThing account once:
//   1. the userscript makes a secret pilot token and asks for a short code
//   2. the pilot enters that code at radarthing.com/link while signed in
//   3. the userscript swaps its token for the account's googleId
// The googleId stays the pilot ID for flights, ACARS and moderation, so no
// existing data moves.

export const LINK_CODE_TTL_MS = 15 * 60_000;
const LINK_RATE_WINDOW_MS = 60 * 60_000;
const LINK_RATE_LIMIT = 10;
// No 0/O, 1/I/L, so codes survive being read aloud or retyped.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;

const TOKEN_HASH = /^[a-f0-9]{64}$/;
const GEOFS_ID = /^\d{1,12}$/;

function assertTokenHash(tokenHash: string) {
  if (!TOKEN_HASH.test(tokenHash)) throw new Error("Invalid pilot token");
}

export function normalizeLinkCode(code: string) {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function generateLinkCode() {
  const bytes = new Uint8Array(CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let code = "";
  for (const byte of bytes) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  return code;
}

function sanitizeCallsign(callsign?: string) {
  const value = callsign?.trim().slice(0, 40);
  return value || undefined;
}

async function linkForToken(ctx: QueryCtx | MutationCtx, tokenHash: string) {
  return await ctx.db
    .query("geofsLinks")
    .withIndex("by_tokenHash", (q) => q.eq("tokenHash", tokenHash))
    .first();
}

function usableUser(user: Doc<"users"> | null) {
  if (!user || user.isDeleted || !user.googleId) return null;
  return user;
}

async function reserveLinkAttempt(ctx: MutationCtx, ipHash: string) {
  if (!TOKEN_HASH.test(ipHash)) throw new Error("Invalid link source");
  const now = Date.now();
  const current = await ctx.db
    .query("geofsLinkRates")
    .withIndex("by_ipHash", (q) => q.eq("ipHash", ipHash))
    .first();
  if (!current) {
    await ctx.db.insert("geofsLinkRates", {
      ipHash,
      windowStartedAt: now,
      attempts: 1,
    });
    return true;
  }
  if (now - current.windowStartedAt >= LINK_RATE_WINDOW_MS) {
    await ctx.db.patch(current._id, { windowStartedAt: now, attempts: 1 });
    return true;
  }
  if (current.attempts >= LINK_RATE_LIMIT) return false;
  await ctx.db.patch(current._id, { attempts: current.attempts + 1 });
  return true;
}

// Userscript → API route → here. Issues a fresh code for this token.
export const startLink = mutation({
  args: {
    tokenHash: v.string(),
    geofsId: v.string(),
    callsign: v.optional(v.string()),
    ipHash: v.string(),
    systemSecret: v.string(),
  },
  handler: async (ctx, args) => {
    requireSystem(ctx, args.systemSecret);
    assertTokenHash(args.tokenHash);
    if (!GEOFS_ID.test(args.geofsId)) throw new Error("Invalid GeoFS account");

    const existing = await linkForToken(ctx, args.tokenHash);
    if (existing && usableUser(await ctx.db.get(existing.userId)))
      return { status: "linked" as const };

    if (!(await reserveLinkAttempt(ctx, args.ipHash)))
      return { status: "rate_limited" as const };

    const stale = await ctx.db
      .query("geofsLinkRequests")
      .withIndex("by_tokenHash", (q) => q.eq("tokenHash", args.tokenHash))
      .collect();
    for (const request of stale) await ctx.db.delete(request._id);

    let code = generateLinkCode();
    for (let attempt = 0; attempt < 5; attempt++) {
      const clash = await ctx.db
        .query("geofsLinkRequests")
        .withIndex("by_code", (q) => q.eq("code", code))
        .first();
      if (!clash) break;
      code = generateLinkCode();
    }

    const now = Date.now();
    const expiresAt = now + LINK_CODE_TTL_MS;
    await ctx.db.insert("geofsLinkRequests", {
      code,
      tokenHash: args.tokenHash,
      geofsId: args.geofsId,
      callsign: sanitizeCallsign(args.callsign),
      createdAt: now,
      expiresAt,
    });
    return { status: "pending" as const, code, expiresAt };
  },
});

// Userscript → API route → here. Resolves a pilot token to the pilot ID.
export const getPilotIdentity = query({
  args: { tokenHash: v.string(), systemSecret: v.string() },
  handler: async (ctx, args) => {
    requireSystem(ctx, args.systemSecret);
    assertTokenHash(args.tokenHash);

    const link = await linkForToken(ctx, args.tokenHash);
    if (link) {
      const user = usableUser(await ctx.db.get(link.userId));
      if (user)
        return {
          status: "linked" as const,
          googleId: user.googleId!,
          geofsId: link.geofsId,
          discordUsername: user.discordUsername ?? null,
        };
    }

    const request = await ctx.db
      .query("geofsLinkRequests")
      .withIndex("by_tokenHash", (q) => q.eq("tokenHash", args.tokenHash))
      .first();
    if (request && request.expiresAt > Date.now())
      return {
        status: "pending" as const,
        code: request.code,
        expiresAt: request.expiresAt,
      };

    return { status: "none" as const };
  },
});

// The signed-in pilot enters the code shown in GeoFS.
export const claimLink = mutation({
  args: { code: v.string() },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    if (!user || user.isDeleted) throw new ConvexError("Sign in to link GeoFS");
    if (!user.googleId)
      throw new ConvexError(
        "Sign in to RadarThing with Google before linking GeoFS",
      );

    const code = normalizeLinkCode(args.code);
    const request =
      code.length === CODE_LENGTH
        ? await ctx.db
            .query("geofsLinkRequests")
            .withIndex("by_code", (q) => q.eq("code", code))
            .first()
        : null;
    if (!request || request.expiresAt <= Date.now())
      throw new ConvexError(
        "That code is wrong or has expired. Get a new one in GeoFS",
      );

    const existing = await linkForToken(ctx, request.tokenHash);
    if (existing) await ctx.db.delete(existing._id);
    await ctx.db.insert("geofsLinks", {
      userId: user._id,
      geofsId: request.geofsId,
      callsign: request.callsign,
      tokenHash: request.tokenHash,
      createdAt: Date.now(),
    });
    await ctx.db.delete(request._id);
    return { geofsId: request.geofsId, callsign: request.callsign ?? null };
  },
});

export const myLinks = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user || user.isDeleted) return [];
    const links = await ctx.db
      .query("geofsLinks")
      .withIndex("by_userId", (q) => q.eq("userId", user._id))
      .collect();
    return links
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((link) => ({
        _id: link._id,
        geofsId: link.geofsId,
        callsign: link.callsign ?? null,
        createdAt: link.createdAt,
      }));
  },
});

export const unlink = mutation({
  args: { linkId: v.id("geofsLinks") },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx);
    const link = await ctx.db.get(args.linkId);
    if (!user || link?.userId !== user._id)
      throw new ConvexError("Link not found");
    await ctx.db.delete(args.linkId);
  },
});

export const cleanupExpired = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const requests = await ctx.db
      .query("geofsLinkRequests")
      .withIndex("by_expiresAt", (q) => q.lt("expiresAt", now))
      .take(500);
    for (const row of requests) await ctx.db.delete(row._id);
    const rates = await ctx.db
      .query("geofsLinkRates")
      .withIndex("by_windowStartedAt", (q) =>
        q.lt("windowStartedAt", now - LINK_RATE_WINDOW_MS),
      )
      .take(500);
    for (const row of rates) await ctx.db.delete(row._id);
  },
});
