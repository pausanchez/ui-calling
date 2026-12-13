import { Suspense } from "react";
import { SurfaceLoading, SurfaceScreen } from "__SCREEN_IMPORT__";

// The token is in this page's URL: don't send it to sites the screen links to. A link is private: never in search.
// UI_CALLING_PAGE_TITLE (e.g. your shop's name): the tab title, and the link preview's title and site name in WhatsApp
// or iMessage (Open Graph), the same for every link. Without it, your layout's title shows. This `openGraph` replaces
// your layout's: add its image and description here.
const title = process.env.UI_CALLING_PAGE_TITLE;
export const metadata = {
  referrer: "no-referrer" as const,
  robots: { index: false, follow: false },
  ...(title ? { title, openGraph: { title, siteName: title } } : {}),
};

// Where surface links land: /s/<token>. The token is opaque; data is loaded server-side by the surface.
// `params` is read inside <Suspense> so Next.js can still prerender the page shell (required from Next 16).
export default function SurfacePage({ params }: { params: Promise<{ token: string }> }) {
  return (
    // The fallback is in the page's first HTML: a slow phone sees the screen's shape, not a white page.
    <Suspense fallback={<SurfaceLoading />}>
      <Screen params={params} />
    </Suspense>
  );
}

async function Screen({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  // Where "Back to chat" goes, e.g. https://wa.me/<your number>. Without it, screens show a "Finish" button instead.
  return <SurfaceScreen token={token} returnUrl={process.env.UI_CALLING_RETURN_URL} />;
}
