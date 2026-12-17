import Link from "next/link";

export default function HomePage() {
  return (
    <section className="hero" data-testid="home-hero">
      <h1>Next.js App Router Home</h1>
      <p>Server-rendered pages from the app directory.</p>
      <Link className="button" href="/pricing" data-testid="see-pricing">See pricing</Link>
    </section>
  );
}
