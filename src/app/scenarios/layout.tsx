import type { Metadata } from "next";

// The scenarios page is a client component (category filter), so its metadata lives here.
export const metadata: Metadata = {
  title: "Disaster Scenarios",
  description:
    "Runnable PostgreSQL production disasters — lock storms, analytics bottlenecks, and unsafe migrations — each proven inside an isolated PGlite sandbox.",
};

export default function ScenariosLayout({ children }: { children: React.ReactNode }) {
  return children;
}
