import type { Metadata } from "next";
import { Suspense } from "react";
import { LinkGeofsClient } from "./LinkGeofsClient";

export const metadata: Metadata = {
  title: "Link GeoFS",
  description: "Link your GeoFS account to RadarThing so your flights show up.",
  alternates: { canonical: "/link" },
  robots: { index: false },
};

export default function LinkGeofsPage() {
  return (
    <Suspense>
      <LinkGeofsClient />
    </Suspense>
  );
}
