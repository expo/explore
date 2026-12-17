export default function AboutPage() {
  return (
    <section data-testid="about">
      <div className="hero" style={{ background: "#1d4ed8", color: "#ffffff" }}>
        <h1>About our team</h1>
        <p>We publish notes about building accessible, fast websites.</p>
      </div>
      <div className="grid">
        <article className="card"><h2>Mission</h2><p>Write clearly and test everything.</p></article>
        <article className="card"><h2>Team</h2><p>Five editors.</p></article>
        <article className="card"><h2>Since</h2><p>2020</p></article>
      </div>
    </section>
  );
}
