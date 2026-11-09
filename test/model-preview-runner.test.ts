import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
const workers = vi.hoisted(() => ({ instances: [] as EventEmitter[] }));
vi.mock("node:worker_threads", () => ({
  Worker: class extends EventEmitter {
    constructor(..._args: unknown[]) {
      super();
      workers.instances.push(this);
    }
    terminate() {
      return Promise.resolve(0);
    }
  },
}));
import { modelPreview } from "../src/model-preview-runner.js";
afterEach(() => {
  workers.instances.length = 0;
  vi.useRealTimers();
});
it("limits concurrent parsing and releases capacity after termination", async () => {
  const a = modelPreview("/a.stl", "stl"),
    b = modelPreview("/b.3mf", "3mf");
  await expect(modelPreview("/c.stl", "stl")).rejects.toThrow("busy");
  workers.instances[0]!.emit("message", { ok: true, data: { triangles: 1 } });
  workers.instances[1]!.emit("message", {
    ok: false,
    error: "Unsupported geometry",
  });
  await expect(a).resolves.toEqual({ triangles: 1 });
  await expect(b).rejects.toThrow("Unsupported geometry");
  const c = modelPreview("/c.stl", "stl");
  workers.instances[2]!.emit("error", new Error("secret path"));
  await expect(c).rejects.toThrow("resource limits");
});
it("terminates bounded work and does not expose raw worker errors", async () => {
  vi.useFakeTimers();
  const promise = modelPreview("/private/file.stl", "stl");
  const assertion = expect(promise).rejects.toThrow("15-second");
  await vi.advanceTimersByTimeAsync(15000);
  await assertion;
});
