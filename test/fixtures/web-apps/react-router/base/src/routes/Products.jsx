import { Link } from "react-router-dom";
import { PRODUCTS } from "../products.js";

export default function Products() {
  return (
    <>
      <h1>Product catalog</h1>
      <div className="grid" data-testid="product-grid">
        {PRODUCTS.map(product => (
          <article className="card" key={product.id} data-testid={`product-${product.id}`}>
            <h2>{product.name}</h2>
            <p className="price">{product.price}</p>
            <p>{product.summary}</p>
            <Link className="button" to={`/products/${product.id}`}>View details</Link>
          </article>
        ))}
      </div>
    </>
  );
}
