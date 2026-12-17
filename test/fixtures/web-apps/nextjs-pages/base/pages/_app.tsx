import type { AppProps } from "next/app";
import Head from "next/head";
import Link from "next/link";
import "../styles/globals.css";

export default function App({ Component, pageProps }: AppProps) {
  return (
    <>
      <Head>
        <title>Next.js Pages Router Fixture</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
      </Head>
      <nav aria-label="Primary">
        <Link href="/" data-testid="nav-home">Home</Link>
        <Link href="/about" data-testid="nav-about">About</Link>
        <Link href="/blog/hello-world" data-testid="nav-blog">Blog</Link>
      </nav>
      <main>
        <Component {...pageProps} />
      </main>
    </>
  );
}
