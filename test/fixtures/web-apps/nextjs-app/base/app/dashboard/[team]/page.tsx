export default async function DashboardPage({ params }: { params: Promise<{ team: string }> }) {
  const { team } = await params;
  return (
    <section data-testid="dashboard">
      <h1>Dashboard for {team}</h1>
      <div className="grid">
        <article className="card"><h2>Deployments</h2><p className="price">12</p></article>
        <article className="card"><h2>Members</h2><p className="price">4</p></article>
        <article className="card"><h2>Uptime</h2><p className="price">99.9%</p></article>
      </div>
    </section>
  );
}
