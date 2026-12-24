import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";

// Self-hosted variable fonts (SIL OFL, full glyph coverage) so `next build` never
// depends on fetching Google Fonts. See src/app/fonts/*/OFL.txt.
const jakarta = localFont({
  src: "./fonts/plus-jakarta-sans/PlusJakartaSans-wght.woff2",
  variable: "--font-jakarta",
  weight: "400 800",
  display: "swap",
});

const jetbrains = localFont({
  src: "./fonts/jetbrains-mono/JetBrainsMono-wght.woff2",
  variable: "--font-jetbrains",
  weight: "400 500",
  display: "swap",
  // Only some routes render monospace text; don't preload the full font everywhere.
  preload: false,
});

export const metadata: Metadata = {
  title: "Cozytrack",
  description: "A home for your recordings",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className={`${jakarta.variable} ${jetbrains.variable}`}>
      <body>{children}</body>
    </html>
  );
}
