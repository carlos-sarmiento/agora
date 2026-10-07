// Temporary synthetic browser preview, never a production deployment entrypoint.
import { startBundleFixture } from "../test/bundle-fixture.js";
const fixture = await startBundleFixture({
  faviconAuthTrap: true,
  port: Number(process.env.PORT ?? 8700),
  host: "0.0.0.0",
  publicUrl:
    process.env.PUBLIC_URL ?? "https://agora-bundle-preview.example.com",
});
console.log(
  "Synthetic fixture ready: /fixture/report/ and /fixture/report/index.html?raw=1; state /fixture/state",
);
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.on(signal, () => {
    void fixture.close().then(() => process.exit(0));
  });
