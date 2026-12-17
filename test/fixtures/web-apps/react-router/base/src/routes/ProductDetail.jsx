import { Link, useParams } from "react-router-dom";
import { PRODUCTS } from "../products.js";

export default function ProductDetail() {
  const { id } = useParams();
  const product = PRODUCTS.find(item => item.id === id);
  if (!product) return <h1>Product not found</h1>;
  return (
    <article className="card detail" data-testid="product-detail">
      <h1>{product.name}</h1>
      <p className="price">{product.price}</p>
      <p>{product.summary}</p>
      <Link to="/products" data-testid="back-to-products">Back to catalog</Link>
    </article>
  );
}
