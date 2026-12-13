// A link preview shows the brand and what the page is, nothing about the person, and doesn't count as opening the
// screen (recipe `trust-the-link`). Two kinds of previewer: one that only reads the HTML (WhatsApp's), and one that
// renders the page and runs its JavaScript (iMessage's), which the session routes refuse (UIC-144).
import { expect, test } from "@playwright/test";
import { askForScreen, chat } from "./demo";

const WHATSAPP = "WhatsApp/2.24.25.81 A";
const IMESSAGE =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0";

const opens = async (request: Parameters<typeof chat>[0]) => (await chat(request)).timeline.filter((e) => e.type === "opened").length;

test("a link preview shows the brand, no personal data, and doesn't open the screen; the person's tap does", async ({ browser, page, request }) => {
  const link = await askForScreen(request, "Where is my order?");
  // The message says what the link is for, with the order it's about.
  const message = (await chat(request)).chat.filter((m) => m.from === "agent").at(-1)!;
  expect(message.text).toContain("A-1042");

  // WhatsApp's fetcher: the HTML only.
  const res = await request.get(link.path, { headers: { "user-agent": WHATSAPP } });
  expect(res.ok()).toBe(true);
  const html = await res.text();
  expect(html).toContain('<meta property="og:site_name" content="Acme Store"');
  expect(html).toContain('<meta property="og:title" content="Acme Store"');
  expect(html).toContain('<meta name="robots" content="noindex');
  for (const personal of ["A-1042", "Lucía", "Romero", link.token]) expect(html, personal).not.toContain(personal);

  // iMessage's previewer: it renders the page, and the screen asks for the session. The routes refuse it.
  const preview = await browser.newContext({ ...test.info().project.use, userAgent: IMESSAGE });
  try {
    const p = await preview.newPage();
    const loaded = p.waitForResponse((r) => r.url().endsWith(`/api/ui/sessions/${link.token}`));
    await p.goto(link.path);
    const refused = await loaded;
    expect(refused.status()).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toBe("link_preview");
    await expect(p.getByText("A-1042")).toHaveCount(0);
    // Its card may be a snapshot of the page: the loading placeholder, not "couldn't load".
    await p.waitForLoadState("networkidle"); // the refusal has been handled
    await expect(p.locator(".animate-pulse")).toBeVisible();
    await expect(p.getByRole("alert")).toHaveCount(0);
    await expect(p.getByRole("button", { name: "Try again" })).toHaveCount(0);
  } finally {
    await preview.close();
  }
  expect(await opens(request), "no preview counts as opening").toBe(0);

  // The person taps the link: the screen opens, and that is the `opened` the agent reads.
  await page.goto(link.path);
  await expect(page.getByText("A-1042").first()).toBeVisible();
  await expect.poll(() => opens(request)).toBe(1);
});
