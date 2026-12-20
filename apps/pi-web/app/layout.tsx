import type { Metadata, Viewport } from "next";
import { PwaRegistration } from "@/components/PwaRegistration";
import { HostLauncherPresence } from "@/components/HostLauncherPresence";
import { THEME_INIT_SCRIPT } from "@/lib/theme";
import "katex/dist/katex.min.css";
import "./globals.css";
import "./settings.css";
import "./sidebar.css";
import "./sidebar-menu.css";

// Keep UI fonts local: restricted/offline builders must not fetch Google Fonts.
const localFontStyle = { "--font-noto-mono": "'Noto Sans Mono'" } as React.CSSProperties;

export const metadata: Metadata = {
  title: "Pi Web",
  description: "Pi Web interface for the pi coding agent",
  applicationName: "Pi Web",
  icons: {
    icon: [
      {
        url: "/icons/icon-192.png",
        sizes: "192x192",
        type: "image/png",
      },
    ],
    apple: [
      {
        url: "/icons/apple-touch-icon.png",
        sizes: "180x180",
        type: "image/png",
      },
    ],
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "Pi Web",
  },
  formatDetection: {
    telephone: false,
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#1a1a1a" },
  ],
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" translate="no" className="notranslate" style={localFontStyle} suppressHydrationWarning>
      <head>
        <link rel="manifest" href="/manifest.webmanifest" crossOrigin="use-credentials" />
        <meta name="google" content="notranslate" />
        {process.env.NODE_ENV === "development" && <script dangerouslySetInnerHTML={{
          // Run from fresh HTML: an older worker may still serve cached client bundles.
          __html: `if('serviceWorker' in navigator){navigator.serviceWorker.getRegistration('/').then(function(r){if(!r)return;var w=r.active||r.waiting||r.installing;if(w&&new URL(w.scriptURL).origin===location.origin&&new URL(w.scriptURL).pathname==='/sw.js')return r.update();}).catch(function(e){console.error('Pi Web service worker update failed',e);});}`,
        }} />}
        <script
          dangerouslySetInnerHTML={{
            __html: THEME_INIT_SCRIPT,
          }}
        />
      </head>
      <body translate="no" className="notranslate" suppressHydrationWarning>
        {children}
        <PwaRegistration />
        {process.env.PI_WEB_LAUNCHER_PID && <HostLauncherPresence />}
      </body>
    </html>
  );
}
