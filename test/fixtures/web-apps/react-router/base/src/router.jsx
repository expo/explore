import { createBrowserRouter } from "react-router-dom";
import Layout from "./routes/Layout.jsx";
import Home from "./routes/Home.jsx";
import Products from "./routes/Products.jsx";
import ProductDetail from "./routes/ProductDetail.jsx";
import Settings from "./routes/Settings.jsx";

export const router = createBrowserRouter([
  {
    path: "/",
    element: <Layout />,
    children: [
      { index: true, element: <Home /> },
      { path: "products", element: <Products /> },
      { path: "products/:id", element: <ProductDetail /> },
      { path: "settings", element: <Settings /> },
    ],
  },
]);
