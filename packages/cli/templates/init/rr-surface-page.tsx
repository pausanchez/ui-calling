import { SurfaceScreen } from "__SCREEN_IMPORT__";
import type { Route } from "./+types/s.$token";

// Where surface links land: /s/<token> (routes.ts: `route("s/:token", ...)`). The token is opaque; data is loaded
// server-side by the surface. The token is in this page's address: don't send it to sites the screen links to.
export const headers: Route.HeadersFunction = () => ({ "Referrer-Policy": "no-referrer" });

// Read on the server: where "Back to chat" goes (e.g. https://wa.me/<your number>, or your chat's page; without it,
// screens show a "Finish" button instead), and the title (e.g. your shop's name): the tab's, and the link preview's
// in WhatsApp or iMessage (Open Graph), the same for every link.
export const loader = () => ({ returnUrl: process.env.UI_CALLING_RETURN_URL, title: process.env.UI_CALLING_PAGE_TITLE });

// A link is private: never in search.
export const meta: Route.MetaFunction = ({ loaderData }) => [
  { name: "referrer", content: "no-referrer" },
  { name: "robots", content: "noindex, nofollow" },
  ...(loaderData?.title
    ? [{ title: loaderData.title }, { property: "og:title", content: loaderData.title }, { property: "og:site_name", content: loaderData.title }]
    : []),
];

export default function SurfacePage({ params, loaderData }: Route.ComponentProps) {
  return <SurfaceScreen token={params.token} returnUrl={loaderData.returnUrl} />;
}
