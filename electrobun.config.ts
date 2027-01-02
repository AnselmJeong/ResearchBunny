import type { ElectrobunConfig } from "electrobun";
import pkg from "./package.json";
import { electrobunStrings } from "./scripts/electrobun-strings";
const qaRoot = process.env.RESEARCHBUNNY_BUILD_QA_ROOT;
export default {
  app: {
    name: qaRoot ? "ResearchBunny-QA" : "ResearchBunny",
    identifier: qaRoot
      ? "app.researchbunny.desktop.qa"
      : "app.researchbunny.desktop",
    version: pkg.version,
  },
  build: {
    artifactFolder: "out/electrobun",
    bun: {
      entrypoint: "src/main/index.ts",
      minify: true,
      plugins: [electrobunStrings],
      ...(qaRoot
        ? {
            define: {
              "process.env.RESEARCHBUNNY_DATA_DIR": JSON.stringify(qaRoot),
              "process.env.RESEARCHBUNNY_TEST": '"1"',
            },
          }
        : {}),
    },
    // Not below 1.4.0: see scripts/electrobun-strings.ts.
    bunVersion: "1.4.5",
    copy: {
      "dist/renderer": "views/main",
      "dist/runtime": "runtime",
      "dist/native": "native",
    },
    mac: {
      createDmg: false,
      codesign: true,
      bundleCEF: false,
      bundleWGPU: false,
      defaultRenderer: "native",
      icons: "assets/icon.iconset",
    },
  },
  scripts: { postBuild: "scripts/sign.ts", postWrap: "scripts/sign.ts", postPackage: "scripts/make-dmg.ts" },
  release: { generatePatch: false },
  runtime: { exitOnLastWindowClosed: true },
} satisfies ElectrobunConfig;
