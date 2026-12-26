import Electrobun, {
  BrowserWindow,
  BrowserView,
  ApplicationMenu,
  Utils,
} from "electrobun/bun";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { changesLibrary, schemas, type Command } from "../shared/contracts";
import { AppError, type Result, type AppEvent, type PdfExportResult } from "../shared/types";
import type { BunnyRPC } from "../shared/rpc";
import { dialog, resources } from "../platform/native";
import { Credentials } from "../platform/credentials";
import { ServiceHost } from "../platform/service-host";
import { acquireInstance } from "../platform/instance";
import { createLog } from "../platform/log";
const root = () =>
  resolve(
    process.env.RESEARCHBUNNY_DATA_DIR ??
      join(homedir(), "Library", "Application Support", "ResearchBunny"),
  );
mkdirSync(root(), { recursive: true });
const log = createLog(root(), "main");
const credentials = new Credentials(root());
let libraryRoot = join(root(), "library");
let window: BrowserWindow | null = null;
const emit = (event: AppEvent) => {
  if (event.type === "attention") attention(event.message, event.pid);
  // A report runs for hours; say so when it is done, even with the app in the background.
  if ((event.type === "genealogy" || event.type === "research") && event.finished) Utils.showNotification({ title: event.finished.title, body: event.finished.body });
  if (window) hostRpc.send.event(event);
};
/** The app's Chrome needs the person: hand it focus if ResearchBunny is in front, else say so in a notification. */
function attention(message: string, pid?: number) {
  let activated: boolean;
  try { activated = !!pid && dialog.activate(pid); } catch { activated = false; }
  if (!activated) Utils.showNotification({ title: "ResearchBunny 전용 Chrome", body: message });
}
const service = new ServiceHost(
  join(resources, "runtime", "service.js"),
  join(resources, "runtime", "pdf-worker.cjs"),
  emit,
  root(),
);
const rpc = service.call.bind(service);
async function startService() {
  await service.start(libraryRoot, credentials.secrets);
}
function atomicJson(path: string, value: unknown) {
  const temp = path + ".staging";
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  renameSync(temp, path);
}
async function command(name: Command, input: any): Promise<any> {
  const args = (schemas[name] as any).parse(input);
  switch (name) {
    case "choosePdfMatch": {
      const result = await dialog.showOpenDialog(window!, {
        title: "기존 아카이브에 연결할 PDF 폴더 선택",
        properties: ["openDirectory"],
      });
      return result.canceled ? null : rpc("pdfMatch", { projectId: args.projectId, paths: result.filePaths });
    }
    case "chooseShelfRoot": {
      const result = await dialog.showOpenDialog(window!, {
        title: "서고 폴더 선택 (예: /Volumes/LIBRARY/Articles)",
        properties: ["openDirectory"],
      });
      return result.canceled ? null : result.filePaths[0];
    }
    case "shelfReveal": {
      Utils.showItemInFolder(await rpc<string>("shelfFilePath", args));
      return;
    }
    case "chooseDownloadDirectory": {
      const result = await dialog.showOpenDialog(window!, {
        title: "직접 내려받은 PDF가 저장되는 다운로드 폴더 선택",
        properties: ["openDirectory"],
      });
      if (result.canceled) return null;
      await rpc("rememberDownloadDirectory", {directory:result.filePaths[0]});
      return result.filePaths[0];
    }
    case "openChromeLogin": {
      const { pid } = await rpc<{ pid?: number }>("openChromeLogin", {});
      // The click came from this app, so it can hand focus to the login window.
      if (pid) attention("앱 전용 Chrome에서 기관·출판사에 로그인하세요.", pid);
      return;
    }
    case "chooseScholarPenRoot": {
      const result = await dialog.showOpenDialog(window!, {
        title: "ScholarPen 공유 폴더 선택 (프로젝트 폴더들이 들어 있는 폴더)",
        properties: ["openDirectory"],
      });
      return result.canceled ? null : result.filePaths[0];
    }
    case "chooseGenealogyFolder": {
      const result = await dialog.showOpenDialog(window!, {
        title: "계보 리포트 작업 폴더 선택",
        properties: ["openDirectory", "createDirectory"],
      });
      return result.canceled ? null : result.filePaths[0];
    }
    case "genealogyOpenOutput": {
      const path = await rpc<string>("genealogyOutputPath", args);
      if (!Utils.openPath(path)) Utils.showItemInFolder(path);
      return;
    }
    case "genealogyReveal": {
      const path = await rpc<string>("genealogyWorkspace", args);
      if (!Utils.openPath(path)) throw new AppError("OPEN_FILE", "작업 폴더를 열지 못했습니다. 아직 만들어지지 않았다면 자료 준비를 먼저 실행하세요.");
      return;
    }
    case "researchOpenOutput": {
      const path = await rpc<string>("researchOutputPath", args);
      if (!Utils.openPath(path)) Utils.showItemInFolder(path);
      return;
    }
    case "researchReveal": {
      const path = await rpc<string>("researchWorkspace", args);
      if (!Utils.openPath(path)) throw new AppError("OPEN_FILE", "작업 폴더가 아직 없습니다. 리포트를 완성하면 만들어집니다.");
      return;
    }
    case "chooseBib": {
      const result = await dialog.showOpenDialog(window!, {
        properties: ["openFile"],
        filters: [{ name: "BibTeX", extensions: ["bib", "bibtex"] }],
      });
      return result.canceled
        ? null
        : rpc("previewBibFile", { path: result.filePaths[0] });
    }
    case "choosePdf": {
      const result = await dialog.showOpenDialog(window!, {
        properties: args.folder
          ? ["openDirectory", "multiSelections"]
          : ["openFile", "multiSelections"],
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      return result.canceled
        ? null
        : rpc("pdfImport", {
            projectId: args.projectId,
            paths: result.filePaths,
            options: {
              mode: args.mode,
              collectionId: args.collectionId,
              mapFolders: args.mapFolders,
              workId: args.workId,
            },
          });
    }
    case "attachmentAction": {
      if (args.action === "relink") {
        const result = await dialog.showOpenDialog(window!, {
          properties: ["openFile"],
          filters: [{ name: "PDF", extensions: ["pdf"] }],
        });
        if (!result.canceled)
          await rpc("relink", {
            attachmentId: args.attachmentId,
            path: result.filePaths[0],
          });
      } else {
        const path = await rpc<string>("attachmentPath", args);
        if (args.action === "reveal") Utils.showItemInFolder(path);
        else {
          const opened = Utils.openPath(path);
          if (!opened)
            throw new AppError(
              "OPEN_FILE",
              "PDF를 열지 못했습니다. 파일 연결을 확인하세요.",
            );
        }
      }
      return;
    }
    case "exportEvidence": {
      const result = await dialog.showSaveDialog(window!, {
        defaultPath: `근거 표.${args.format}`,
        filters: [args.format === "csv" ? { name: "CSV", extensions: ["csv"] } : { name: "Markdown", extensions: ["md"] }],
      });
      return result.canceled ? null : rpc("performEvidenceExport", { ...args, path: result.filePath });
    }
    case "exportBib": {
      const result = await dialog.showSaveDialog(window!, {
        defaultPath: "ResearchBunny.bib",
        filters: [{ name: "BibTeX", extensions: ["bib"] }],
      });
      return result.canceled
        ? null
        : rpc("performExport", { ...args, path: result.filePath });
    }
    case "exportPdfs": {
      const result = await dialog.showOpenDialog(window!, {
        title: "PDF 분류 폴더를 내보낼 위치 선택",
        properties: ["openDirectory"],
      });
      if (result.canceled) return null;
      const exported = await rpc<PdfExportResult>("performPdfExport", { ...args, parent: result.filePaths[0] });
      Utils.showItemInFolder(exported.path);
      return exported;
    }
    case "backup": {
      const result = await dialog.showSaveDialog(window!, {
        title: "새 백업 폴더 저장",
        defaultPath: `ResearchBunny-${new Date().toISOString().slice(0, 10)}.researchbunny`,
        buttonLabel: "백업 생성",
      });
      return result.canceled
        ? null
        : rpc("backup", { ...args, path: result.filePath });
    }
    case "restoreBackup": {
      const result = await dialog.showOpenDialog(window!, {
        title: "ResearchBunny 백업 폴더 선택",
        properties: ["openDirectory"],
      });
      if (result.canceled) return null;
      const restored = await rpc<{ path: string; missing: string[] }>(
        "restore",
        {
          path: result.filePaths[0],
          destination: join(root(), "libraries", "restored-" + randomUUID()),
        },
      );
      await service.stop();
      libraryRoot = restored.path;
      atomicJson(join(root(), "library-location.json"), { path: libraryRoot });
      await startService();
      return restored;
    }
    case "codexLogin": {
      const url = await rpc<string>("codexLogin", {});
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== "https:" || !["auth.openai.com", "chatgpt.com"].includes(parsed.hostname) || parsed.username || parsed.password)
          throw new AppError("CODEX_LOGIN", "올바르지 않은 로그인 주소입니다.");
        await Utils.openExternal(parsed.toString());
      } catch (error) { await rpc("codexCancelLogin", {}).catch(() => {}); throw error; }
      return;
    }
    case "saveSettings":
      await credentials.save(args);
      await rpc("init", credentials.secrets);
      {
        const { openalexKey: _oa, openaiKey: _ai, ollamaKey: _ol, pubmedKey: _pm, tinyfishKey: _tf, ...settings } = args;
        const result = await rpc(name, settings);
        return result;
      }
    case "chatOpenSource":
      await Utils.openExternal(await rpc<string>("chatSourceUrl", args));
      return;
    case "publishedOpen":
      await Utils.openExternal(await rpc<string>("publishedUrl", args));
      return;
    case "openExternal": {
      if (args.kind === "data-folder") {
        await Utils.openPath(libraryRoot);
        return;
      }
      const url =
        args.kind === "openalex-settings"
          ? "https://openalex.org/settings/api"
          : args.kind === "openai-settings"
            ? "https://platform.openai.com/api-keys"
            : args.kind === "ollama-settings" ? "https://ollama.com/settings/keys"
            : args.kind === "pubmed-settings" ? "https://www.ncbi.nlm.nih.gov/account/settings/"
            : args.kind === "tinyfish-settings" ? "https://www.tinyfish.ai/"
            : args.workId
              ? await rpc<string>("externalUrl", args)
              : null;
      if (!url) throw new AppError("NO_URL", "이 문헌의 링크가 없습니다.");
      await Utils.openExternal(url);
      return;
    }
    default:
      return rpc(name, args);
  }
}

