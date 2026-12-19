const PLANS = [
  { id: "hobby", name: "Hobby", price: "$0" },
  { id: "pro", name: "Pro", price: "$25" },
  { id: "team", name: "Team", price: "$80" },
];

export default function PricingPage() {
  return (
    <>
      <section className="hero">
        <h1>Plans and pricing</h1>
        <p>Pick the plan that fits your project.</p>
      </section>
      <div className="grid" data-testid="plan-grid">
        {PLANS.map(plan => (
          <article className="card" key={plan.id} data-testid={`plan-${plan.id}`}>
            <h2>{plan.name}</h2>
            <p className="price">{plan.price}</p>
          </article>
        ))}
      </div>
      <p><button className="button" type="button" data-testid="pricing-cta">Get started</button></p>
    </>
  );
}
