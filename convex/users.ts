import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import {
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import {
  FREE_TRIAL_DURATION_MS,
  canStartFreeTrial,
  hasEffectiveProAccess,
  hasActiveTrial,
  hasUsedTrial,
} from "../src/lib/proAccess";
import { logAdminTelemetry } from "./adminTelemetry";
import {
  isSystemSecretValid,
  requireAdmin,
  requireAnyVirtualAirlineManager,
  requireAuthenticatedClerkId,
  requireSystem,
} from "./lib/auth";

const SUPER_ADMIN_GOOGLE_ID = "101233162035372298523";

function normalizeDiscordUsername(value: string): string {
  return value.trim().toLowerCase();
}

async function getCurrentUser(ctx: QueryCtx | MutationCtx) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity?.subject) return null;

  return await ctx.db
    .query("users")
    .withIndex("by_clerkId", (q) => q.eq("clerkId", identity.subject))
    .first();
}

async function getAdminForProManagement(ctx: QueryCtx | MutationCtx) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity?.subject) {
    return null;
  }

  const user = await getCurrentUser(ctx);
  const isSuperAdmin = user?.googleId === SUPER_ADMIN_GOOGLE_ID;
  if (!isSuperAdmin) {
    return null;
  }

  return user;
}

async function requireAdminForProManagement(ctx: QueryCtx | MutationCtx) {
  const actor = await getAdminForProManagement(ctx);
  if (!actor) {
    throw new Error("Unauthorized");
  }

  return actor;
}

export const isSuperAdmin = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity?.subject) return false;

    const user = await getCurrentUser(ctx);
    return user?.googleId === SUPER_ADMIN_GOOGLE_ID;
  },
});

// Role flags for the account menu's conditional links (Admin, VA Admin),
// resolved in a single round-trip so both links appear together instead of the
// VA Admin link popping in after a separate query settles.
export const menuRoleStatus = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user || user.isDeleted || user.activeBanId) {
      return {
        isAdmin: false,
        isSuperAdmin: false,
        managesVirtualAirline: false,
      };
    }

    const isSuperAdmin = user.googleId === SUPER_ADMIN_GOOGLE_ID;
    const managedVirtualAirlines = await ctx.db
      .query("virtualAirlines")
      .withIndex("by_adminClerkId", (q) =>
        q.eq("adminClerkId", user.clerkId),
      )
      .collect();
    const managesVirtualAirline = managedVirtualAirlines.some(
      (virtualAirline) =>
        (virtualAirline.approvalStatus ?? "approved") === "approved",
    );

    return {
      isAdmin: isSuperAdmin || user.role === "ADMIN",
      isSuperAdmin,
      managesVirtualAirline,
    };
  },
});

function getProAccessLabel(user: { email: string; discordUsername?: string }) {
  return user.discordUsername
    ? `${user.discordUsername} (${user.email})`
    : user.email;
}

// Projection safe to return for arbitrary (non-owner) users. Deliberately
// omits email and stripeCustomerId. googleId/discordUsername are already
// broadcast publicly via the live radar feed, so they stay available for
// profile ↔ live-aircraft matching.
function toPublicProfile(
  user: {
    _id: Id<"users">;
    discordUsername?: string;
    googleId?: string;
    role: "FREE" | "PRO" | "ADMIN";
    isDeleted: boolean;
  } | null,
) {
  if (!user) return null;
  return {
    _id: user._id,
    discordUsername: user.discordUsername ?? null,
    googleId: user.googleId ?? null,
    role: user.role,
    isDeleted: user.isDeleted,
  };
}

// Get user by Clerk ID. Returns the full record (email, Stripe customer ID,
// etc.) only to the account owner or trusted server callers; anonymous or
// cross-account callers are rejected so the user table cannot be harvested.
export const getByClerkId = query({
  args: { clerkId: v.string(), systemSecret: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    const isOwner = Boolean(identity?.subject) && identity!.subject === args.clerkId;
    if (!isOwner && !isSystemSecretValid(args.systemSecret)) {
      throw new Error("Unauthorized");
    }
    return await ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", args.clerkId))
      .first();
  },
});

// Get user by Google ID
export const getByGoogleId = query({
  args: { googleId: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("by_googleId", (q) => q.eq("googleId", args.googleId))
      .first();
    return user && !user.isDeleted
      ? { _id: user._id, discordUsername: user.discordUsername }
      : null;
  },
});

