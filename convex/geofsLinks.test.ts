/* eslint-disable @typescript-eslint/require-await -- Async fixtures match Convex's database interface. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  startLink,
  getPilotIdentity,
  claimLink,
  myLinks,
  unlink,
  cleanupExpired,
  LINK_CODE_TTL_MS,
} from "./geofsLinks";
import { softDelete } from "./users";

const googleId = "101234567890123456789";
const tokenHash = "a".repeat(64);
const otherTokenHash = "b".repeat(64);
const ipHash = "c".repeat(64);
const systemSecret = "test-geofs-link-secret";
const geofsId = "1287524";

function fixture() {
  process.env.CONVEX_SYSTEM_SECRET = systemSecret;
  const tables: Record<string, any[]> & {
    users: any[];
    geofsLinkRequests: any[];
    geofsLinks: any[];
    geofsLinkRates: any[];
  } = {
    users: [
      {
        _id: "pilot",
        clerkId: "pilot",
        googleId,
        role: "ADMIN",
        isDeleted: false,
        discordUsername: "pilot#1",
      },
      { _id: "noGoogle", clerkId: "noGoogle", role: "FREE", isDeleted: false },
      {
        _id: "other",
        clerkId: "other",
        googleId: "109999999999999999999",
        role: "FREE",
        isDeleted: false,
      },
    ],
    geofsLinkRequests: [],
    geofsLinks: [],
    geofsLinkRates: [],
  };
  let sequence = 0;
  let actor: string | null = "pilot";
  const ctx: any = {
    auth: {
      getUserIdentity: async () => (actor ? { subject: actor } : null),
    },
    db: {
      get: async (id: string) =>
        Object.values(tables)
          .flat()
          .find((row) => row._id === id) ?? null,
      insert: async (table: string, value: any) => {
        const id = `record-${++sequence}`;
        (tables[table] ??= []).push({ ...value, _id: id });
        return id;
      },
      delete: async (id: string) => {
        for (const rows of Object.values(tables)) {
          const index = rows.findIndex((row) => row._id === id);
          if (index >= 0) rows.splice(index, 1);
        }
      },
      patch: async (id: string, value: any) => {
        const row = await ctx.db.get(id);
        assert.ok(row);
        Object.assign(row, value);
      },
      query: (table: string) => {
        let rows = [...(tables[table] ?? [])];
        const q: any = {
          withIndex: (_name: string, predicate?: (index: any) => unknown) => {
            const index: any = {
              eq: (field: string, value: unknown) => {
                rows = rows.filter((row) => row[field] === value);
                return index;
              },
              lt: (field: string, value: number) => {
                rows = rows.filter((row) => row[field] < value);
                return index;
              },
            };
            predicate?.(index);
            return q;
          },
          first: async () => rows[0] ?? null,
          take: async (count: number) => rows.slice(0, count),
          collect: async () => rows,
        };
        return q;
      },
    },
  };
  return {
    ctx,
    tables,
    as: (name: string | null) => {
      actor = name;
    },
  };
}

async function call<T>(fn: unknown, ctx: any, args: any): Promise<T> {
  return await (
    fn as { _handler: (context: any, values: any) => Promise<T> }
  )._handler(ctx, args);
}

async function start(f: ReturnType<typeof fixture>, hash = tokenHash) {
  return await call<any>(startLink, f.ctx, {
    tokenHash: hash,
    geofsId,
    callsign: "xyzmani",
    ipHash,
    systemSecret,
  });
}

test("linking resolves the token to the account's existing googleId", async () => {
  const f = fixture();
  const identityArgs = { tokenHash, systemSecret };
  assert.deepEqual(await call(getPilotIdentity, f.ctx, identityArgs), {
    status: "none",
  });

  const pending = await start(f);
  assert.equal(pending.status, "pending");
  assert.match(pending.code, /^[A-Z2-9]{8}$/);
  assert.equal(
    (await call<any>(getPilotIdentity, f.ctx, identityArgs)).status,
    "pending",
  );

  // Entered the way a person would type it, dash and lower case included.
  const typed = `${pending.code.slice(0, 4)}-${pending.code.slice(4)}`;
  await call(claimLink, f.ctx, { code: typed.toLowerCase() });

  assert.deepEqual(await call(getPilotIdentity, f.ctx, identityArgs), {
    status: "linked",
    googleId,
    geofsId,
    discordUsername: "pilot#1",
  });
  assert.equal(f.tables.geofsLinkRequests.length, 0);
  // Codes are single use.
  await assert.rejects(
    call(claimLink, f.ctx, { code: pending.code }),
    /expired/,
  );
  // Asking again once linked doesn't issue a new code.
  assert.deepEqual(await start(f), { status: "linked" });
});

test("system calls need the secret", async () => {
  const f = fixture();
  await assert.rejects(
    call(startLink, f.ctx, {
      tokenHash,
      geofsId,
      ipHash,
      systemSecret: "wrong",
    }),
    /Unauthorized/,
  );
  await assert.rejects(
    call(getPilotIdentity, f.ctx, { tokenHash, systemSecret: "wrong" }),
    /Unauthorized/,
  );
});

test("expired and unknown codes are refused", async () => {
  const f = fixture();
  const pending = await start(f);
  await assert.rejects(call(claimLink, f.ctx, { code: "ZZZZZZZZ" }), /expired/);
  f.tables.geofsLinkRequests[0].expiresAt = Date.now() - 1;
  await assert.rejects(
    call(claimLink, f.ctx, { code: pending.code }),
    /expired/,
  );
  assert.deepEqual(
    await call(getPilotIdentity, f.ctx, { tokenHash, systemSecret }),
    { status: "none" },
  );
  await call(cleanupExpired, f.ctx, {});
  assert.equal(f.tables.geofsLinkRequests.length, 0);
});

test("a new code replaces the previous one for the same browser", async () => {
  const f = fixture();
  const first = await start(f);
  const second = await start(f);
  assert.equal(f.tables.geofsLinkRequests.length, 1);
  await assert.rejects(call(claimLink, f.ctx, { code: first.code }), /expired/);
  await call(claimLink, f.ctx, { code: second.code });
});

test("accounts without Google sign-in, or signed out, can't link", async () => {
  const f = fixture();
  const pending = await start(f);
  f.as("noGoogle");
  await assert.rejects(
    call(claimLink, f.ctx, { code: pending.code }),
    /with Google/,
  );
  f.as(null);
  await assert.rejects(
    call(claimLink, f.ctx, { code: pending.code }),
    /Sign in/,
  );
});

test("link codes are rate limited per source", async () => {
  const f = fixture();
  for (let i = 0; i < 10; i++) assert.equal((await start(f)).status, "pending");
  assert.equal((await start(f, otherTokenHash)).status, "rate_limited");
});

test("unlinking and account deletion stop the token resolving", async () => {
  const f = fixture();
  await call(claimLink, f.ctx, { code: (await start(f)).code });
  const links = await call<any[]>(myLinks, f.ctx, {});
  assert.equal(links.length, 1);
  assert.equal(links[0].geofsId, geofsId);

  f.as("other");
  await assert.rejects(
    call(unlink, f.ctx, { linkId: links[0]._id }),
    /not found/,
  );
  f.as("pilot");
  await call(unlink, f.ctx, { linkId: links[0]._id });
  assert.deepEqual(
    await call(getPilotIdentity, f.ctx, { tokenHash, systemSecret }),
    { status: "none" },
  );

  await call(claimLink, f.ctx, { code: (await start(f)).code });
  await call(softDelete, f.ctx, { clerkId: "pilot", systemSecret });
  assert.equal(f.tables.geofsLinks.length, 0);
  assert.deepEqual(
    await call(getPilotIdentity, f.ctx, { tokenHash, systemSecret }),
    { status: "none" },
  );
});

test("the TTL is long enough to switch tabs and sign in", () => {
  assert.ok(LINK_CODE_TTL_MS >= 10 * 60_000);
});
