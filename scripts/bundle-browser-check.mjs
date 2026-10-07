// Real Chromium via the session's sanctioned CDP endpoint. Only requests for
// this synthetic fixture origin are relayed; no production auth is forwarded.
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
const cdp = process.env.CDP_BASE_URL;
const upstream = process.env.FIXTURE_UPSTREAM ?? "http://fixture-upstream";
const origin = "https://agora-bundle-preview.example.com";
if (!cdp) throw new Error("CDP_BASE_URL from browser_status is required");
const tabs = await (await fetch(cdp + "/json/list")).json();
const tab = tabs.find((t) => t.type === "page");
if (!tab) throw new Error("No session browser page");
const url = new URL(tab.webSocketDebuggerUrl);
url.host = new URL(cdp).host;
const socket = new WebSocket(url);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});
let seq = 0;
const waiting = new Map();
const errors = [];
const browserRequests = [];
const pending = new Set();
function call(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timeout = setTimeout(() => {
      waiting.delete(id);
      reject(new Error("CDP command timeout: " + method));
    }, 15000);
    waiting.set(id, { resolve, reject, timeout });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function relay(path, options = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      upstream + path,
      {
        method: options.method ?? "GET",
        headers: { Host: new URL(origin).host, ...options.headers },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => {
          const headers = new Headers();
          for (const [name, value] of Object.entries(res.headers))
            if (value !== undefined)
              headers.set(
                name,
                Array.isArray(value) ? value.join(", ") : value,
              );
          resolve(
            new Response(Buffer.concat(chunks), {
              status: res.statusCode,
              headers,
            }),
          );
        });
      },
    );
    req.on("error", reject);
    req.setTimeout(10000, () =>
      req.destroy(new Error("Fixture relay timeout")),
    );
    if (options.body) req.write(options.body);
    req.end();
  });
}
async function intercept(p) {
  const request = p.request;
  const u = new URL(request.url);
  if (u.origin !== origin) {
    await call("Fetch.continueRequest", { requestId: p.requestId });
    return;
  }
  const headers = {};
  for (const [name, value] of Object.entries(request.headers))
    if (
      [
        "origin",
        "content-type",
        "access-control-request-method",
        "access-control-request-headers",
      ].includes(name.toLowerCase())
    )
      headers[name] = value;
  const response = await relay(u.pathname + u.search, {
    method: request.method,
    headers,
    body: request.postData ?? undefined,
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  const responseHeaders = [];
  for (const [name, value] of response.headers)
    if (
      ![
        "connection",
        "transfer-encoding",
        "content-encoding",
        "content-length",
      ].includes(name)
    )
      responseHeaders.push({ name, value });
  await call("Fetch.fulfillRequest", {
    requestId: p.requestId,
    responseCode: response.status,
    responseHeaders,
    body: bytes.toString("base64"),
  });
}
socket.addEventListener("message", (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id) {
    const item = waiting.get(msg.id);
    if (!item) return;
    waiting.delete(msg.id);
    clearTimeout(item.timeout);
    if (msg.error) item.reject(new Error(msg.error.message));
    else item.resolve(msg.result);
  } else if (msg.method === "Network.requestWillBeSent") {
    const u = new URL(msg.params.request.url);
    browserRequests.push({
      host: u.hostname,
      path: u.pathname,
      type: msg.params.type,
    });
  } else if (msg.method === "Fetch.requestPaused") {
    const task = intercept(msg.params).catch((e) => {
      errors.push(e.message);
      return call("Fetch.failRequest", {
        requestId: msg.params.requestId,
        errorReason: "Failed",
      }).catch(() => {});
    });
    pending.add(task);
    void task.finally(() => pending.delete(task));
  }
});
async function evaluate(expression) {
  const r = await call("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result.value;
}
const statuses = `Object.fromEntries(['classic','module','data','storage','library','write','font'].map(id=>[id,document.getElementById(id)?.textContent]))`;
async function view(path) {
  await call("Page.navigate", { url: origin + path });
  await evaluate(
    `new Promise((resolve,reject)=>{const start=Date.now();const timer=setInterval(()=>{const s=${statuses};if(['classic','data','storage','library','write','font'].every(k=>s[k]&&s[k]!=='pending')){clearInterval(timer);resolve(true);}else if(Date.now()-start>8000){clearInterval(timer);reject(new Error('Fixture did not finish'));}},50);})`,
  );
  return evaluate(
    `({statuses:${statuses},origin:window.origin,color:getComputedStyle(document.getElementById('data')).color,fontFamily:getComputedStyle(document.body).fontFamily,imageWidth:document.getElementById('logo').naturalWidth,mediaReady:document.getElementById('media').readyState})`,
  );
}
try {
  await call("Page.enable");
  await call("Network.enable");
  await call("Network.setCacheDisabled", { cacheDisabled: true });
  await call("Fetch.enable", {
    patterns: [{ urlPattern: origin + "/*", requestStage: "Request" }],
  });
  const readiness = await relay("/fixture/state");
  assert.equal(
    readiness.status,
    200,
    "Synthetic fixture must be ready before browser navigation",
  );
  await readiness.json();
  async function iconView(path) {
    const start = browserRequests.length;
    await call("Page.navigate", { url: origin + path });
    await evaluate(
      `new Promise((resolve,reject)=>{const start=Date.now();const t=setInterval(()=>{if(document.getElementById("icon-control")&&document.readyState==="complete"){clearInterval(t);setTimeout(resolve,1200);}else if(Date.now()-start>8000){clearInterval(t);reject(new Error("Icon control failed"));}},25);})`,
    );
    return browserRequests.slice(start);
  }
  const rawIconRequests = await iconView(
    "/fixture/icon-control/index.html?raw=1",
  );
  assert.ok(
    rawIconRequests.some((r) => r.path === "/favicon.ico"),
    "Raw root icon must reproduce browser-UI request",
  );
  assert.ok(
    rawIconRequests.some((r) => r.path === "/fixture/auth-signin"),
    "Control must enter synthetic auth redirect chain",
  );
  for (const path of ["/fixture/icon-control/", "/fixture/icon-implicit/"]) {
    const requests = await iconView(path);
    assert.ok(
      !requests.some(
        (r) => r.path === "/favicon.ico" || r.path.startsWith("/fixture/auth-"),
      ),
      "Generated icon must never request the authenticated favicon or portal",
    );
    assert.ok(
      await evaluate(
        `document.querySelector('link[rel="icon"]').href.startsWith('data:image/')`,
      ),
    );
  }
  const before = await (await relay("/fixture/state")).json();
  const raw = await view("/fixture/report/index.html?raw=1");
  assert.match(raw.statuses.data, /data failed/);
  assert.equal(raw.statuses.module, "pending");
  assert.equal(raw.statuses.storage, "storage denied");
  assert.equal(raw.statuses.library, "library blocked");
  assert.equal(raw.statuses.write, "write blocked");
  assert.equal(raw.origin, "null");
  const middle = await (await relay("/fixture/state")).json();
  const rendered = await view("/fixture/report/");
  assert.equal(rendered.statuses.classic, "classic executed");
  assert.equal(rendered.statuses.module, "module 42");
  assert.equal(rendered.statuses.data, "JSON fetch worked 42");
  assert.equal(rendered.statuses.font, "font loaded");
  assert.equal(rendered.statuses.storage, "storage denied");
  assert.equal(rendered.statuses.library, "library blocked");
  assert.equal(rendered.statuses.write, "write blocked");
  assert.equal(rendered.origin, "null");
  assert.equal(rendered.color, "rgb(10, 20, 30)");
  assert.equal(rendered.imageWidth, 16);
  assert.ok(rendered.mediaReady >= 1);
  const after = await (await relay("/fixture/state")).json();
  assert.deepEqual(after.hashes, before.hashes);
  assert.equal(after.head, before.head);
  assert.equal(after.organization, before.organization);
  const generatedRequests = after.requests.slice(middle.requests.length);
  assert.ok(
    generatedRequests.some(
      (r) => r.path === "/api/organization" && r.status === 403,
    ),
  );
  assert.ok(
    !generatedRequests.some((r) =>
      /^\/fixture\/report\/(assets|data\.json|main\.js|classic\.js|helper\.js)/.test(
        r.path,
      ),
    ),
  );
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify(
      {
        transport:
          "Session CDP request relay to synthetic fixture only (public gateway unavailable)",
        raw,
        rendered,
        rawIconAuthChain: rawIconRequests,
        generatedFaviconsStayEmbedded: true,
        storedBytesUnchanged: true,
        gitHeadUnchanged: true,
        libraryMutationDenied: true,
        generatedNetworkRequests: generatedRequests,
      },
      null,
      2,
    ),
  );
} finally {
  await Promise.allSettled([...pending]);
  await call("Fetch.disable").catch(() => {});
  socket.close();
}
