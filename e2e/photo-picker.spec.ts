// The photo-picker part (packages/cli/registry/parts/photo-picker.tsx) on the demo's job application screen,
// driven end to end: chat → link → screen → stored file → what the agent sees.
import { expect, test } from "@playwright/test";
import { askForScreen, chat, expectNoOverflow, isDelete, isUpload, skipToDocument, storedPhotos } from "./demo";
import { cameraPhoto, readJpeg } from "./jpeg";

test("a 4000 px camera photo is stored as a 1568 px JPEG without EXIF, and the agent sees the step", async ({ page, request }) => {
  const fixture = await cameraPhoto(page);
  expect(readJpeg(fixture)).toEqual({ width: 4000, height: 3000, metadata: true, gps: true });

  const link = await askForScreen(request, "Hi, I'm looking for a job");
  expect(link.label).toBe("Apply");
  await page.goto(link.path);

  // Steps 1 and 2 through the screen, as a candidate would.
  await page.getByLabel("Full name").fill("Sam Lee");
  await page.getByLabel("Town where you live").fill("Springfield");
  await page.getByRole("button", { name: "Continue" }).tap();
  await page.getByRole("button", { name: "Mon", exact: true }).tap();
  await page.getByText("Morning", { exact: true }).tap();
  await page.getByRole("button", { name: "Continue" }).tap();
  await expect(page.getByText("Your ID or work permit")).toBeVisible();

  const uploaded = page.waitForResponse((r) => isUpload(r.url(), r.request().method()));
  await page.getByLabel("Choose from gallery").setInputFiles({ name: "IMG_0001.jpg", mimeType: "image/jpeg", buffer: fixture });
  const res = await uploaded;
  expect(res.status()).toBe(200);
  const { file } = (await res.json()) as { file: { id: string; name: string } };
  await expect(page.getByRole("img", { name: file.name })).toBeVisible();
  await expect(page.getByText("1 of 2")).toBeVisible();

  // What the server stored is what the agent's model would get.
  const stored = await request.get(`/api/ui/sessions/${link.token}/files/${file.id}`);
  expect(stored.headers()["content-type"]).toBe("image/jpeg");
  const jpeg = readJpeg(await stored.body());
  expect(Math.max(jpeg.width, jpeg.height), "downscaled on the phone to the 1568 px long edge").toBe(1568);
  expect(jpeg.width / jpeg.height).toBeCloseTo(4 / 3, 2);
  expect(jpeg.gps, "the camera's EXIF, and its GPS position, is gone").toBe(false);
  // Chrome's encoder writes no EXIF at all. Safari's writes its own (color space, pixel size) and an empty IPTC block:
  // no location, but not "no metadata", so that check is Chromium's only.
  if (test.info().project.name.startsWith("chromium")) expect(jpeg.metadata).toBe(false);

  await page.getByRole("button", { name: "Continue" }).tap();
  await expect(page.getByText("Check and send")).toBeVisible();
  const step = (await chat(request)).timeline.find((e) => e.type === "document_added");
  expect(step, "the agent's timeline shows the photo step").toBeTruthy();
  expect(step!.payload.files).toEqual([file.id]);
  expect(step!.description).toMatch(/added 1 photo/);
});

