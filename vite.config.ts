import { cpSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import purr from "@purrnet/vite";

const web = resolve("web");
function preserveLegacyAssets() {
  return {
    name: "whaleship-legacy-assets",
    closeBundle() {
      for (const path of ["icons", "img", "styles", "src/vendor", "manifest.webmanifest", "sw.js"]) {
        const from = resolve(web, path);
        if (existsSync(from)) cpSync(from, resolve(web, "dist", path), { recursive: true });
      }
    },
  };
}
export default defineConfig({
  root: web,
  base: "/whaleship/",
  publicDir: false,
  plugins: [purr({ title: "WHALESHIP", tickRate: 30, maxPlayers: 2 }), preserveLegacyAssets()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: { input: {
      index: resolve(web, "index.html"),
      legacy: resolve(web, "legacy.html"),
      how: resolve(web, "how.html"),
      cheetahHow: resolve(web, "cheetah-how.html"),
      control: resolve(web, "control.html"),
    } },
  },
});