const hostRpc = BrowserView.defineRPC<BunnyRPC>({
  maxRequestTime: 300000,
  handlers: {
    messages: {},
    requests: {
      command: async ({ name, input }): Promise<Result<unknown>> => {
        try {
          if (!Object.hasOwn(schemas, name))
            throw new AppError("FORBIDDEN", "허용되지 않은 명령입니다.");
          if (process.env.RESEARCHBUNNY_TEST === "1")
            writeFileSync(join(root(), "commands.log"), `${name}:start\n`, {
              flag: "a",
            });
          const data: unknown = await command(name as Command, input);
          if (process.env.RESEARCHBUNNY_TEST === "1")
            writeFileSync(join(root(), "commands.log"), `${name}:done\n`, {
              flag: "a",
            });
          if (changesLibrary(name as Command, input, data))
            emit({ type: "changed" });
          return { ok: true, data };
        } catch (error) {
          // A refused request has its own message; anything else is a fault worth a trace.
          if (!(error instanceof AppError)) log("error", `Command ${name} failed`, error);
          return {
            ok: false,
            error: {
              code: error instanceof AppError ? error.code : "INVALID_REQUEST",
              message:
                error instanceof AppError
                  ? error.message
                  : "입력 형식 또는 파일 접근을 확인하세요. 작업을 완료하지 못했습니다.",
              retryable: error instanceof AppError ? error.retryable : false,
            },
          };
        }
      },
    },
  },
});
let shuttingDown = false;
Electrobun.events.on("before-quit", (event) => {
  if (shuttingDown) return;
  event.response = { allow: false };
  shuttingDown = true;
  void service.stop().finally(() => Utils.quit());
});
async function main() {
  if (!(await acquireInstance(root(), () => window?.show()))) {
    Utils.quit();
    return;
  }
  const location = join(root(), "library-location.json");
  if (existsSync(location)) {
    const saved: unknown = JSON.parse(readFileSync(location, "utf8"));
    if (
      saved &&
      typeof saved === "object" &&
      "path" in saved &&
      typeof saved.path === "string"
    ) {
      if (!existsSync(saved.path))
        throw new AppError(
          "LIBRARY_MISSING",
          "기존 라이브러리 경로에 접근할 수 없습니다. 외장 디스크 연결을 확인하세요.",
        );
      libraryRoot = saved.path;
    }
  }
  await credentials.load();
  await credentials.ensureBrowserKey().catch(() => {});
  await startService();
  ApplicationMenu.setApplicationMenu([
    {
      label: "ResearchBunny",
      submenu: [
        { role: "about" },
        { type: "divider" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "showAll" },
        { type: "divider" },
        { label: "종료", action: "quit", accelerator: "CmdOrCtrl+Q" },
      ],
    },
    {
      label: "편집",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "divider" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "창",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        { role: "toggleFullScreen" },
        { role: "bringAllToFront" },
      ],
    },
  ]);
  ApplicationMenu.on("application-menu-clicked", () => Utils.quit());
  const url = "views://main/index.html";
  window = new BrowserWindow({
    title: "ResearchBunny",
    url,
    renderer: "native",
    rpc: hostRpc,
    titleBarStyle: "hiddenInset",
    trafficLightOffset: { x: 20, y: 22 },
    frame: { x: 80, y: 60, width: 1510, height: 960 },
    navigationRules: JSON.stringify(["^*", url]),
  });
  window.webview.setNavigationRules(["^*", url]);
}
main().catch(async (error: unknown) => {
  log("error", "The app could not start", error);
  await Utils.showMessageBox({
    type: "error",
    title: "ResearchBunny",
    message:
      error instanceof AppError
        ? error.message
        : "로컬 자료 서비스를 시작하지 못했습니다. 기존 데이터는 유지됩니다.",
  });
  Utils.quit();
});
