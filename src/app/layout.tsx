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

export const metadata: Metadata = {
  title: {
    default: "SchemaPilot | Autonomous PostgreSQL Migration & Workload Guard",
    template: "%s | SchemaPilot",
  },
  description:
    "Deterministic PostgreSQL migration auditor & performance optimizer that proves every fix inside an isolated ephemeral PGlite sandbox with 3 non-LLM verification gates.",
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
