#!/usr/bin/env node
// VibeHeal command line (V1): inspect a project, run one approved script and explain a failure,
// or explain an error you paste in. Everything runs on this computer. Nothing is uploaded and no AI is used.

import { promises as fs } from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { analyze } from "../shared/explainer/index.js";
import type { AnalyzeResult } from "../shared/explainer/index.js";
import { inspectProject } from "./inspector.js";
import { openProject, ProjectGateError } from "./project-gate.js";
import { runScript } from "./script-runner.js";

const HELP = `VibeHeal V1: understand a broken JavaScript/TypeScript project. Free, local, no AI.

Usage:
  vibeheal inspect [folder]
      Look at the project without running anything.
  vibeheal run <script> [folder] [--yes] [--timeout <seconds>] [--brief <file>]
      Run one package.json script (after you approve it), then explain any failure.
  vibeheal explain [--file <file>] [--command <text>] [--package <package.json>] [--brief <file>]
      Explain an error from a file, or from standard input (pipe or paste, then Ctrl+D).

Secrets are hidden from everything VibeHeal prints or writes, but check before you share.`;

const out = (text: string): void => void process.stdout.write(`${text}\n`);
const err = (text: string): void => void process.stderr.write(`${text}\n`);

interface Parsed {
  positional: string[];
  flags: Map<string, string | true>;
}

function parseArgs(argv: readonly string[]): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  const withValue = new Set(["timeout", "brief", "file", "command", "package"]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      if (withValue.has(name)) {
        const value = argv[i + 1];
        if (value === undefined) throw new Error(`--${name} needs a value.`);
        flags.set(name, value);
        i += 1;
      } else flags.set(name, true);
    } else positional.push(arg);
  }
  return { positional, flags };
}

const flagText = (flags: Parsed["flags"], name: string): string | undefined => {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
};

function printExplanations(result: AnalyzeResult): void {
  if (result.explanations.length === 0) {
    out("\nNo built-in rule matches this error. (That doesn't mean it can't be fixed: use the brief with your own AI tool.)");
  }
  for (const [index, e] of result.explanations.entries()) {
    out(`\n${index + 1}. ${e.title}  [${e.confidence === "high" ? "strong match" : "possible match"}]`);
    out(`   ${e.summary}`);
    out(`   Why: ${e.why}`);
    out("   Safe things to check:");
    e.checks.forEach((check, i) => out(`     ${i + 1}) ${check}`));
    if (e.likelyFiles.length) out(`   Files mentioned: ${e.likelyFiles.join(", ")}`);
  }
  if (result.redaction.count > 0) {
    out(`\nHid ${result.redaction.count} value(s) that looked sensitive (${result.redaction.kinds.join(", ")}).`);
  }
}

async function saveBrief(result: AnalyzeResult, file: string | undefined): Promise<void> {
  if (!file) {
    out("\nTip: add --brief <file> to save a secret-free brief you can paste into your AI tool.");
    return;
  }
  await fs.writeFile(file, `${result.brief}\n`, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
    throw new Error(error.code === "EEXIST" ? `${file} already exists. Choose a new file name: VibeHeal won't overwrite files.` : `Couldn't write ${file}: ${error.message}`);
  });
  out(`\nBrief saved to ${file}. Read it, then paste it into your AI tool yourself.`);
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += (chunk as Buffer).length;
    if (total > 1_000_000) throw new Error("That input is too long. Pass only the part where it starts failing.");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function cmdInspect(folder: string): Promise<number> {
  const gate = await openProject(folder);
  const info = await inspectProject(gate);
  out(`Project: ${info.facts.name ?? "(unnamed)"}  (${info.root})`);
  out(`Scripts: ${info.facts.scriptNames.join(", ") || "none"}`);
  out(`Dependencies: ${Object.keys(info.facts.dependencies).length}   Installed (node_modules): ${info.nodeModulesPresent ? "yes" : "no"}   Lockfile: ${info.lockfile ?? "none"}`);
  out(`Node.js: ${info.nodeInstalled}${info.facts.nodeEngine ? `   Project asks for: ${info.facts.nodeEngine}` : ""}`);
  out(`Settings files found: ${info.envFilesFound.join(", ") || "none"} (contents are never read)`);
  if (info.notes.length) {
    out("\nThings to know:");
    for (const note of info.notes) out(`  - ${note}`);
  } else out("\nNothing looks wrong from the outside. Run a script to check: vibeheal run build");
  return 0;
}