// Get Discord usernames for a batch of Google IDs
export const getDiscordUsernamesByGoogleIds = query({
  args: { googleIds: v.array(v.string()) },
  handler: async (ctx, args) => {
    const googleIds = Array.from(
      new Set(
        args.googleIds.map((googleId) => googleId.trim()).filter(Boolean),
      ),
    );

    if (googleIds.length === 0) {
      return {};
    }

    const users = await Promise.all(
      googleIds.map((googleId) =>
        ctx.db
          .query("users")
          .withIndex("by_googleId", (q) => q.eq("googleId", googleId))
          .first(),
      ),
    );

    return Object.fromEntries(
      users.flatMap((user, index) => {
        const googleId = googleIds[index];
        if (!googleId || !user?.discordUsername) return [];
        return [[googleId, user.discordUsername]];
      }),
    );
  },
});

// Get user by Stripe Customer ID. Trusted server callers only.
export const getByStripeCustomerId = query({
  args: { stripeCustomerId: v.string(), systemSecret: v.optional(v.string()) },
  handler: async (ctx, args) => {
    requireSystem(ctx, args.systemSecret);
    return await ctx.db
      .query("users")
      .withIndex("by_stripeCustomerId", (q) =>
        q.eq("stripeCustomerId", args.stripeCustomerId),
      )
      .first();
  },
});

// Get user by email. Returns the full record, so it is restricted to the
// owner (matched on the session email) or trusted server callers.
export const getByEmail = query({
  args: { email: v.string(), systemSecret: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    const isOwner = Boolean(identity?.email) && identity!.email === args.email;
    if (!isOwner && !isSystemSecretValid(args.systemSecret)) {
      throw new Error("Unauthorized");
    }
    return await ctx.db
      .query("users")
      .withIndex("by_email", (q) => q.eq("email", args.email))
      .first();
  },
});

// Get user by Discord username. Returns the full record, so it is limited to
// trusted server callers (the Discord bot).
export const getByDiscordUsername = query({
  args: { discordUsername: v.string(), systemSecret: v.optional(v.string()) },
  handler: async (ctx, args) => {
    requireSystem(ctx, args.systemSecret);
    const normalized = normalizeDiscordUsername(args.discordUsername);

    const indexedUser = await ctx.db
      .query("users")
      .withIndex("by_discordUsernameLower", (q) =>
        q.eq("discordUsernameLower", normalized),
      )
      .first();

    if (indexedUser) return indexedUser;

    const users = await ctx.db.query("users").collect();
    return (
      users.find(
        (user) =>
          user.discordUsername &&
          normalizeDiscordUsername(user.discordUsername) === normalized,
      ) ?? null
    );
  },
});

// Public pilot links may contain either a Discord username or a Convex user ID.
// This accepts a plain string so invalid IDs can resolve to null rather than
// failing argument validation before the page can show its not-found state.
export const getByProfileIdentifier = query({
  args: { profileIdentifier: v.string() },
  handler: async (ctx, args) => {
    const identifier = args.profileIdentifier.trim();
    if (!identifier) return null;

    const normalized = normalizeDiscordUsername(identifier).replace(/^@/, "");
    const userByDiscordUsername = await ctx.db
      .query("users")
      .withIndex("by_discordUsernameLower", (q) =>
        q.eq("discordUsernameLower", normalized),
      )
      .first();

    if (userByDiscordUsername) return toPublicProfile(userByDiscordUsername);

    // The fallback supports legacy Discord records and treats malformed IDs as
    // a normal missing profile instead of surfacing a validation error.
    const users = await ctx.db.query("users").collect();
    return toPublicProfile(
      users.find(
        (user) =>
          user._id === identifier ||
          (user.discordUsername &&
            normalizeDiscordUsername(user.discordUsername) === normalized),
      ) ?? null,
    );
  },
});

