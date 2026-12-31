"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useUser } from "@clerk/nextjs";
import { useMutation, useQuery } from "convex/react";
import { Check, Link2, Loader2, Plane, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { GoogleSignInButton } from "~/components/auth/GoogleSignInButton";
import { SiteFooter } from "~/components/site/SiteFooter";
import { SiteHeader } from "~/components/site/SiteHeader";
import { toUserMessage } from "~/lib/user-message";

function formatCode(raw: string) {
  const clean = raw
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 8);
  return clean.length > 4 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

export function LinkGeofsClient() {
  const searchParams = useSearchParams();
  const { isSignedIn, isLoaded } = useUser();
  const [code, setCode] = useState(() =>
    formatCode(searchParams?.get("code") ?? ""),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [linked, setLinked] = useState<string | null>(null);
  const links = useQuery(api.geofsLinks.myLinks, isSignedIn ? {} : "skip");
  const claimLink = useMutation(api.geofsLinks.claimLink);
  const unlink = useMutation(api.geofsLinks.unlink);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const result = await claimLink({ code });
      setLinked(result.callsign ?? `GeoFS #${result.geofsId}`);
      setCode("");
    } catch (err) {
      setError(
        toUserMessage(
          err,
          "Couldn't link GeoFS. Check the code and try again.",
        ),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const remove = async (linkId: Id<"geofsLinks">) => {
    try {
      await unlink({ linkId });
      toast.success("GeoFS unlinked");
    } catch (err) {
      toast.error(toUserMessage(err, "Couldn't unlink. Try again."));
    }
  };

  return (
    <div className="bg-site min-h-screen text-white">
      <SiteHeader />
      <main id="main-content" className="mx-auto max-w-xl px-4 py-16 sm:px-6">
        <div className="mb-6 inline-flex items-center gap-2 rounded-full border border-cyan-500/30 bg-cyan-500/10 px-4 py-2">
          <Link2 className="h-4 w-4 text-cyan-400" />
          <span className="font-mono text-sm text-cyan-400">Link GeoFS</span>
        </div>
        <h1 className="mb-3 text-3xl font-bold sm:text-4xl">
          Link your GeoFS account
        </h1>
        <p className="mb-8 text-slate-400">
          GeoFS no longer shares your Google account with add-ons, so RadarThing
          needs a one-time link. In GeoFS, open the RadarThing panel and press{" "}
          <span className="text-slate-200">Link account</span> to get a code,
          then enter it here. Your flight history, ACARS and Pro access carry
          over.
        </p>

        {!isLoaded ? (
          <Loader2 className="h-5 w-5 animate-spin text-slate-400" />
        ) : !isSignedIn ? (
          <GoogleSignInButton
            redirectTo={`/link${code ? `?code=${encodeURIComponent(code)}` : ""}`}
          >
            <button className="cursor-pointer rounded-xl bg-cyan-400 px-6 py-3 font-semibold text-slate-950 transition-colors hover:bg-cyan-300 focus-visible:ring-2 focus-visible:ring-cyan-200 focus-visible:outline-none">
              Sign in with Google to continue
            </button>
          </GoogleSignInButton>
        ) : (
          <>
            <form onSubmit={submit} className="space-y-3">
              <label
                htmlFor="geofs-link-code"
                className="block text-sm font-medium text-slate-300"
              >
                Code from GeoFS
              </label>
              <div className="flex flex-col gap-3 sm:flex-row">
                <input
                  id="geofs-link-code"
                  value={code}
                  onChange={(e) => setCode(formatCode(e.target.value))}
                  placeholder="ABCD-2345"
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  className="min-w-0 flex-1 rounded-xl border border-white/10 bg-white/[0.04] px-4 py-3 font-mono text-lg tracking-widest text-white placeholder:text-slate-600 focus:border-cyan-400/60 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={submitting || code.replace("-", "").length !== 8}
                  className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl bg-cyan-400 px-6 py-3 font-semibold text-slate-950 transition-colors hover:bg-cyan-300 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
                  Link
                </button>
              </div>
              {error && (
                <p role="alert" className="text-sm text-red-400">
                  {error}
                </p>
              )}
              {linked && (
                <p
                  role="status"
                  className="flex items-center gap-2 text-sm text-emerald-400"
                >
                  <Check className="h-4 w-4" />
                  Linked {linked}. GeoFS picks it up within a few seconds.
                </p>
              )}
            </form>

            <section className="mt-12">
              <h2 className="mb-3 text-lg font-semibold">
                Linked GeoFS sessions
              </h2>
              {links === undefined ? (
                <Loader2 className="h-5 w-5 animate-spin text-slate-400" />
              ) : links.length === 0 ? (
                <p className="text-sm text-slate-500">Nothing linked yet.</p>
              ) : (
                <ul className="divide-y divide-white/5 rounded-xl border border-white/10">
                  {links.map((link) => (
                    <li
                      key={link._id}
                      className="flex items-center justify-between gap-3 px-4 py-3"
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <Plane className="h-4 w-4 shrink-0 text-cyan-400" />
                        <div className="min-w-0">
                          <p className="truncate font-medium">
                            {link.callsign ?? "GeoFS pilot"}
                          </p>
                          <p className="font-mono text-xs text-slate-500">
                            GeoFS #{link.geofsId} · linked{" "}
                            {new Date(link.createdAt).toLocaleDateString()}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void remove(link._id)}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-slate-400 transition-colors hover:text-red-400"
                        aria-label={`Unlink ${link.callsign ?? `GeoFS #${link.geofsId}`}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Unlink
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </main>
      <SiteFooter />
    </div>
  );
}
