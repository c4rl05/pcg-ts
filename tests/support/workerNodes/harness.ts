/**
 * Builds the package and serves the pages for `tests/workerNodes.test.ts`.
 *
 * The question that suite asks is about the BUILT package, installed: do the
 * app's `pcg-ts` and the worker entry share one registry? Aliasing the name
 * to `src/`, as the rest of the suite does, would answer it by construction.
 * So this bundles `src/` the way `tsup` does, with the entries tsup is
 * configured with and code splitting on, into `node_modules/pcg-ts` of a
 * scratch folder, beside a copy of the real `package.json`. The example
 * modules then resolve it through the real `exports` map. It is built from
 * `src/` each time rather than read from `dist/`, so a stale build cannot
 * pass, or fail, in the library's place.
 */
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { dirname, extname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build, transform } from "esbuild";
import type { Browser } from "puppeteer";
import tsupConfig from "../../../tsup.config.js";
import type { ProbeResult } from "./probe.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../../..");
const WORK = join(ROOT, "node_modules/.cache", `pcg-ts-worker-nodes-${process.pid}`);
const PACKAGE = join(WORK, "node_modules/pcg-ts");

/** The example modules, as the app's own sources. */
const APP = join(WORK, "app");
/** The same modules transpiled one by one, importing the package by URL. */
const PLAIN = join(WORK, "plain");
/** The same modules transpiled one by one for Node, importing the package by name. */
const NODE = join(WORK, "node");

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

async function toJs(name: string): Promise<string> {
  const source = readFileSync(join(HERE, name), "utf8");
  return (await transform(source, { loader: "ts", target: "es2022" })).code;
}

/** `pcg-ts/worker/browser` to the file the manifest's `exports` names for it, as an absolute URL path. */
export function packageUrl(specifier: string): string {
  const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    exports: Record<string, { import: string }>;
  };
  const entry = manifest.exports[`.${specifier.slice("pcg-ts".length)}`];
  return `/node_modules/pcg-ts/${entry.import.slice(2)}`;
}

/** Build the package and write the three forms of the example app. */
export async function installExample(): Promise<void> {
  const config = tsupConfig as { entry: string[] };
  await build({
    absWorkingDir: ROOT,
    entryPoints: config.entry,
    outbase: "src",
    outdir: join(PACKAGE, "dist"),
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "node",
    target: "es2022",
    external: ["three"],
    logLevel: "silent",
  });
  copyFileSync(join(ROOT, "package.json"), join(PACKAGE, "package.json"));

  const modules = readdirSync(HERE).filter((name) => name.endsWith(".ts") && name !== "harness.ts");
  for (const name of modules) {
    write(join(APP, name), readFileSync(join(HERE, name), "utf8"));
    const js = await toJs(name);
    const out = name.replace(/\.ts$/, ".js");
    write(
      join(PLAIN, out),
      js.replace(/"(pcg-ts[^"]*)"/g, (whole, specifier: string) =>
        /^pcg-ts(\/worker(\/browser)?)?$/.test(specifier) ? JSON.stringify(packageUrl(specifier)) : whole,
      ),
    );
    write(join(NODE, out), js);
  }
  // Node's own forms of the two modules that differ.
  write(join(NODE, "cookWorker.js"), await toJs("nodeCookWorker.ts"));
  write(join(NODE, "pool.js"), await toJs("nodePool.ts"));
  write(join(NODE, "package.json"), '{ "type": "module" }');
  write(join(APP, "index.html"), '<!doctype html><script type="module" src="./page.ts"></script>');
  write(join(PLAIN, "index.html"), '<!doctype html><script type="module" src="./page.js"></script>');
}

/** A vite production build of the example, with the relative base a page under a subpath needs. */
export async function bundleExample(): Promise<void> {
  const vite = await import("vite");
  await vite.build({
    configFile: false,
    root: APP,
    base: "./",
    logLevel: "silent",
    // Only `lateCookWorker` needs this: vite's default worker format takes no await.
    worker: { format: "es" },
    build: { outDir: join(WORK, "bundled/site"), minify: false, target: "es2022" },
  });
}

/** Run the Node form as its own process. */
export async function runInNode(): Promise<ProbeResult> {
  const { stdout } = await promisify(execFile)(process.execPath, [join(NODE, "nodeMain.js")], {
    cwd: NODE,
    maxBuffer: 1 << 28,
    timeout: 60_000,
  });
  return JSON.parse(stdout) as ProbeResult;
}

export function removeExample(): void {
  rmSync(WORK, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/* ------------------------------------------------------------------ *
 * The browser
 * ------------------------------------------------------------------ */

/**
 * A headless browser, or why there is none.
 *
 * Headless is right here, unlike `instanceChannelHarness.ts`: nothing draws,
 * so no display is needed and a CI machine can run it. Chrome is the one
 * `PUPPETEER_EXECUTABLE_PATH` names, else puppeteer's own download, else the
 * machine's installed Chrome, which is what a CI runner that skips the
 * download has.
 */
export async function openBrowser(): Promise<{ browser: Browser } | { reason: string }> {
  if (process.env.PCG_SKIP_BROWSER_TESTS === "1") return { reason: "PCG_SKIP_BROWSER_TESTS=1" };
  // A runner's Chrome often cannot use its sandbox; the only page opened is ours, on loopback.
  const args = process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [];
  const failures: string[] = [];
  for (const channel of [undefined, "chrome"] as const) {
    try {
      // Imported here so a puppeteer this Node cannot load is a reason too.
      const { default: puppeteer } = await import("puppeteer");
      return { browser: await puppeteer.launch({ headless: true, args, ...(channel ? { channel } : {}) }) };
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { reason: `no browser could be launched:\n${failures.join("\n")}` };
}

const MIME: Record<string, string> = { ".html": "text/html", ".js": "text/javascript" };

/** Serve the scratch folder on loopback, at a free port. */
export function serveExample(): Promise<{ server: Server; origin: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const file = join(WORK, decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname));
      if (!file.startsWith(WORK + sep) || !existsSync(file) || extname(file) === "") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, origin: `http://127.0.0.1:${typeof address === "object" ? address?.port : 0}` });
    });
  });
}

/** Open one form of the example and wait for its probe. */
export async function runInBrowser(browser: Browser, url: string): Promise<ProbeResult> {
  const page = await browser.newPage();
  const said: string[] = [];
  page.on("pageerror", (err) => said.push(String(err)));
  page.on("console", (msg) => said.push(msg.text()));
  try {
    await page.goto(url);
    await page.waitForFunction(() => "probeResult" in globalThis || "probeError" in globalThis, { timeout: 40_000 });
    const done = await page.evaluate(() => {
      const { probeResult, probeError } = globalThis as { probeResult?: ProbeResult; probeError?: string };
      return { probeResult, probeError };
    });
    if (done.probeResult === undefined) throw new Error(done.probeError);
    return done.probeResult;
  } catch (err) {
    throw new Error(`${url}: ${String(err)}; the page said: ${said.join(" | ") || "nothing"}`);
  } finally {
    await page.close();
  }
}

export const PAGES = { bundled: "/bundled/site/index.html", plain: "/plain/index.html" } as const;
