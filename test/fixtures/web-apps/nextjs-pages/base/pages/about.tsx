export default function AboutPage() {
  return (
    <section data-testid="about">
      <h1>About this site</h1>
      <p>We publish notes about building for the web.</p>
      <div className="grid">
        <article className="card"><h2>Mission</h2><p>Write clearly.</p></article>
        <article className="card"><h2>Team</h2><p>Three editors.</p></article>
        <article className="card"><h2>Since</h2><p>2020</p></article>
      </div>
    </section>
  );
}
