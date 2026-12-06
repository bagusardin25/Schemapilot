import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono, Newsreader } from "next/font/google";
import "./globals.css";
import { DEFAULT_THEME, THEME_COLORS, themeInitScript } from "@/lib/theme";
import { AppProviders } from "@/components/providers/AppProviders";
import { Navbar } from "@/components/ui/Navbar";
import { Footer } from "@/components/ui/Footer";

// Display serif for page titles, section headings and key figures.
const newsreader = Newsreader({
  subsets: ["latin"],
  style: ["normal", "italic"],
  axes: ["opsz"],
  variable: "--font-serif-display",
  display: "swap",
});

const geist = Geist({
  subsets: ["latin"],
  variable: "--font-sans",
  display: "swap",
});

const geistMono = Geist_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
  display: "swap",
});

const SITE_TITLE = "SchemaPilot | Autonomous PostgreSQL Migration & Workload Guard";
const SITE_DESCRIPTION =
  "Deterministic PostgreSQL migration auditor & performance optimizer that proves every fix inside an isolated ephemeral PGlite sandbox with 3 non-LLM verification gates.";
// Absolute URLs in link previews need the public origin: set NEXT_PUBLIC_SITE_URL, or let Vercel's
// production domain fill it in.
const siteUrl =
  process.env.NEXT_PUBLIC_SITE_URL ??
  (process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
    : "https://schemapilot-seven.vercel.app");

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: {
    default: SITE_TITLE,
    template: "%s | SchemaPilot",
  },
  description: SITE_DESCRIPTION,
  openGraph: { type: "website", siteName: "SchemaPilot", title: SITE_TITLE, description: SITE_DESCRIPTION },
  twitter: { card: "summary_large_image", title: SITE_TITLE, description: SITE_DESCRIPTION },
};

export const viewport: Viewport = {
  themeColor: THEME_COLORS[DEFAULT_THEME],
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      data-theme={DEFAULT_THEME}
      data-scroll-behavior="smooth"
      suppressHydrationWarning
      className={`${newsreader.variable} ${geist.variable} ${geistMono.variable}`}
    >
      <head>
        {/* Applies the saved light/dark choice before first paint (no theme flash). */}
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body className="min-h-screen antialiased">
        <a href="#main" className="skip-link">
          Skip to content
        </a>
        <AppProviders>
          {/* Modals render outside this wrapper and mark it inert while open. */}
          <div id="app-shell">
            <Navbar />
            <main
              id="main"
              tabIndex={-1}
              className="relative z-10 min-h-[calc(100vh-64px)] outline-none"
            >
              {children}
            </main>
            <Footer />
          </div>
        </AppProviders>
      </body>
    </html>
  );
}
