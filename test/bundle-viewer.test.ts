import { beforeEach, afterEach, describe, it, expect } from "vitest";
import { startBundleFixture } from "./bundle-fixture.js";
let f: Awaited<ReturnType<typeof startBundleFixture>>;
beforeEach(async () => {
  f = await startBundleFixture();
});
afterEach(async () => {
  await f.close();
});
describe("authenticated generated bundle views", () => {
  it("serves embedded HTML under the unchanged sandbox without changing stored bytes or Git", async () => {
    const before = await f.snapshot();
    const r = await fetch(f.base + "/fixture/report/");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-security-policy")).toBe(
      "sandbox allow-scripts allow-downloads allow-forms allow-popups",
    );
    expect(r.headers.get("cache-control")).toBe("private, no-store");
    const html = await r.text();
    expect(html).toContain("embedded-data");
    expect(html).toContain("data:text/css");
    expect(html).not.toContain('src="main.js"');
    const after = await f.snapshot();
    expect(after.hashes).toEqual(before.hashes);
    expect(after.head).toBe(before.head);
    expect(after.organization).toBe(before.organization);
  });
  it("preserves original HTML and non-HTML member URLs/bytes", async () => {
    const r = await fetch(f.base + "/fixture/report/index.html?raw=1");
    expect(r.status).toBe(200);
    expect(await r.text()).toBe(f.files["index.html"]!.toString());
    expect(r.headers.get("content-security-policy")).toContain("sandbox");
    const css = await fetch(f.base + "/fixture/report/assets/site.css");
    expect(css.headers.get("content-type")).toContain("text/css");
    expect(Buffer.from(await css.arrayBuffer())).toEqual(
      f.files["assets/site.css"],
    );
    expect((await fetch(f.base + "/fixture/report?raw=1")).status).toBe(404);
  });
  it("keeps bundle redirect and responds clearly to unsupported rendering without rejecting publication", async () => {
    const redirect = await fetch(f.base + "/fixture/report", {
      redirect: "manual",
    });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("/fixture/report/");
    const r = await fetch(f.base + "/fixture/unsupported/");
    expect(r.status).toBe(422);
    const html = await r.text();
    expect(html).toContain("Bundle rendering unavailable");
    expect(html).toMatch(/rel="icon" href="data:image\/svg\+xml;base64,/);
    expect(html).toContain("?raw=1");
    expect(r.headers.get("content-security-policy")).toContain("sandbox");
    const raw = await fetch(f.base + "/fixture/unsupported/index.html?raw=1");
    expect(raw.status).toBe(200);
    expect(await raw.text()).toContain("https://example.org/remote.js");
  });
  it("renders cosmetic service-root icons without changing raw bytes or the app icon route", async () => {
    const original = Buffer.from(
      '<link rel="icon" href="/favicon.ico"><p>Actual report</p>',
    );
    await f.publish({ "index.html": original }, "icon-report");
    const r = await fetch(f.base + "/fixture/icon-report/");
    expect(r.status).toBe(200);
    expect(await r.text()).toMatch(
      /rel="icon" href="data:image\/svg\+xml;base64,/,
    );
    expect(
      Buffer.from(
        await (
          await fetch(f.base + "/fixture/icon-report/index.html?raw=1")
        ).arrayBuffer(),
      ),
    ).toEqual(original);
    const appIcon = await fetch(f.base + "/favicon.ico", {
      redirect: "manual",
    });
    expect(appIcon.status).toBe(302);
    expect(appIcon.headers.get("location")).toBe("/assets/favicon.svg");
  });
  it("does not reuse stale generated output after a bundle overwrite", async () => {
    const before = await (await fetch(f.base + "/fixture/report/")).text();
    const changed = {
      ...f.files,
      "data.json": Buffer.from('{"message":"new generation","value":99}'),
    };
    await f.publish(changed, "report", true);
    const after = await (await fetch(f.base + "/fixture/report/")).text();
    expect(after).not.toBe(before);
    const raw = (await (
      await fetch(f.base + "/fixture/report/data.json")
    ).json()) as { value: number };
    expect(raw.value).toBe(99);
  });
  it.each([
    "percent%.html",
    "encoded%23.html",
    "encoded%3F.html",
    "encoded%25.html",
    "report%20name.html",
    "index.html#frag.html",
    "index.html?query.html",
    "nested%/page#?.html",
    "nested%23/page%25.html",
  ])("preserves encoded member URL for %s", async (name) => {
    const original = Buffer.from("<p>EXACT MEMBER</p>");
    await f.publish(
      {
        "index.html": Buffer.from("<p>WRONG MEMBER</p>"),
        "encoded#.html": Buffer.from("<p>WRONG MEMBER</p>"),
        "encoded?.html": Buffer.from("<p>WRONG MEMBER</p>"),
        "encoded%.html": Buffer.from("<p>WRONG MEMBER</p>"),
        "report name.html": Buffer.from("<p>WRONG MEMBER</p>"),
        [name]: original,
      },
      "encoded-report",
    );
    const url =
      f.base +
      "/fixture/encoded-report/" +
      name.split("/").map(encodeURIComponent).join("/");
    const rendered = await fetch(url);
    expect(rendered.status).toBe(200);
    expect(rendered.headers.get("content-security-policy")).toBe(
      "sandbox allow-scripts allow-downloads allow-forms allow-popups",
    );
    const html = await rendered.text();
    expect(html).toContain("EXACT MEMBER");
    expect(html).not.toContain("WRONG MEMBER");
    const raw = await fetch(url + "?raw=1");
    expect(raw.status).toBe(200);
    expect(Buffer.from(await raw.arrayBuffer())).toEqual(original);
  });
  it("requires authenticated viewing and denies opaque-origin library mutations", async () => {
    expect((await fetch(f.inner + "/fixture/report/")).status).toBe(401);
    const before = await f.snapshot();
    const r = await fetch(f.base + "/api/organization", {
      method: "POST",
      headers: { Origin: "null", "Content-Type": "text/plain" },
      body: JSON.stringify({
        action: "create_folder",
        project: "fixture",
        folder: "must-not-exist",
      }),
    });
    expect(r.status).toBe(403);
    const after = await f.snapshot();
    expect(after.head).toBe(before.head);
    expect(after.organization).toBe(before.organization);
    // Positive control: the synthetic trusted human's normal origin still works.
    const valid = await fetch(f.base + "/api/organization", {
      method: "POST",
      headers: { Origin: f.base, "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "create_folder",
        project: "fixture",
        folder: "normal-human-folder",
      }),
    });
    expect(valid.status).toBe(200);
  });
});