// Search pilots by Discord username prefix for radar search
export const searchPilotsByDiscordUsername = query({
  args: {
    searchTerm: v.string(),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const normalized = normalizeDiscordUsername(args.searchTerm).replace(
      /^@/,
      "",
    );

    if (!normalized) return [];

    const limit = Math.max(1, Math.min(args.limit ?? 8, 20));
    const indexedUsers = await ctx.db
      .query("users")
      .withIndex("by_discordUsernameLower", (q) =>
        q
          .gte("discordUsernameLower", normalized)
          .lt("discordUsernameLower", `${normalized}\uffff`),
      )
      .take(limit * 2);

    const fallbackUsers =
      indexedUsers.length >= limit
        ? []
        : (await ctx.db.query("users").collect()).filter((user) => {
            if (user.isDeleted || !user.discordUsername) return false;
            return normalizeDiscordUsername(user.discordUsername).includes(
              normalized,
            );
          });

    const usersById = new Map(
      [...indexedUsers, ...fallbackUsers]
        .filter((user) => !user.isDeleted && user.discordUsername)
        .map((user) => [user._id, user]),
    );
    const activeUsers = Array.from(usersById.values()).slice(0, limit);
    const stats = await Promise.all(
      activeUsers.map((user) =>
        ctx.db
          .query("userStats")
          .withIndex("by_userId", (q) => q.eq("userId", user._id))
          .first(),
      ),
    );

    return activeUsers.map((user, index) => ({
      _id: user._id,
      discordUsername: user.discordUsername ?? null,
      pilotCallsign: stats[index]?.lastFlightCallsign ?? null,
      totalFlights: stats[index]?.totalFlights ?? 0,
      role: user.role,
    }));
  },
});

// Check if user is PRO
export const isPro = query({
  args: { clerkId: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", args.clerkId))
      .first();
    return hasEffectiveProAccess(user);
  },
});

// Get user role
export const getRole = query({
  args: { clerkId: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", args.clerkId))
      .first();
    return user?.role ?? null;
  },
});

export const shouldShowRadarGuide = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user) return false;

    return user.radarGuideCompletedAt === undefined;
  },
});

export const completeRadarGuide = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user || user.activeBanId || user.isDeleted)
      throw new Error("Not authenticated");

    if (user.radarGuideCompletedAt === undefined) {
      await ctx.db.patch(user._id, { radarGuideCompletedAt: Date.now() });
    }
  },
});

interface TrialIdentity {
  email?: string;
  googleId?: string;
}

// One trial per Google account or email, even across recreated records.
// Every trial check goes through here so pricing, the no-card trial, and
// checkout always agree.
async function hasAccountUsedTrial(
  ctx: QueryCtx | MutationCtx,
  identities: TrialIdentity[],
) {
  const emails = new Set(identities.flatMap((i) => (i.email ? [i.email] : [])));
  const googleIds = new Set(
    identities.flatMap((i) => (i.googleId ? [i.googleId] : [])),
  );

  for (const email of emails) {
    const accounts = await ctx.db
      .query("users")
      .withIndex("by_email", (q) => q.eq("email", email))
      .collect();
    if (accounts.some((account) => hasUsedTrial(account))) return true;
  }
  for (const googleId of googleIds) {
    const accounts = await ctx.db
      .query("users")
      .withIndex("by_googleId", (q) => q.eq("googleId", googleId))
      .collect();
    if (accounts.some((account) => hasUsedTrial(account))) return true;
  }
  return false;
}

// The stored record plus the signed-in session's email, which checkout also
// uses, in case the stored email hasn't been synced from Clerk yet.
async function getSessionTrialIdentities(
  ctx: QueryCtx | MutationCtx,
  user: TrialIdentity,
) {
  const identity = await ctx.auth.getUserIdentity();
  return [user, { email: identity?.email }];
}

// Used by checkout so it never offers a Stripe trial the no-card flow would refuse.
// Email and Google ID come from the Clerk session, so history is found even
// before this account's own record exists.
export const hasTrialHistory = query({
  args: {
    clerkId: v.string(),
    email: v.string(),
    googleId: v.optional(v.string()),
    systemSecret: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireSystem(ctx, args.systemSecret);
    const user = await ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", args.clerkId))
      .first();
    return await hasAccountUsedTrial(ctx, [
      ...(user ? [user] : []),
      { email: args.email, googleId: args.googleId },
    ]);
  },
});

// Drives the pricing page so it only offers trials the server will grant.
export const canStartMyFreeTrial = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user || !canStartFreeTrial(user)) return false;
    return !(await hasAccountUsedTrial(
      ctx,
      await getSessionTrialIdentities(ctx, user),
    ));
  },
});

