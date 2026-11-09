import { Worker } from "node:worker_threads";

// Bound CPU/memory off the HTTP event loop; reject excess work rather than queue it.
let active = 0;
export async function modelPreview(
  path: string,
  format: "stl" | "3mf",
): Promise<unknown> {
  if (active >= 2)
    throw new Error("Preview service is busy. Please try again shortly.");
  active++;
  try {
    return await new Promise((resolve, reject) => {
      const module = new URL(
        import.meta.url.endsWith(".ts")
          ? "./model-preview.ts"
          : "./model-preview.js",
        import.meta.url,
      ).href;
      const worker = new Worker(
        `
        const {parentPort,workerData}=require('node:worker_threads');
        import(workerData.module).then(async m=>{
          try { parentPort.postMessage({ok:true,data:await m.parseModelPreview(workerData.path,workerData.format)}); }
          catch(e) { parentPort.postMessage({ok:false,error:e instanceof m.ModelPreviewError ? e.message : 'Unable to preview this model safely.'}); }
        }).catch(()=>parentPort.postMessage({ok:false,error:'Model preview is unavailable.'}));
      `,
        {
          eval: true,
          workerData: { module, path, format },
          resourceLimits: {
            maxOldGenerationSizeMb: 256,
            maxYoungGenerationSizeMb: 32,
          },
          execArgv: [],
        },
      );
      let settled = false;
      const finish = (error: string | null, data?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void worker.terminate().then(
          () => (error ? reject(new Error(error)) : resolve(data)),
          () => reject(new Error("Model preview worker cleanup failed.")),
        );
      };
      const timer = setTimeout(
        () => finish("Model preview exceeded the 15-second processing limit."),
        15000,
      );
      worker.once(
        "message",
        (result: { ok: boolean; data?: unknown; error?: string }) =>
          finish(
            result.ok
              ? null
              : (result.error ?? "Unable to preview this model."),
            result.data,
          ),
      );
      worker.once("error", () =>
        finish(
          "Model preview exceeded resource limits or could not be processed.",
        ),
      );
      worker.once("exit", () =>
        finish("Model preview stopped before completion."),
      );
    });
  } finally {
    active--;
  }
}
