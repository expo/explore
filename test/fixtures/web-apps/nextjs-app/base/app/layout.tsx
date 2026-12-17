import type { ReactNode } from "react";
import Link from "next/link";
import "./globals.css";

export const metadata = { title: "Next.js App Router Fixture" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <nav aria-label="Primary">
          <Link href="/" data-testid="nav-home">Home</Link>
          <Link href="/pricing" data-testid="nav-pricing">Pricing</Link>
          <Link href="/dashboard/acme" data-testid="nav-dashboard">Dashboard</Link>
        </nav>
        <main>{children}</main>
      </body>
    </html>
  );
}
