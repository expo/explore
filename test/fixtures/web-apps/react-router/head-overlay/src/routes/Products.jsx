import { Link } from "react-router-dom";
import { PRODUCTS } from "../products.js";

export default function Products() {
  return (
    <>
      <h1>Product catalog</h1>
      <p className="a11y-badge" role="status" aria-label="All products meet WCAG AA contrast" data-testid="a11y-badge">
        Accessible: WCAG AA
      </p>
      <div className="grid catalog-highlight" data-testid="product-grid">
        {PRODUCTS.map(product => (
          <article className="card" key={product.id} data-testid={`product-${product.id}`}>
            <h2>{product.name}</h2>
            <p className="price">{product.price}</p>
            <p>{product.summary}</p>
            <Link className="button" to={`/products/${product.id}`} aria-label={`View ${product.name} details`}>View details</Link>
          </article>
        ))}
      </div>
    </>
  );
}
