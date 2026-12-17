import { Link, Outlet } from "react-router-dom";

export default function Layout() {
  return (
    <>
      <nav aria-label="Primary">
        <Link to="/" data-testid="nav-home">Home</Link>
        <Link to="/products" data-testid="nav-products">Products</Link>
        <Link to="/products/starter" data-testid="nav-starter">Starter</Link>
        <Link to="/settings" data-testid="nav-settings">Settings</Link>
      </nav>
      <main>
        <Outlet />
      </main>
    </>
  );
}
