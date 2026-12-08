// Helpers for driving the demo the way AGENTS.md "Verifying changes" does: the chat API gives the link,
// the browser opens it, and the API shows what the agent saw.
import { expect, type APIRequestContext, type Page } from "@playwright/test";

type ChatMessage = { from: string; text: string; cta?: { label: string; url: string } };
export type TimelineEvent = { type: string; kind: string; surface: string; payload: Record<string, unknown>; description: string };
type Chat = { chat: ChatMessage[]; timeline: TimelineEvent[] };

export const chat = async (request: APIRequestContext) => (await (await request.get("/api/chat")).json()) as Chat;

/** Reset the simulated chat, say `text`, and wait for the agent's reply with a link. Returns the link's path and token. */
export async function askForScreen(request: APIRequestContext, text: string) {
  await request.post("/api/chat/reset");
  await request.post("/api/chat", { data: { text } });
  let cta: ChatMessage["cta"];
  await expect
    .poll(async () => (cta = (await chat(request)).chat.filter((m) => m.from === "agent").at(-1)?.cta), { timeout: 15_000 })
    .toBeTruthy();
  const url = new URL(cta!.url);
  return { path: url.pathname + url.search, token: url.pathname.split("/s/")[1], label: cta!.label };
}

/** Save the job application's first two steps through the API, so the screen opens at the photo step. */
export async function skipToDocument(request: APIRequestContext, token: string) {
  const send = (type: string, payload: unknown) => request.post(`/api/ui/sessions/${token}/events`, { data: { type, payload } });
  expect((await send("about_saved", { name: "Sam Lee", town: "Springfield" })).ok()).toBe(true);
  expect((await send("availability_saved", { days: ["mon"], times: ["morning"] })).ok()).toBe(true);
}

/** The photo IDs the server holds for this link (the job application's `uploaded`). */
export async function storedPhotos(request: APIRequestContext, token: string) {
  const res = await request.get(`/api/ui/sessions/${token}`);
  expect(res.ok()).toBe(true);
  return ((await res.json()).data.uploaded as { id: string }[]).map((f) => f.id);
}

/** The upload request the screen sends for the job application's photo slot. */
export const isUpload = (url: string, method: string) => method === "POST" && /\/files\/document$/.test(new URL(url).pathname);
export const isDelete = (url: string, method: string) => method === "DELETE" && /\/files\/[^/]+$/.test(new URL(url).pathname);

/** The page has no sideways scroll at the phone's width. */
export async function expectNoOverflow(page: Page) {
  const { scroll, width } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: window.innerWidth }));
  expect(scroll).toBeLessThanOrEqual(width);
}
