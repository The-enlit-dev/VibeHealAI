// Script Runner (CE-1 to CE-7): runs ONE named package.json script through npm, and captures its output.
// - no shell: npm is started via node itself, so nothing in the script name can be interpreted by a shell;
// - only names listed in package.json "scripts" can run, and the name is validated;
// - the child gets a minimal environment, so secrets in this process's environment are not passed on;
// - a timeout and an output cap stop runaway scripts; the whole process tree is killed;
// - output is redacted before it is returned.
// Running a script executes the project's own code. The caller must get the user's approval first.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { redactText } from "../shared/explainer/index.js";
import type { ProjectGate } from "./project-gate.js";
import { inspectProject } from "./inspector.js";

export interface RunResult {
  script: string;
  exitCode: number | null;
  timedOut: boolean;
  outputTruncated: boolean;
  durationMs: number;
  /** Combined stdout and stderr, redacted. */
  output: string;
}

export interface RunOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
}

const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,59}$/;

/** Variables a build needs. Anything else, including tokens in the parent environment, is left out. */
const ENV_ALLOWLIST = [
  "PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "windir", "COMSPEC", "ComSpec",
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR",
  "LANG", "LC_ALL", "TERM", "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "NUMBER_OF_PROCESSORS",
];

export function minimalEnv(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NO_COLOR: "1", FORCE_COLOR: "0", CI: "1" };
  for (const key of ENV_ALLOWLIST) if (parent[key] !== undefined) env[key] = parent[key];
  return env;
}

/** npm's entry script, so npm can be started with node and no shell (works the same on Windows). */
export function findNpmCli(execPath: string = process.execPath, parentEnv: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = path.dirname(execPath);
  const candidates = [
    path.join(dir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  const fromEnv = parentEnv["npm_execpath"];
  if (fromEnv && path.basename(fromEnv) === "npm-cli.js") candidates.push(fromEnv);
  return candidates.find((candidate) => existsSync(candidate));
}

function killTree(pid: number): void {
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, shell: false }).on("error", () => undefined);
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

export async function runScript(gate: ProjectGate, script: string, options: RunOptions = {}): Promise<RunResult> {
  if (!SCRIPT_NAME.test(script)) throw new Error("That isn't a valid script name.");
  const inspection = await inspectProject(gate);
  if (!inspection.facts.scriptNames.includes(script)) {
    const available = inspection.facts.scriptNames.join(", ") || "none";
    throw new Error(`package.json has no script called "${script}". Available scripts: ${available}.`);
  }
  const npmCli = findNpmCli();
  if (!npmCli) throw new Error("Couldn't find npm next to this Node.js. Install Node.js from nodejs.org (it includes npm).");

  const timeoutMs = options.timeoutMs ?? 120_000;
  const maxBytes = options.maxOutputBytes ?? 1_000_000;
  const started = Date.now();

  return new Promise<RunResult>((resolve, reject) => {
    const child = spawn(process.execPath, [npmCli, "run", script], {
      cwd: gate.root,
      env: minimalEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const collect = (chunk: Buffer): void => {
      if (size >= maxBytes) {
        truncated = true;
        return;
      }
      const room = maxBytes - size;
      chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
      size += Math.min(chunk.length, room);
      if (chunk.length > room) truncated = true;
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);

    let backstop: NodeJS.Timeout | undefined;
    const stop = (): void => {
      if (child.pid !== undefined) killTree(child.pid);
      // If the OS never reports the close after a kill, don't hang forever.
      backstop ??= setTimeout(() => finish(null), 3_000);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    const onAbort = (): void => stop();

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (backstop) clearTimeout(backstop);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        script,
        exitCode,
        timedOut,
        outputTruncated: truncated,
        durationMs: Date.now() - started,
        output: redactText(Buffer.concat(chunks).toString("utf8")).text,
      });
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) stop();

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (backstop) clearTimeout(backstop);
      reject(new Error(`Couldn't start the script: ${error.message}`));
    });
    child.on("close", (code) => finish(code));
  });
}