export const startFreeTrial = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx);
    if (!user || user.activeBanId || user.isDeleted)
      throw new Error("Not authenticated");

    if (
      !canStartFreeTrial(user) ||
      (await hasAccountUsedTrial(
        ctx,
        await getSessionTrialIdentities(ctx, user),
      ))
    ) {
      throw new Error("Free trial is not available for this account");
    }

    const now = Date.now();
    const trialEndsAt = now + FREE_TRIAL_DURATION_MS;
    await ctx.db.patch(user._id, { trialStartedAt: now, trialEndsAt });
    return { trialEndsAt };
  },
});

// Store user from the trusted Clerk sync action, called once per session.
export const storeUser = mutation({
  args: {
    googleId: v.optional(v.string()),
    systemSecret: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireSystem(ctx, args.systemSecret);
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Not authenticated");

    const clerkId = identity.subject;
    const email = identity.email!;

    // Try to find existing user by clerkId
    let user = await ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", clerkId))
      .first();

    // If not found by clerkId, try by email (handles pre-existing or migrated users)
    if (!user) {
      user = await ctx.db
        .query("users")
        .withIndex("by_email", (q) => q.eq("email", email))
        .first();
    }

    if (user) {
      // Re-activate soft-deleted user
      if (user.isDeleted) {
        await ctx.db.patch(user._id, {
          clerkId,
          email,
          googleId: args.googleId,
          isDeleted: false,
          deletedAt: undefined,
          role: "FREE",
        });
        return user._id;
      }

      // Update existing active user only if something changed
      const updates: Record<string, string | undefined> = {};
      if (user.clerkId !== clerkId) updates.clerkId = clerkId;
      if (user.email !== email) updates.email = email;
      if (args.googleId && user.googleId !== args.googleId)
        updates.googleId = args.googleId;

      if (Object.keys(updates).length > 0) {
        await ctx.db.patch(user._id, updates);
      }
      return user._id;
    }

    // Create new user
    const createdAt = Date.now();
    const userId = await ctx.db.insert("users", {
      clerkId,
      email,
      googleId: args.googleId,
      role: "FREE",
      isDeleted: false,
      createdAt,
    });

    return userId;
  },
});

// Update user
export const update = mutation({
  args: {
    id: v.id("users"),
    email: v.optional(v.string()),
    role: v.optional(v.union(v.literal("FREE"), v.literal("PRO"))),
    googleId: v.optional(v.string()),
    stripeCustomerId: v.optional(v.string()),
    stripeSubscriptionId: v.optional(v.string()),
    isDeleted: v.optional(v.boolean()),
    deletedAt: v.optional(v.number()),
    systemSecret: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { id, systemSecret, ...updates } = args;
    const user = await ctx.db.get(id);
    if (!user) return null;

    const requiresSystem =
      updates.googleId !== undefined ||
      updates.email !== undefined ||
      updates.role !== undefined ||
      updates.stripeCustomerId !== undefined ||
      updates.stripeSubscriptionId !== undefined ||
      updates.isDeleted !== undefined ||
      updates.deletedAt !== undefined;

    if (requiresSystem) {
      requireSystem(ctx, systemSecret);
    } else {
      await requireAuthenticatedClerkId(ctx, user.clerkId);
    }

    // Filter out undefined values
    const filteredUpdates = Object.fromEntries(
      Object.entries(updates).filter(([_, v]) => v !== undefined),
    );
    await ctx.db.patch(id, filteredUpdates);
    return id;
  },
});

// Update user by Clerk ID
export const updateByClerkId = mutation({
  args: {
    clerkId: v.string(),
    email: v.optional(v.string()),
    role: v.optional(v.union(v.literal("FREE"), v.literal("PRO"))),
    googleId: v.optional(v.string()),
    stripeCustomerId: v.optional(v.string()),
    stripeSubscriptionId: v.optional(v.string()),
    isDeleted: v.optional(v.boolean()),
    deletedAt: v.optional(v.number()),
    systemSecret: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { clerkId, systemSecret, ...updates } = args;
    const user = await ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", clerkId))
      .first();

    if (!user) return null;

    const requiresSystem =
      updates.googleId !== undefined ||
      updates.email !== undefined ||
      updates.role !== undefined ||
      updates.stripeCustomerId !== undefined ||
      updates.stripeSubscriptionId !== undefined ||
      updates.isDeleted !== undefined ||
      updates.deletedAt !== undefined;

    if (requiresSystem) {
      requireSystem(ctx, systemSecret);
    } else {
      await requireAuthenticatedClerkId(ctx, clerkId);
    }

    const filteredUpdates = Object.fromEntries(
      Object.entries(updates).filter(([_, v]) => v !== undefined),
    );
    await ctx.db.patch(user._id, filteredUpdates);
    return user._id;
  },
});

