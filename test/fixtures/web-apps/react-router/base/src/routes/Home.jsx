import { Link } from "react-router-dom";

export default function Home() {
  return (
    <section className="hero" data-testid="home-hero">
      <h1>React Router Home</h1>
      <p>A Vite single-page app with client-side routes.</p>
      <Link className="button" to="/products" data-testid="browse-products">Browse products</Link>
    </section>
  );
}
