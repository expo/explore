import type { GetServerSideProps } from "next";

type Props = { slug: string };

export const getServerSideProps: GetServerSideProps<Props> = async ({ params }) => ({
  props: { slug: String(params?.slug ?? "") },
});

export default function BlogPost({ slug }: Props) {
  const title = slug.split("-").map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
  return (
    <article className="card" data-testid="blog-post">
      <h1>{title}</h1>
      <p>This post was rendered for the slug “{slug}”.</p>
    </article>
  );
}