// Update user by Stripe Customer ID
export const updateByStripeCustomerId = mutation({
  args: {
    stripeCustomerId: v.string(),
    role: v.optional(v.union(v.literal("FREE"), v.literal("PRO"))),
    systemSecret: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireSystem(ctx, args.systemSecret);

    const { stripeCustomerId, systemSecret: _systemSecret, ...updates } = args;
    const user = await ctx.db
      .query("users")
      .withIndex("by_stripeCustomerId", (q) =>
        q.eq("stripeCustomerId", stripeCustomerId),
      )
      .first();

    if (!user) return null;

    const filteredUpdates = Object.fromEntries(
      Object.entries(updates).filter(([_, v]) => v !== undefined),
    );
    await ctx.db.patch(user._id, filteredUpdates);
    return user._id;
  },
});

// Soft delete user (for Clerk user.deleted event)
export const softDelete = mutation({
  args: { clerkId: v.string(), systemSecret: v.optional(v.string()) },
  handler: async (ctx, args) => {
    requireSystem(ctx, args.systemSecret);

    const user = await ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", args.clerkId))
      .first();

    if (user) {
      await ctx.db.patch(user._id, {
        isDeleted: true,
        deletedAt: Date.now(),
        role: "FREE",
      });
      const links = await ctx.db
        .query("geofsLinks")
        .withIndex("by_userId", (q) => q.eq("userId", user._id))
        .collect();
      for (const link of links) await ctx.db.delete(link._id);
    }
  },
});

// Update Discord username for a user
export const updateDiscordUsername = mutation({
  args: {
    clerkId: v.string(),
    discordUsername: v.optional(v.string()),
    discordUserId: v.optional(v.string()),
    systemSecret: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (args.systemSecret) {
      requireSystem(ctx, args.systemSecret);
    } else {
      await requireAuthenticatedClerkId(ctx, args.clerkId);
    }

    const user = await ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", args.clerkId))
      .first();

    if (!user) return null;

    const discordUsername = args.discordUsername?.trim();
    const discordUserId = args.discordUserId?.trim();

    await ctx.db.patch(user._id, {
      discordUsername,
      discordUsernameLower: discordUsername
        ? normalizeDiscordUsername(discordUsername)
        : undefined,
      discordUserId,
    });
    return user._id;
  },
});

// Used only by the Discord bot through the authenticated bot API. A user may
// have several ways to receive PRO access, so compute the effective entitlement
// at read time rather than mirroring it into a second source of truth.
export const getProDiscordRoleMembers = query({
  args: { systemSecret: v.optional(v.string()) },
  handler: async (ctx, args) => {
    requireSystem(ctx, args.systemSecret);

    // Read only users matching one of the ways to have PRO, rather than
    // scanning the whole table.
    const now = Date.now();
    const candidates = (
      await Promise.all([
        ctx.db
          .query("users")
          .withIndex("by_role", (q) => q.eq("role", "PRO"))
          .collect(),
        ctx.db
          .query("users")
          .withIndex("by_role", (q) => q.eq("role", "ADMIN"))
          .collect(),
        ctx.db
          .query("users")
          .withIndex("by_adminProExpiresAt", (q) =>
            q.gt("adminProExpiresAt", now),
          )
          .collect(),
        ctx.db
          .query("users")
          .withIndex("by_trialEndsAt", (q) => q.gt("trialEndsAt", now))
          .collect(),
      ])
    ).flat();

    const members = new Map<
      string,
      { discordUserId: string | null; discordUsername: string | null }
    >();
    for (const user of candidates) {
      if (!user.isDeleted && hasEffectiveProAccess(user, now)) {
        members.set(user._id, {
          discordUserId: user.discordUserId ?? null,
          discordUsername: user.discordUsername ?? null,
        });
      }
    }

    return Array.from(members.values());
  },
});

