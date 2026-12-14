import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { ZipFile } from "yazl";
import { startBundleFixture } from "../test/bundle-fixture.js";
// Headless Firefox needs explicit software WebGL enabled on GPU-less CI hosts.
test.use({
  launchOptions: {
    firefoxUserPrefs: {
      "webgl.force-enabled": true,
      "webgl.disabled": false,
      "webgl.out-of-process": false,
    },
  },
});
async function noWebGL(page: Page): Promise<boolean> {
  const unavailable = await page.evaluate(
    () => !document.createElement("canvas").getContext("webgl"),
  );
  if (unavailable) {
    await expect(page.getByRole("status")).toContainText(
      "WebGL is unavailable",
    );
    await expect(
      page.getByRole("link", { name: "Download original" }),
    ).toBeVisible();
    test
      .info()
      .annotations.push({
        type: "graphics-unavailable",
        description:
          "This browser environment has no WebGL; download/error fallback verified instead.",
      });
  }
  return unavailable;
}
let f: Awaited<ReturnType<typeof startBundleFixture>>;
async function archive() {
  const z = new ZipFile();
  z.addBuffer(
    Buffer.from(
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/3dmodel.model"/></Relationships>',
    ),
    "_rels/.rels",
  );
  z.addBuffer(
    Buffer.from(
      '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="5"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources><build><item objectid="1"/><item objectid="1" transform="1 0 0 0 1 0 0 0 1 20 0 0"/></build></model>',
    ),
    "3D/3dmodel.model",
  );
  z.addBuffer(Buffer.from("M112; NEVER EXECUTE"), "Metadata/plate_1.gcode");
  const chunks: Buffer[] = [];
  z.outputStream.on("data", (b) => chunks.push(b));
  const done = new Promise<Buffer>((r) =>
    z.outputStream.on("end", () => r(Buffer.concat(chunks))),
  );
  z.end();
  return done;
}
test.beforeAll(async () => {
  f = await startBundleFixture();
  const b = Buffer.alloc(134);
  b.writeUInt32LE(1, 80);
  [0, 0, 0, 10, 0, 0, 0, 10, 5].forEach((n, i) =>
    b.writeFloatLE(n, 96 + i * 4),
  );
  await f.publishFile("mesh.stl", b);
  await f.publishFile("assembly.3mf", await archive());
  await f.publishFile("broken.stl", "bad model");
  if (process.env.AGORA_REAL_3MF)
    await f.publishFile(
      "latch.3mf",
      await readFile(process.env.AGORA_REAL_3MF),
    );
});
test.afterAll(async () => {
  await f?.close();
});
test.beforeEach(async ({ context }) => {
  await context.addCookies([
    { name: "fixture_session", value: "authenticated", url: f.base },
  ]);
});
for (const file of ["mesh.stl", "assembly.3mf"])
  test(
    file + " renders real geometry and supports orbit zoom fit",
    async ({ page }) => {
      await page.goto(f.base + "/fixture/" + file);
      if (await noWebGL(page)) return;
      const root = page.locator(".model-viewer");
      await expect(root).toHaveAttribute("data-state", "ready");
      await expect(root.getByRole("status")).toContainText(
        file.endsWith("3mf") ? "2 objects" : "1 objects",
      );
      // Prove actual GPU drawing, not merely a ready status or nonempty canvas.
      const colored = await root
        .locator("canvas")
        .evaluate((canvas: HTMLCanvasElement) => {
          canvas.dispatchEvent(
            new KeyboardEvent("keydown", { key: "0", bubbles: true }),
          );
          const gl = canvas.getContext("webgl")!;
          const pixels = new Uint8Array(canvas.width * canvas.height * 4);
          gl.readPixels(
            0,
            0,
            canvas.width,
            canvas.height,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            pixels,
          );
          let count = 0;
          for (let i = 0; i < pixels.length; i += 4)
            if (pixels[i]! < 150 && pixels[i + 2]! > pixels[i]!) count++;
          return count;
        });
      expect(colored).toBeGreaterThan(100);
      const initial = await root.getAttribute("data-view");
      await page.getByRole("button", { name: "Zoom in", exact: true }).click();
      await expect(root).not.toHaveAttribute("data-view", initial!);
      await page.getByRole("button", { name: "Fit view" }).click();
      await expect(root).toHaveAttribute("data-view", initial!);
      await root.locator("canvas").focus();
      await page.keyboard.press("ArrowRight");
      await expect(root).not.toHaveAttribute("data-view", initial!);
      await page.setViewportSize({ width: 375, height: 812 });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(375);
    },
  );
test("renderer handles a valid triangle independently of parser", async ({
  page,
}) => {
  // Hand-built body in the documented wire format, independent of the encoder.
  let header = JSON.stringify({
    objects: 1,
    triangles: 1,
    origin: [100, 0, 0],
    bounds: { min: [100, 0, 0], max: [110, 10, 5] },
  });
  header += " ".repeat((4 - ((8 + header.length) % 4)) % 4);
  const body = Buffer.alloc(8 + header.length + 36);
  body.writeUInt32LE(0x31504741, 0);
  body.writeUInt32LE(header.length, 4);
  body.write(header, 8);
  [0, 0, 0, 10, 0, 0, 0, 10, 5].forEach((n, i) =>
    body.writeFloatLE(n, 8 + header.length + i * 4),
  );
  await page.route("**/fixture/mesh.stl?preview=1", (route) =>
    route.fulfill({ contentType: "application/octet-stream", body }),
  );
  await page.goto(f.base + "/fixture/mesh.stl");
  if (await noWebGL(page)) return;
  await expect(page.locator(".model-viewer")).toHaveAttribute(
    "data-state",
    "ready",
  );
});
test("malformed model shows useful failure without losing original download", async ({
  page,
}) => {
  await page.goto(f.base + "/fixture/broken.stl");
  await expect(page.locator(".model-viewer")).toHaveAttribute(
    "data-state",
    "error",
  );
  await expect(page.getByRole("status")).toContainText(
    "Original download remains available",
  );
  await expect(
    page.getByRole("link", { name: "Download original" }),
  ).toHaveAttribute("href", "/fixture/broken.stl?raw=1");
});
test("real Orca sliced latch renders both geometry objects with inert G-code", async ({
  page,
}) => {
  test.skip(
    !process.env.AGORA_REAL_3MF,
    "Provide the separately authorized actual fixture",
  );
  await page.goto(f.base + "/fixture/latch.3mf");
  if (await noWebGL(page)) return;
  await expect(page.locator(".model-viewer")).toHaveAttribute(
    "data-state",
    "ready",
  );
  await expect(page.getByRole("status")).toContainText("2 objects");
  await expect(page.getByRole("status")).toContainText("7,682");
  await expect(page.getByRole("status")).toContainText("15.00");
});
