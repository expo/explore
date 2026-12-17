const PLANS = [
  { id: "hobby", name: "Hobby", price: "$0", note: "For side projects" },
  { id: "pro", name: "Pro", price: "$19", note: "Most popular" },
  { id: "team", name: "Team", price: "$64", note: "Billed yearly" },
];

export default function PricingPage() {
  return (
    <>
      <section className="hero" style={{ background: "linear-gradient(135deg, #4f46e5, #db2777)", color: "#ffffff" }}>
        <h1>Plans and pricing</h1>
        <p>Pick the plan that fits your project. Save 20% with yearly billing.</p>
        <button className="button" type="button" style={{ background: "#ffffff", color: "#4f46e5" }} data-testid="pricing-cta">Start free trial</button>
      </section>
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }} data-testid="plan-grid">
        {PLANS.map(plan => (
          <article className="card" key={plan.id} data-testid={`plan-${plan.id}`} style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <h2>{plan.name}</h2>
            <span>{plan.note}</span>
            <p className="price">{plan.price}</p>
          </article>
        ))}
      </div>
    </>
  );
}