// Get all non-deleted users (admin only)
export const getAll = query({
  args: {},
  handler: async (ctx) => {
    try {
      await requireAdmin(ctx);
    } catch {
      return [];
    }

    return await ctx.db
      .query("users")
      .filter((q) => q.eq(q.field("isDeleted"), false))
      .collect();
  },
});

export const getAssignablePilots = query({
  args: {},
  handler: async (ctx) => {
    try {
      await requireAnyVirtualAirlineManager(ctx);
    } catch {
      return [];
    }

    const users = await ctx.db
      .query("users")
      .filter((q) => q.eq(q.field("isDeleted"), false))
      .collect();

    return users
      .filter((user) => Boolean(user.googleId))
      .map((user) => ({
        _id: user._id,
        discordUsername: user.discordUsername ?? null,
      }));
  },
});

export const getAllForProManagement = query({
  args: {},
  handler: async (ctx) => {
    const actor = await getAdminForProManagement(ctx);
    if (!actor) {
      return null;
    }

    return await ctx.db
      .query("users")
      .filter((q) => q.eq(q.field("isDeleted"), false))
      .collect();
  },
});

export const setPermanentProRole = mutation({
  args: {
    id: v.id("users"),
    enabled: v.boolean(),
  },
  handler: async (ctx, args) => {
    const actor = await requireAdminForProManagement(ctx);

    const user = await ctx.db.get(args.id);
    if (!user || user.isDeleted) {
      throw new Error("User not found");
    }

    if (user.role === "ADMIN") {
      throw new Error("Admin users cannot be modified here");
    }

    await ctx.db.patch(args.id, {
      role: args.enabled ? "PRO" : "FREE",
      adminProExpiresAt: undefined,
    });

    await logAdminTelemetry(ctx, {
      actorClerkId: actor.clerkId,
      action: args.enabled ? "grant_pro" : "revoke_pro",
      resourceType: "pro_access",
      resourceId: user._id,
      resourceLabel: getProAccessLabel(user),
      targetClerkId: user.clerkId,
      metadata: {
        grantType: args.enabled ? "permanent" : "permanent_revoked",
        previousRole: user.role,
      },
    });
  },
});

export const setTemporaryProGrant = mutation({
  args: {
    id: v.id("users"),
    expiresAt: v.optional(v.number()),
    clear: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const actor = await requireAdminForProManagement(ctx);

    const user = await ctx.db.get(args.id);
    if (!user || user.isDeleted) {
      throw new Error("User not found");
    }

    if (user.role === "ADMIN") {
      throw new Error("Admin users cannot be modified here");
    }

    if (args.clear) {
      await ctx.db.patch(args.id, { adminProExpiresAt: undefined });
      await logAdminTelemetry(ctx, {
        actorClerkId: actor.clerkId,
        action: "revoke_pro",
        resourceType: "pro_access",
        resourceId: user._id,
        resourceLabel: getProAccessLabel(user),
        targetClerkId: user.clerkId,
        metadata: {
          grantType: "temporary",
          previousExpiresAt: user.adminProExpiresAt ?? null,
        },
      });
      return;
    }

    if (user.role === "PRO") {
      throw new Error("This user already has permanent PRO access");
    }

    if (
      typeof args.expiresAt !== "number" ||
      !Number.isFinite(args.expiresAt) ||
      args.expiresAt <= Date.now()
    ) {
      throw new Error("Pick a valid expiration time");
    }

    await ctx.db.patch(args.id, {
      adminProExpiresAt: args.expiresAt,
    });

    await logAdminTelemetry(ctx, {
      actorClerkId: actor.clerkId,
      action: "grant_pro",
      resourceType: "pro_access",
      resourceId: user._id,
      resourceLabel: getProAccessLabel(user),
      targetClerkId: user.clerkId,
      metadata: {
        grantType: "temporary",
        expiresAt: args.expiresAt,
      },
    });
  },
});

