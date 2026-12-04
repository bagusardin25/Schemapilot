import type { Metadata, Viewport } from "next";
import { Archivo, Plus_Jakarta_Sans, JetBrains_Mono } from "next/font/google";
import "./globals.css";
import { DEFAULT_THEME, THEME_COLORS, themeInitScript } from "@/lib/theme";
import { AppProviders } from "@/components/providers/AppProviders";
import { CosmicShell } from "@/components/ui/CosmicShell";
import { Navbar } from "@/components/ui/Navbar";
import { Footer } from "@/components/ui/Footer";

const archivo = Archivo({
  subsets: ["latin"],
  axes: ["wdth"],
  variable: "--font-archivo",
  display: "swap",
});

const plusJakarta = Plus_Jakarta_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-sans",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: {
    default: "SchemaPilot | Autonomous PostgreSQL Migration & Workload Guard",
    template: "%s | SchemaPilot",
  },
  description:
    "Multi-agent PostgreSQL migration auditor & performance optimizer that proves every fix inside an isolated ephemeral PGlite sandbox with 3 deterministic verification gates.",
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
      className={`${archivo.variable} ${plusJakarta.variable} ${jetbrainsMono.variable}`}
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
            <CosmicShell />
            <Navbar />
            <main
              id="main"
              tabIndex={-1}
              className="relative z-10 min-h-[calc(100vh-74px)] outline-none"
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
