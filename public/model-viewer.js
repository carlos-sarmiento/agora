(() => {
  "use strict";
  const root = document.querySelector(".model-viewer");
  if (!root) return;
  const canvas = root.querySelector("canvas"),
    status = root.querySelector("[role=status]");
  let gl,
    program,
    buffer,
    observer,
    disposed = false,
    count = 0,
    yaw = 0.5,
    pitch = 0.65,
    zoom = 1,
    drag = null;
  function fail(message) {
    root.dataset.state = "error";
    status.textContent = message + " Original download remains available.";
    root.querySelectorAll("button").forEach((b) => (b.disabled = true));
  }
  // Must match MAX_TRIANGLES and PREVIEW_MAGIC in src/model-preview.ts.
  const MAX_TRIANGLES = 1000000,
    MAGIC = 0x31504741;
  function vec(v) {
    return Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
  }
  // Binary body: magic, header length, JSON header, float32 positions (LE).
  function decode(body) {
    const view = new DataView(body);
    if (body.byteLength < 8 || view.getUint32(0, true) !== MAGIC)
      throw Error("Invalid preview geometry.");
    const size = view.getUint32(4, true);
    if (size > 4096 || 8 + size > body.byteLength || (8 + size) % 4)
      throw Error("Invalid geometry metadata.");
    let data;
    try {
      data = JSON.parse(
        new TextDecoder().decode(new Uint8Array(body, 8, size)),
      );
    } catch {
      throw Error("Invalid geometry metadata.");
    }
    if (
      !data ||
      !data.bounds ||
      ![data.bounds.min, data.bounds.max, data.origin].every(vec) ||
      !Number.isInteger(data.objects) ||
      data.objects < 1 ||
      !Number.isInteger(data.triangles) ||
      data.triangles < 1 ||
      data.triangles > MAX_TRIANGLES
    )
      throw Error("Invalid or oversized preview geometry.");
    if (body.byteLength - 8 - size !== data.triangles * 36)
      throw Error("Invalid geometry metadata.");
    const p = new Float32Array(data.triangles * 9);
    for (let i = 0, at = 8 + size; i < p.length; i++, at += 4) {
      p[i] = view.getFloat32(at, true);
      if (!Number.isFinite(p[i])) throw Error("Invalid preview geometry.");
    }
    return { data, p };
  }
  function shader(type, source) {
    const s = gl.createShader(type);
    gl.shaderSource(s, source);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
      throw Error("WebGL shader unavailable");
    return s;
  }
  function draw() {
    if (disposed || !count) return;
    const dpr = Math.min(devicePixelRatio || 1, 2),
      w = Math.max(1, Math.round(canvas.clientWidth * dpr)),
      h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    canvas.width = w;
    canvas.height = h;
    gl.viewport(0, 0, w, h);
    gl.clearColor(0.96, 0.975, 0.985, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.uniform2f(gl.getUniformLocation(program, "angle"), yaw, pitch);
    gl.uniform2f(
      gl.getUniformLocation(program, "scale"),
      zoom * Math.min(1, h / w) * 0.85,
      zoom * Math.min(1, w / h) * 0.85,
    );
    gl.drawArrays(gl.TRIANGLES, 0, count);
    root.dataset.view = [yaw, pitch, zoom].join(",");
  }
  function action(a) {
    if (a === "fit") {
      yaw = 0.5;
      pitch = 0.65;
      zoom = 1;
    } else
      zoom = Math.max(0.1, Math.min(15, zoom * (a === "in" ? 1.2 : 1 / 1.2)));
    draw();
  }
  root
    .querySelectorAll("[data-action]")
    .forEach((b) =>
      b.addEventListener("click", () => action(b.dataset.action)),
    );
  canvas.addEventListener("pointerdown", (e) => {
    drag = [e.clientX, e.clientY];
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!drag) return;
    yaw += (e.clientX - drag[0]) * 0.01;
    pitch = Math.max(
      -1.55,
      Math.min(1.55, pitch + (e.clientY - drag[1]) * 0.01),
    );
    drag = [e.clientX, e.clientY];
    draw();
  });
  canvas.addEventListener("pointerup", () => {
    drag = null;
  });
  canvas.addEventListener("pointercancel", () => {
    drag = null;
  });
  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      action(e.deltaY < 0 ? "in" : "out");
    },
    { passive: false },
  );
  canvas.addEventListener("keydown", (e) => {
    if (
      [
        "+",
        "=",
        "-",
        "0",
        "ArrowLeft",
        "ArrowRight",
        "ArrowUp",
        "ArrowDown",
      ].includes(e.key)
    ) {
      e.preventDefault();
      if (e.key === "0") action("fit");
      else if (["+", "=", "-"].includes(e.key))
        action(e.key === "-" ? "out" : "in");
      else {
        yaw +=
          e.key === "ArrowLeft" ? -0.12 : e.key === "ArrowRight" ? 0.12 : 0;
        pitch = Math.max(
          -1.55,
          Math.min(
            1.55,
            pitch +
              (e.key === "ArrowUp" ? -0.12 : e.key === "ArrowDown" ? 0.12 : 0),
          ),
        );
        draw();
      }
    }
  });
  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    disposed = true;
    fail("The graphics context was lost. Reload to retry.");
  });
  const controller = new AbortController();
  addEventListener(
    "pagehide",
    () => {
      disposed = true;
      controller.abort();
      observer?.disconnect();
      if (gl) {
        if (buffer) gl.deleteBuffer(buffer);
        if (program) gl.deleteProgram(program);
      }
    },
    { once: true },
  );
  (async () => {
    try {
      gl = canvas.getContext("webgl", { antialias: true });
      if (!gl) {
        fail("WebGL is unavailable in this browser.");
        return;
      }
      const response = await fetch(root.dataset.preview, {
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (!response.ok) {
        let reason = "Unable to load model preview.";
        try {
          reason = (await response.json()).error || reason;
        } catch {}
        throw Error(reason);
      }
      const { data, p } = decode(await response.arrayBuffer());
      if (disposed) return;
      const min = data.bounds.min,
        max = data.bounds.max,
        origin = data.origin,
        center = min.map((v, i) => (v + max[i]) / 2 - origin[i]),
        radius = Math.hypot(...max.map((v, i) => (v - min[i]) / 2));
      if (!Number.isFinite(radius) || radius <= 0)
        throw Error("Geometry has no renderable extent.");
      // 16 bytes per corner: float32 position, then a byte-packed unit normal.
      const vertices = new ArrayBuffer((p.length / 3) * 16),
        floats = new Float32Array(vertices),
        bytes = new Int8Array(vertices);
      for (let i = 0; i < p.length; i += 9) {
        const a = [p[i + 3] - p[i], p[i + 4] - p[i + 1], p[i + 5] - p[i + 2]],
          b = [p[i + 6] - p[i], p[i + 7] - p[i + 1], p[i + 8] - p[i + 2]],
          n = [
            a[1] * b[2] - a[2] * b[1],
            a[2] * b[0] - a[0] * b[2],
            a[0] * b[1] - a[1] * b[0],
          ],
          len = Math.hypot(...n) || 1;
        for (let v = 0; v < 3; v++) {
          const corner = i / 3 + v;
          for (let k = 0; k < 3; k++) {
            floats[corner * 4 + k] = (p[i + v * 3 + k] - center[k]) / radius;
            bytes[corner * 16 + 12 + k] = Math.round((n[k] / len) * 127);
          }
        }
      }
      program = gl.createProgram();
      const vs = shader(
        gl.VERTEX_SHADER,
        "attribute vec3 pos;attribute vec3 normal;uniform vec2 angle;uniform vec2 scale;varying float light;vec3 rotate(vec3 p){float c=cos(angle.x),s=sin(angle.x);vec3 q=vec3(c*p.x-s*p.y,s*p.x+c*p.y,p.z);c=cos(angle.y);s=sin(angle.y);return vec3(q.x,c*q.y-s*q.z,s*q.y+c*q.z);}void main(){vec3 p=rotate(pos);vec3 n=rotate(normal);gl_Position=vec4(p.x*scale.x,p.z*scale.y,-p.y*.5,1.);light=.35+.65*abs(dot(n,normalize(vec3(-.3,-.6,.8))));}",
      );
      const fs = shader(
        gl.FRAGMENT_SHADER,
        "precision mediump float;varying float light;void main(){gl_FragColor=vec4(vec3(.12,.48,.62)*light,1.);}",
      );
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS))
        throw Error("Unable to initialize geometry renderer.");
      gl.useProgram(program);
      buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
      for (const [name, type, normalized, offset] of [
        ["pos", gl.FLOAT, false, 0],
        ["normal", gl.BYTE, true, 12],
      ]) {
        const a = gl.getAttribLocation(program, name);
        gl.enableVertexAttribArray(a);
        gl.vertexAttribPointer(a, 3, type, normalized, 16, offset);
      }
      gl.enable(gl.DEPTH_TEST);
      count = p.length / 3;
      status.textContent =
        data.objects +
        " objects · " +
        data.triangles.toLocaleString() +
        " triangles · " +
        max.map((v, i) => (v - min[i]).toFixed(2)).join(" × ") +
        " mm";
      root.dataset.state = "ready";
      observer = new ResizeObserver(draw);
      observer.observe(canvas);
      draw();
    } catch (e) {
      if (!disposed) fail(e.message || "Unable to preview this model.");
    }
  })();
})();
