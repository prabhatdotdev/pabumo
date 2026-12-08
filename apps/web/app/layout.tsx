import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Pabumo — FIX testing console",
  description: "A local FIX 4.4 initiator testing console.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body><a className="skip-link" href="#main-content">Skip to console</a>{children}</body></html>;
}
