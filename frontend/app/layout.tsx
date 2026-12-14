import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "SecuraFin-AI · FELTUS BASE",
  description: "SecuraFin-AI workspace console powered by FELTUS BASE."
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