test("a lost upload response shows Not sent, the retry stores it once, and a lost DELETE leaves the slot usable", async ({ page, request }) => {
  const photo = await cameraPhoto(page, 1200, 900);
  const link = await askForScreen(request, "Hi, I'm looking for a job");
  await skipToDocument(request, link.token);
  await page.goto(link.path);
  await expect(page.getByText("Your ID or work permit")).toBeVisible();

  // Offline: every attempt fails (the client tries 3 times itself, with the same key). On Chromium each one reaches the
  // server and only its answer is lost; WebKit doesn't let a route read a file upload's body, so there it never leaves.
  const answerLost = test.info().project.name.startsWith("chromium");
  let offline = true;
  const lost = new Set<string>();
  await page.route(
    (url) => /\/files\/document$/.test(url.pathname),
    async (route) => {
      if (!offline || !isUpload(route.request().url(), route.request().method())) return route.continue();
      if (answerLost) lost.add(((await (await route.fetch()).json()) as { file: { id: string } }).file.id);
      await route.abort("failed");
    },
  );
  await page.getByLabel("Choose from gallery").setInputFiles({ name: "id-front.jpg", mimeType: "image/jpeg", buffer: photo });
  const failed = page.getByRole("group", { name: "Photo 1 not sent" });
  await expect(failed).toBeVisible();
  await expect(failed.getByText("Not sent")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveText("That photo didn't upload. Check your connection and try again.");
  expect(await storedPhotos(request, link.token), "the client's own retries didn't store it twice").toEqual([...lost]);
  if (answerLost) expect(lost.size).toBe(1);

  // Back online, "Try again" sends the same file with the same key: stored once, the copy the server already had if any.
  offline = false;
  const retried = page.waitForResponse((r) => isUpload(r.url(), r.request().method()));
  await page.getByRole("button", { name: "Try again: photo 1" }).tap();
  const id = ((await (await retried).json()) as { file: { id: string } }).file.id;
  if (answerLost) expect(id).toBe([...lost][0]);
  await expect(page.getByRole("img", { name: /id-front/ })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(await storedPhotos(request, link.token), "stored once").toEqual([id]);

  // ✕ with the DELETE lost on the way: the tile goes, the server still holds the photo for now.
  let dropDeletes = true;
  let deletes = 0;
  await page.route(
    (url) => /\/files\/[^/]+$/.test(url.pathname),
    async (route) => {
      if (!isDelete(route.request().url(), route.request().method())) return route.fallback();
      deletes++;
      return dropDeletes ? route.abort("failed") : route.continue();
    },
  );
  await page.getByRole("button", { name: "Remove photo 1" }).tap();
  await expect(page.getByText("0 of 2")).toBeVisible();
  await expect.poll(() => deletes).toBeGreaterThan(0);
  expect(await storedPhotos(request, link.token)).toEqual([id]);

  // The network is back. Two new photos fill the slot (max 2): only possible once the lost DELETE was retried.
  dropDeletes = false;
  await page.getByLabel("Choose from gallery").setInputFiles([
    { name: "id-front-2.jpg", mimeType: "image/jpeg", buffer: photo },
    { name: "id-back.jpg", mimeType: "image/jpeg", buffer: photo },
  ]);
  await expect(page.getByText("2 of 2")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  const now = await storedPhotos(request, link.token);
  expect(now).toHaveLength(2);
  expect(now).not.toContain(id);
});

for (const l of [
  {
    locale: "en",
    ask: "Hi, I'm looking for a job",
    cta: "Apply",
    strings: ["Your ID or work permit", "Take a photo", "Choose from gallery", "0 of 2", "Continue", "Back"],
    notSent: ["Not sent", "Try again", "Photo 1 not sent"],
  },
  {
    locale: "es",
    ask: "Hola, busco trabajo",
    cta: "Inscribirme",
    strings: ["Tu DNI, NIE o permiso de trabajo", "Hacer una foto", "Elegir de la galería", "0 de 2", "Continuar", "Atrás"],
    notSent: ["No enviada", "Reintentar", "Foto 1 no enviada"],
  },
]) {
  test(`the photo step reads right in ${l.locale} at 375 px`, async ({ page, request }) => {
    expect(page.viewportSize()?.width).toBe(375);
    const link = await askForScreen(request, l.ask);
    expect(link.label).toBe(l.cta);
    await skipToDocument(request, link.token);
    await page.goto(link.path);
    for (const s of l.strings.slice(0, 4)) await expect(page.getByText(s, { exact: true })).toBeVisible();
    for (const s of l.strings.slice(4)) await expect(page.getByRole("button", { name: s, exact: true })).toBeVisible();
    await expectNoOverflow(page);

    // A failed upload, in the same language.
    await page.route((url) => /\/files\/document$/.test(url.pathname), (route) => route.abort("failed"));
    await page
      .getByLabel(l.strings[2])
      .setInputFiles({ name: "id.jpg", mimeType: "image/jpeg", buffer: await cameraPhoto(page, 800, 600) });
    const tile = page.getByRole("group", { name: l.notSent[2] });
    await expect(tile.getByText(l.notSent[0], { exact: true })).toBeVisible();
    await expect(tile.getByText(l.notSent[1], { exact: true })).toBeVisible();
    await expectNoOverflow(page);
  });
}
