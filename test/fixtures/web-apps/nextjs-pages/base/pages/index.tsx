import Link from "next/link";

export default function HomePage() {
  return (
    <section className="hero" data-testid="home-hero">
      <h1>Next.js Pages Router Home</h1>
      <p>Classic pages directory routing.</p>
      <Link className="button" href="/about" data-testid="learn-more">Learn more</Link>
    </section>
  );
}
