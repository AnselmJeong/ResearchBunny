/**
 * Make the DMG people install from: the real app and a link to Applications.
 *
 * The DMG that Electrobun makes itself (build.mac.createDmg) holds a self-extracting
 * wrapper that shows a "Setup" window on first launch. That option is off, and this
 * runs as the postPackage hook instead, after every stable or canary build.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const channel = process.env.ELECTROBUN_BUILD_ENV ?? "stable";
const arch = process.env.ELECTROBUN_ARCH ?? process.arch;
const buildDir = resolve(process.env.ELECTROBUN_BUILD_DIR ?? `build/${channel}-macos-${arch}`);
const artifactDir = resolve(process.env.ELECTROBUN_ARTIFACT_DIR ?? "out/electrobun");

function run(command: string, ...args: string[]): string {
  // The system tar needs the zstd program, which Homebrew installs outside the default PATH.
  const PATH = `${process.env.PATH ?? ""}:/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin`;
  const result = spawnSync(command, args, { encoding: "utf8", env: { ...process.env, PATH } });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed:\n${result.stderr}`);
  return result.stdout;
}

const findApp = (dir: string) => readdirSync(dir).find((name) => name.endsWith(".app"));
const findPayload = (app: string) => readdirSync(join(app, "Contents/Resources")).find((name) => name.endsWith(".tar.zst"));

function assertRealApp(app: string): void {
  if (findPayload(app) || !existsSync(join(app, "Contents/Resources/app")))
    throw new Error(`Not the real app but Electrobun's self-extracting wrapper: ${app}`);
}

function signatureIsValid(app: string): boolean {
  return spawnSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]).status === 0;
}

function makeDmg(): void {
  const wrapperName = findApp(buildDir);
  const payload = wrapperName && findPayload(join(buildDir, wrapperName));
  if (!wrapperName || !payload) throw new Error(`No packaged app in ${buildDir}; run a stable build first`);

  const work = mkdtempSync(join(tmpdir(), "make-dmg-"));
  try {
    const stage = join(work, "stage");
    const mount = join(work, "mount");
    mkdirSync(stage);
    mkdirSync(mount);
    run("/usr/bin/tar", "--zstd", "-xf", join(buildDir, wrapperName, "Contents/Resources", payload), "-C", stage);
    const appName = findApp(stage);
    if (!appName) throw new Error(`The payload of ${wrapperName} holds no app`);
    const app = join(stage, appName);
    assertRealApp(app);
    if (!signatureIsValid(app)) run("/usr/bin/codesign", "--force", "--deep", "--sign", "-", app);
    symlinkSync("/Applications", join(stage, "Applications"));

    // hdiutil can underestimate the size of -srcfolder and run out of space, so set it.
    const kilobytes = Number.parseInt(run("/usr/bin/du", "-sk", stage), 10);
    const size = `${Math.ceil((kilobytes * 1.15) / 1024) + 24}m`;
    const title = appName.slice(0, -".app".length);
    const image = join(work, "image.dmg");
    run("/usr/bin/hdiutil", "create", "-volname", title, "-size", size, "-fs", "HFS+", "-srcfolder", stage, "-format", "ULFO", image);

    // Hand over the image only after checking the app inside it.
    run("/usr/bin/hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mount, image);
    try {
      assertRealApp(join(mount, appName));
      if (!signatureIsValid(join(mount, appName))) throw new Error(`The signature of ${appName} is broken in the DMG`);
    } finally {
      run("/usr/bin/hdiutil", "detach", mount);
    }

    const { version } = JSON.parse(readFileSync(join(app, "Contents/Resources/version.json"), "utf8")) as { version: string };
    const output = join(artifactDir, `${title.replaceAll(" ", "-")}-${version}-${arch}.dmg`);
    mkdirSync(artifactDir, { recursive: true });
    copyFileSync(image, output);
    console.log(`DMG with the real app: ${output} (${(statSync(output).size / 1e6).toFixed(1)} MB)`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// Dev builds have no wrapper and need no DMG.
if (process.platform === "darwin" && channel !== "dev") makeDmg();