// Ends a user's free trial now. trialStartedAt is kept so the trial can't be
// started again from the pricing page.
export const endTrial = mutation({
  args: { id: v.id("users") },
  handler: async (ctx, args) => {
    const actor = await requireAdminForProManagement(ctx);

    const user = await ctx.db.get(args.id);
    if (!user || user.isDeleted) {
      throw new Error("User not found");
    }

    if (user.role === "ADMIN") {
      throw new Error("Admin users cannot be modified here");
    }

    const now = Date.now();
    if (!hasActiveTrial(user, now)) {
      throw new Error("This user has no active trial");
    }

    await ctx.db.patch(args.id, { trialEndsAt: now });

    await logAdminTelemetry(ctx, {
      actorClerkId: actor.clerkId,
      action: "revoke_pro",
      resourceType: "pro_access",
      resourceId: user._id,
      resourceLabel: getProAccessLabel(user),
      targetClerkId: user.clerkId,
      metadata: {
        grantType: "trial",
        previousExpiresAt: user.trialEndsAt ?? null,
      },
    });
  },
});

// Get upload counts for all active users (aircraft images + airport charts).
// Admin-only: returns clerkIds and Discord names across the whole user base.
export const getFreeUserUploadCounts = query({
  args: {},
  handler: async (ctx) => {
    try {
      await requireAdmin(ctx);
    } catch {
      return [];
    }

    const users = await ctx.db
      .query("users")
      .filter((q) => q.eq(q.field("isDeleted"), false))
      .collect();
    const stats = await ctx.db.query("userStats").collect();
    const statsByUserId = new Map(stats.map((entry) => [entry.userId, entry]));

    return users
      .map((user) => {
        const userStats = statsByUserId.get(user._id);
        const aircraftImages = userStats?.approvedAircraftImages ?? 0;

        return {
          userId: user._id,
          clerkId: user.clerkId,
          role: user.role,
          discordUsername: user.discordUsername ?? null,
          displayName:
            user.discordUsername ?? `User ${user.clerkId.slice(0, 6)}`,
          aircraftImages,
          airportCharts: 0,
          total: aircraftImages,
        };
      })
      .filter((entry) => entry.total > 0);
  },
});

// Get total approved aircraft image uploads count for a user
export const getTotalApprovedUploads = query({
  args: { clerkId: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", args.clerkId))
      .first();

    if (!user) {
      return {
        aircraftImages: 0,
        airportCharts: 0,
        total: 0,
      };
    }

    const stats = await ctx.db
      .query("userStats")
      .withIndex("by_userId", (q) => q.eq("userId", user._id))
      .first();

    const aircraftImages = stats?.approvedAircraftImages ?? 0;

    return {
      aircraftImages,
      airportCharts: 0,
      total: aircraftImages,
    };
  },
});

// One-time backfill for approved aircraft image contribution counts
export const backfillApprovedAircraftImageStats = mutation({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const users = await ctx.db
      .query("users")
      .filter((q) => q.eq(q.field("isDeleted"), false))
      .collect();
    const stats = await ctx.db.query("userStats").collect();
    const statsByUserId = new Map(stats.map((entry) => [entry.userId, entry]));
    const usersByClerkId = new Map(users.map((user) => [user.clerkId, user]));

    const approvedImages = await ctx.db
      .query("aircraftImages")
      .withIndex("by_isApproved", (q) => q.eq("isApproved", true))
      .collect();

    const approvedCountsByUserId = new Map<Id<"users">, number>();

    for (const image of approvedImages) {
      const matchedUser = usersByClerkId.get(image.uploadedBy);

      if (!matchedUser) continue;

      approvedCountsByUserId.set(
        matchedUser._id,
        (approvedCountsByUserId.get(matchedUser._id) ?? 0) + 1,
      );
    }

    for (const user of users) {
      const statsEntry = statsByUserId.get(user._id);
      const approvedAircraftImages = approvedCountsByUserId.get(user._id) ?? 0;

      if (statsEntry) {
        await ctx.db.patch(statsEntry._id, {
          approvedAircraftImages,
        });
        continue;
      }

      await ctx.db.insert("userStats", {
        userId: user._id,
        totalFlights: 0,
        totalFlightTimeMs: 0,
        totalDistanceNm: 0,
        approvedAircraftImages,
        streakAtLastFlight: 0,
        longestStreak: 0,
      });
    }

    return {
      usersUpdated: users.length,
      approvedImagesCounted: approvedImages.length,
    };
  },
});