async function cmdRun(script: string, folder: string, flags: Parsed["flags"]): Promise<number> {
  const gate = await openProject(folder);
  const info = await inspectProject(gate);
  const seconds = Number(flagText(flags, "timeout") ?? 120);
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > 1800) throw new Error("--timeout must be between 1 and 1800 seconds.");

  out(`This will run \`npm run ${script}\` in ${gate.root}.`);
  out("That runs the project's own code on your computer. VibeHeal passes it only a minimal environment, and stops it after the timeout.");
  const approved = flags.get("yes") === true || (await confirm("Run it?"));
  if (!approved) {
    err(process.stdin.isTTY ? "Not run." : "Not run: no terminal to ask you. Add --yes to approve.");
    return 2;
  }

  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  out("Running… (Ctrl+C to cancel)");
  const run = await runScript(gate, script, { timeoutMs: seconds * 1000, signal: controller.signal });
  const secs = (run.durationMs / 1000).toFixed(1);
  if (run.exitCode === 0 && !run.timedOut) {
    out(`\nPassed: \`npm run ${script}\` finished with no errors in ${secs}s.`);
    out("That only means this one check passed. It doesn't prove the project works.");
    return 0;
  }
  out(run.timedOut ? `\nStopped: \`npm run ${script}\` ran longer than ${seconds}s and was cancelled.` : `\nFailed: \`npm run ${script}\` exited with code ${run.exitCode ?? "unknown"} after ${secs}s.`);
  if (run.outputTruncated) out("(Output was very long: only the first part was kept.)");

  const outcome = analyze({ errorText: run.output.trim() === "" ? "(no output)" : run.output, command: `npm run ${script}`, facts: info.facts });
  if (!outcome.ok) {
    err(outcome.message);
    return 1;
  }
  printExplanations(outcome.result);
  await saveBrief(outcome.result, flagText(flags, "brief"));
  return 1;
}

async function cmdExplain(flags: Parsed["flags"]): Promise<number> {
  const file = flagText(flags, "file");
  const text = file ? await fs.readFile(path.resolve(file), "utf8") : await readStdin();
  const pkgFile = flagText(flags, "package");
  const outcome = analyze({
    errorText: text,
    ...(flagText(flags, "command") ? { command: flagText(flags, "command") as string } : {}),
    ...(pkgFile ? { packageJson: await fs.readFile(path.resolve(pkgFile), "utf8") } : {}),
  });
  if (!outcome.ok) {
    err(outcome.message);
    return 1;
  }
  printExplanations(outcome.result);
  await saveBrief(outcome.result, flagText(flags, "brief"));
  return 0;
}

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    out(HELP);
    return command ? 0 : 1;
  }
  const { positional, flags } = parseArgs(rest);
  try {
    if (command === "inspect") return await cmdInspect(positional[0] ?? ".");
    if (command === "run") {
      if (!positional[0]) throw new Error("Which script? Example: vibeheal run build");
      return await cmdRun(positional[0], positional[1] ?? ".", flags);
    }
    if (command === "explain") return await cmdExplain(flags);
    err(`Unknown command "${command}".\n\n${HELP}`);
    return 1;
  } catch (error) {
    err(error instanceof ProjectGateError || error instanceof Error ? error.message : "Something went wrong.");
    return 1;
  }
}

import { fileURLToPath } from "node:url";
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
