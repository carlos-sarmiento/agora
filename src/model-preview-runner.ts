import { Worker } from "node:worker_threads";

// Bound CPU/memory off the HTTP event loop; reject excess work rather than queue it.
let active = 0;
/** Resolves to the binary preview body described by encodePreview. */
export async function modelPreview(
  path: string,
  format: "stl" | "3mf",
): Promise<Uint8Array> {
  if (active >= 2)
    throw new Error("Preview service is busy. Please try again shortly.");
  active++;
  try {
    return await new Promise<Uint8Array>((resolve, reject) => {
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
          try { const data=await m.encodeModelPreview(workerData.path,workerData.format); parentPort.postMessage({ok:true,data},[data.buffer]); }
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
      const finish = (error: string | null, data?: Uint8Array) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void worker.terminate().then(
          () => (error ? reject(new Error(error)) : resolve(data!)),
          () => reject(new Error("Model preview worker cleanup failed.")),
        );
      };
      const timer = setTimeout(
        () => finish("Model preview exceeded the 15-second processing limit."),
        15000,
      );
      worker.once(
        "message",
        (result: { ok: boolean; data?: Uint8Array; error?: string }) =>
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
