// The demo's shift picker asks for the worker's PIN (`verify: true`). A link verified in one browser stays verified
// there, across reloads, and the same link forwarded to another browser asks again (UIC-103).
import { expect, test } from "@playwright/test";
import { askForScreen } from "./demo";

test("a PIN typed in one browser opens the shifts there only: a reload doesn't ask again, another browser does", async ({ page, browser, request }) => {
  const link = await askForScreen(request, "What shifts are open? I want to change mine");
  await page.goto(link.path);
  await expect(page.getByRole("heading", { name: "Enter your PIN" })).toBeVisible();
  await page.getByLabel("PIN or code").fill("1357");
  await page.getByRole("button", { name: "Continue" }).tap();
  await expect(page.getByRole("heading", { name: "Enter your PIN" })).toBeHidden();

  // The cookie came back on the next request: the reload goes straight to the shifts.
  const reloaded = page.waitForResponse((r) => r.url().endsWith(`/api/ui/sessions/${link.token}`));
  await page.reload();
  const again = (await (await reloaded).json()) as { data?: unknown; verify?: unknown };
  expect(again.data, "the shifts, with the cookie").toBeDefined();
  expect(again.verify).toBeUndefined();
  await expect(page.getByRole("heading", { name: "Enter your PIN" })).toBeHidden();

  // The same link on another phone: the PIN step, and nothing about the worker reaches it.
  const other = await browser.newContext({ ...test.info().project.use });
  try {
    const elsewhere = await other.newPage();
    const loaded = elsewhere.waitForResponse((r) => r.url().endsWith(`/api/ui/sessions/${link.token}`));
    await elsewhere.goto(link.path);
    const body = (await (await loaded).json()) as { data?: unknown; verify?: { kind: string } };
    expect(body.data).toBeUndefined();
    expect(body.verify?.kind).toBe("pin");
    await expect(elsewhere.getByRole("heading", { name: "Enter your PIN" })).toBeVisible();
  } finally {
    await other.close();
  }
});
