import { test, expect } from "@playwright/test";
import { startBundleFixture } from "../test/bundle-fixture.js";
import { BOARD_BOXES, boardGlb, boardManifest } from "../test/board-glb.js";
// Headless Firefox needs explicit software WebGL enabled on GPU-less CI hosts.
test.use({ launchOptions: { firefoxUserPrefs: { "webgl.force-enabled": true, "webgl.disabled": false, "webgl.out-of-process": false } } });
let f: Awaited<ReturnType<typeof startBundleFixture>>;
test.beforeAll(async () => {
  f = await startBundleFixture();
  await f.publishFile("board.glb", boardGlb(boardManifest(), BOARD_BOXES));
  await f.publishFile("plain.glb", boardGlb(undefined, BOARD_BOXES));
  const straight = boardManifest(); (straight.boards[0] as Record<string, unknown>).spread = 0;
  await f.publishFile("straight.glb", boardGlb(straight, BOARD_BOXES));
  await f.publishFile("future.glb", boardGlb({ ...boardManifest(), version: 99 }, BOARD_BOXES));
  await f.publishFile("broken.glb", "not a model");
  // 20 x 400 x 20 mm upright rod: the long axis points at the camera in the Front and Back presets.
  await f.publishFile("rod.glb", boardGlb(undefined, [{ name: "Rod", min: [0, 0, 0], max: [20, 400, 20], color: [0.9, 0.05, 0.05] }]));
  await f.publishFile("external.glb", externalUri(boardGlb(undefined, BOARD_BOXES)));
});
/** Same model, but its buffer points at a URL: the viewer must refuse it without fetching. */
function externalUri(glb: Buffer): Buffer {
  const len = glb.readUInt32LE(12), json = JSON.parse(glb.subarray(20, 20 + len).toString());
  json.buffers[0].uri = "https://example.invalid/steal.bin";
  let text = JSON.stringify(json);
  text += " ".repeat((4 - (text.length % 4)) % 4);
  const out = Buffer.concat([glb.subarray(0, 20), Buffer.from(text), glb.subarray(20 + len)]);
  out.writeUInt32LE(text.length, 12); out.writeUInt32LE(out.length, 8);
  return out;
}
test.afterAll(async () => { await f?.close(); });
test.beforeEach(async ({ context }) => {
  await context.addCookies([{ name: "fixture_session", value: "authenticated", url: f.base }]);
});
async function ready(page: import("@playwright/test").Page, name: string) {
  await page.goto(f.base + "/fixture/" + name);
  const root = page.locator(".pcb-viewer");
  await expect(root).toHaveAttribute("data-state", /ready|error/, { timeout: 20_000 });
  const noGl = await page.evaluate(() => { const c = document.createElement("canvas"); return !c.getContext("webgl2"); });
  if (noGl) {
    await expect(page.getByRole("status")).toContainText("WebGL is unavailable");
    test.info().annotations.push({ type: "graphics-unavailable", description: "No WebGL here; error fallback verified instead." });
  }
  return { root, noGl };
}
test("board file drives modes, lift, LEDs and sanitized routing from its manifest", async ({ page }) => {
  const { root, noGl } = await ready(page, "board.glb");
  if (noGl) return;
  await expect(root).toHaveAttribute("data-state", "ready");
  await expect(page.locator("#pcb-title")).toHaveText("Synthetic board");
  const state = () => page.evaluate(() => (window as any).agoraBoard.state);
  expect(await state()).toMatchObject({ board: "demo", components: 3, front: 2, rear: ["J1"], routing: true, lights: [{ label: "Status LED", level: 1, leds: 1 }] });
  // No enclosure in the file: Assembled is hidden, Exploded lifts parts.
  await expect(page.getByRole("button", { name: "Assembled" })).toBeHidden();
  const at = (ref: string) => page.evaluate((r) => (window as any).agoraBoard.partAt(r) as number[], ref);
  const [u1, d1] = [await at("U1"), await at("D1")];
  await page.getByRole("button", { name: "Exploded" }).click();
  await expect.poll(async () => (await state()).lifted).toBe(1);
  // Exploding fans parts out from the board centre as well as lifting them, so they stop stacking:
  // U1 sits left of centre and D1 right of it, so they move apart sideways while both rise.
  const [u1x, d1x] = [await at("U1"), await at("D1")];
  expect(u1x[1]!).toBeGreaterThan(u1[1]!);
  expect(u1x[0]!).toBeLessThan(u1[0]! - 0.02);
  expect(d1x[0]!).toBeGreaterThan(d1[0]! + 0.02);
  await page.getByRole("button", { name: "Status LED on" }).click();
  await expect(page.getByRole("button", { name: "Status LED off" })).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("button", { name: "Routing" }).click();
  const svg = page.locator("#pcb-inspect svg");
  await expect(svg).toBeVisible();
  await expect(svg.locator('[data-net="/VCC"] path')).toHaveCount(1);
  // Markup from the file is rebuilt from an allow-list: no scripts, handlers or foreign content.
  expect(await svg.evaluate((s) => s.querySelectorAll("script,image,foreignObject,[onclick],[onerror]").length)).toBe(0);
  expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
  await page.locator("#pcb-net").selectOption("/GND");
  await expect(page.locator("#pcb-caption")).toContainText("GND");
  expect(page.url()).toContain("mode=routing");
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
  // On a phone the net list must stay wide enough to read the selected net, not collapse to its arrow.
  expect((await page.locator("#pcb-net").boundingBox())!.width).toBeGreaterThan(200);
});
test("spread 0 in the manifest keeps the old straight vertical lift", async ({ page }) => {
  const { noGl } = await ready(page, "straight.glb");
  if (noGl) return;
  const at = () => page.evaluate(() => (window as any).agoraBoard.partAt("U1") as number[]);
  const before = await at();
  await page.getByRole("button", { name: "Exploded" }).click();
  await expect.poll(async () => (await page.evaluate(() => (window as any).agoraBoard.state)).lifted).toBe(1);
  const after = await at();
  expect(after[0]!).toBeCloseTo(before[0]!, 5);
  expect(after[2]!).toBeCloseTo(before[2]!, 5);
  expect(after[1]!).toBeGreaterThan(before[1]!);
});
test("without WebGL 2 the viewer says so and keeps the download", async ({ page }) => {
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
      return kind === "webgl2" ? null : (original as any).call(this, kind, ...rest);
    } as typeof original;
  });
  await page.goto(f.base + "/fixture/board.glb");
  await expect(page.locator(".pcb-viewer")).toHaveAttribute("data-state", "error");
  await expect(page.getByRole("status")).toHaveText("WebGL is unavailable in this browser (WebGL 2 is required). The original download remains available.");
  await expect(page.getByRole("link", { name: "Download original" })).toHaveAttribute("href", "/fixture/board.glb?raw=1");
});
test("a tall plain model stays visible end-on from the Front and Back presets", async ({ page }) => {
  const { root, noGl } = await ready(page, "rod.glb");
  if (noGl) return;
  await expect(root).toHaveAttribute("data-state", "ready");
  const red = () => root.locator("canvas").evaluate((canvas: HTMLCanvasElement) => {
    const c = document.createElement("canvas"); c.width = canvas.width; c.height = canvas.height;
    const x = c.getContext("2d")!; x.drawImage(canvas, 0, 0);
    const d = x.getImageData(0, 0, c.width, c.height).data; let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i]! - d[i + 1]! > 90 && d[i]! - d[i + 2]! > 90) n++;
    return n;
  });
  for (const preset of ["Front", "Back"]) {
    await root.getByRole("button", { name: preset, exact: true }).click();
    await page.waitForTimeout(300);
    expect(await red(), preset + " end of the rod").toBeGreaterThan(20_000);
  }
});
test("plain GLB opens as one model; unknown format, external and broken files fail with the download kept", async ({ page }) => {
  const plain = await ready(page, "plain.glb");
  if (!plain.noGl) {
    await expect(plain.root).toHaveAttribute("data-state", "ready");
    await expect(page.getByRole("button", { name: "Routing" })).toBeHidden();
    await expect(page.locator("#pcb-lighting")).toBeHidden();
    const future = await ready(page, "future.glb");
    await expect(future.root).toHaveAttribute("data-state", "error");
    await expect(page.getByRole("status")).toContainText("newer or unknown packer");
  }
  const requests: string[] = [];
  page.on("request", (r) => requests.push(r.url()));
  const external = await ready(page, "external.glb");
  if (!external.noGl) {
    await expect(external.root).toHaveAttribute("data-state", "error");
    await expect(page.getByRole("status")).toContainText("refers to external files");
  }
  expect(requests.filter((u) => u.includes("example.invalid"))).toEqual([]);
  const broken = await ready(page, "broken.glb");
  await expect(broken.root).toHaveAttribute("data-state", "error");
  await expect(page.getByRole("status")).toContainText("original download remains available");
  await expect(page.getByRole("link", { name: "Download original" })).toHaveAttribute("href", "/fixture/broken.glb?raw=1");
});
