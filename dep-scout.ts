#!/usr/bin/env -S node --enable-source-maps
/**
 * dep-scout.ts with Yarn support
 *
 * Scans npm (package-lock.json), pnpm (pnpm-lock.yaml), or yarn (yarn.lock)
 * to find all installed versions of a given package (including sub-deps).
 * Also fetches the latest npm version and flags affected ranges.
 */

import lockfile from "@yarnpkg/lockfile";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
const { parse: parseYarnLock } = lockfile as unknown as {
  parse: (file: string, fileLoc?: string) => { type: string; object: any };
};

// ---- semver helpers (minimal subset) ----

type RangeOperator = "<" | "<=" | ">" | ">=" | "^" | "~" | "=" | "==" | "!=";

function parseVersion(v: string): number[] | null {
  const m = v.trim().match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  if (!m) return null;
  return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)];
}

function cmp(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return a.localeCompare(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function satisfies(version: string, range: string): boolean {
  const disjuncts = range
    .split("||")
    .map((s) => s.trim())
    .filter(Boolean);
  return disjuncts.some((expr) =>
    expr.split(/\s+/).every((part) => satisfiesSingle(version, part))
  );
}

function satisfiesSingle(version: string, expr: string): boolean {
  expr = expr.trim();
  if (expr.startsWith("^")) {
    const base = expr.slice(1);
    const pv = parseVersion(base);
    const vv = parseVersion(version);
    if (!pv || !vv) return false;
    return cmp(version, base) >= 0 && vv[0] < pv[0] + 1;
  }
  if (expr.startsWith("~")) {
    const base = expr.slice(1);
    const pv = parseVersion(base);
    const vv = parseVersion(version);
    if (!pv || !vv) return false;
    return cmp(version, base) >= 0 && vv[0] === pv[0] && vv[1] < pv[1] + 1;
  }
  const m = expr.match(/^(<=|>=|<|>|=|==|!=)?\s*(\d+\.\d+\.\d+(?:[-+].*)?)$/);
  if (!m) return false;
  const op = (m[1] || "=") as RangeOperator;
  const v = m[2];
  const c = cmp(version, v);
  switch (op) {
    case "<":
      return c < 0;
    case "<=":
      return c <= 0;
    case ">":
      return c > 0;
    case ">=":
      return c >= 0;
    case "=":
    case "==":
      return c === 0;
    case "!=":
      return c !== 0;
    default:
      return false;
  }
}

// ---- lockfile detection ----

function findLockfile(
  explicit?: string
): { kind: "npm" | "pnpm" | "yarn"; file: string } | null {
  function findUp(startDir: string, filenames: string[]): string | null {
    let dir = path.resolve(startDir);
    while (true) {
      for (const fname of filenames) {
        const p = path.join(dir, fname);
        if (fs.existsSync(p)) return p;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  }
  if (explicit) {
    const p = path.resolve(process.cwd(), explicit);
    if (!fs.existsSync(p)) throw new Error(`No such lockfile: ${p}`);
    if (p.endsWith("package-lock.json")) return { kind: "npm", file: p };
    if (p.endsWith("pnpm-lock.yaml")) return { kind: "pnpm", file: p };
    if (p.endsWith("yarn.lock")) return { kind: "yarn", file: p };
    throw new Error("Unsupported lockfile type.");
  }
  const found = findUp(process.cwd(), [
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
  ]);
  if (found) {
    if (found.endsWith("package-lock.json"))
      return { kind: "npm", file: found };
    if (found.endsWith("pnpm-lock.yaml")) return { kind: "pnpm", file: found };
    if (found.endsWith("yarn.lock")) return { kind: "yarn", file: found };
  }
  return null;
}

// ---- core types ----

interface FoundOccurrence {
  version: string;
  location: string;
}

function matchesName(
  candidate: string,
  query: string,
  contains: boolean
): boolean {
  return contains ? candidate.includes(query) : candidate === query;
}

// ---- npm lock ----

async function readNpmLock(
  lockPath: string,
  pkgName: string,
  contains: boolean
): Promise<FoundOccurrence[]> {
  const raw = fs.readFileSync(lockPath, "utf8");
  const data = JSON.parse(raw);
  const out: FoundOccurrence[] = [];
  if (data.packages && typeof data.packages === "object") {
    for (const [key, val] of Object.entries<any>(data.packages)) {
      if (!val || typeof val !== "object") continue;
      const v = val.version as string | undefined;
      if (!v) continue;
      const name = val.name || nameFromNpmPath(key);
      if (name && matchesName(name, pkgName, contains))
        out.push({ version: v, location: key || "/" });
    }
    return out;
  }
  function walk(deps: any, prefix: string[] = []) {
    if (!deps || typeof deps !== "object") return;
    for (const [name, info] of Object.entries<any>(deps)) {
      if (!info) continue;
      const v = info.version as string | undefined;
      if (v && matchesName(name, pkgName, contains)) {
        out.push({ version: v, location: [...prefix, name].join("/") });
      }
      if (info.dependencies) {
        walk(info.dependencies, [...prefix, name]);
      }
    }
  }
  if (data.dependencies) walk(data.dependencies, []);
  return out;
}

function nameFromNpmPath(p: string): string | null {
  if (!p) return null;
  const parts = p.split("/");
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i - 1] === "node_modules") {
      if (parts[i] && parts[i].startsWith("@") && parts[i + 1]) {
        return `${parts[i]}/${parts[i + 1]}`;
      }
      return parts[i] || null;
    }
  }
  return null;
}

// ---- pnpm lock ----

async function readPnpmLock(
  lockPath: string,
  pkgName: string,
  contains: boolean
): Promise<FoundOccurrence[]> {
  const out: FoundOccurrence[] = [];
  let inPackages = false;
  const rl = createInterface({
    input: fs.createReadStream(lockPath),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!inPackages) {
      if (/^packages:\s*$/.test(line)) inPackages = true;
      continue;
    }
    if (/^\S/.test(line) && !/^\s/.test(line)) break;
    const m = line.match(
      /^\s{2}"?(\/(?:@[^\/\s]+\/)?[^@\s]+)@([^\s":]+)"?:\s*$/
    );
    if (m) {
      const fullName = m[1];
      const version = m[2];
      const name = fullName.startsWith("/@")
        ? fullName.slice(1)
        : fullName.slice(1);
      if (matchesName(name, pkgName, contains)) {
        out.push({ version, location: `${name}@${version}` });
      }
    }
  }
  return out;
}

// yarn lock (v1 Classic; often works for Berry too). Falls back to a minimal line scan if parsing fails.
async function readYarnLock(
  lockPath: string,
  pkgName: string,
  contains: boolean
): Promise<FoundOccurrence[]> {
  function extractRequestName(req: string): string {
    let s = req.trim();
    s = s.replace(/^\"+|\"+$/g, "");
    if (s.startsWith("@")) {
      const idx = s.indexOf("@", 1);
      return idx !== -1 ? s.slice(0, idx) : s;
    }
    const idx = s.indexOf("@");
    return idx !== -1 ? s.slice(0, idx) : s;
  }

  function keyHasPackage(key: string, name: string): boolean {
    let s = key.trim();
    s = s.replace(/^\"+|\"+$/g, "");
    const parts = s.split(",");
    return parts.some((p) =>
      matchesName(extractRequestName(p), name, contains)
    );
  }

  const raw = fs.readFileSync(lockPath, "utf8");

  // Preferred: parse via @yarnpkg/lockfile (Yarn Classic format)
  try {
    const parsed = parseYarnLock(raw); // { type, object }
    if (parsed && parsed.object) {
      const out: FoundOccurrence[] = [];
      for (const [key, info] of Object.entries<any>(parsed.object)) {
        // key may be a CSV of requests: "lodash@^4.17.20, lodash@~4.17.15"
        const requests = key.split(",").map((s) => s.trim());
        if (
          requests.some((k) =>
            matchesName(extractRequestName(k), pkgName, contains)
          )
        ) {
          let v: string | undefined = info?.version;
          if (typeof v === "string") {
            if (v.startsWith("npm:")) v = v.slice(4);
            out.push({ version: v, location: key });
          }
        }
      }
      return out;
    }
  } catch {
    // fall through to naive scan
  }

  // Naive fallback that copes with Berry/Classic formatting without parsing the whole file
  const out: FoundOccurrence[] = [];
  const lines = raw.split(/\r?\n/);
  let currentKey: string | null = null;

  for (const line of lines) {
    const trimmed = line.trimEnd();

    // A lockfile key line ends with ":" and starts at column 0 (no leading spaces)
    if (/^\S.*:\s*$/.test(trimmed)) {
      currentKey = trimmed.replace(/:$/, "");
      continue;
    }

    if (currentKey && keyHasPackage(currentKey, pkgName)) {
      const t = trimmed.trim();
      if (/^version\b/.test(t)) {
        // Handles Yarn Classic and Berry:
        // - version "4.17.21"
        // - version npm:4.17.21
        // - version: 4.17.21
        // - version: "npm:4.17.21"
        let version = t.replace(/^version\s*:?\s*/, "");
        version = version.replace(/^\"+|\"+$/g, "");
        if (version.startsWith("npm:")) version = version.slice(4);
        version = version.trim();
        if (version) {
          out.push({ version, location: currentKey });
          currentKey = null;
        }
      }
    }
  }

  return out;
}

// ---- npm registry ----

async function fetchLatest(pkgName: string): Promise<string | null> {
  try {
    const url = `https://registry.npmjs.org/${encodeURIComponent(pkgName)}`;
    const res = await fetch(url, {
      headers: { Accept: "application/vnd.npm.install-v1+json" },
    });
    if (!res.ok) return null;
    const data: any = await res.json();
    return data?.["dist-tags"]?.latest ?? null;
  } catch {
    return null;
  }
}

// ---- utils ----

function groupByVersion(
  items: FoundOccurrence[]
): Map<string, FoundOccurrence[]> {
  const map = new Map<string, FoundOccurrence[]>();
  for (const it of items) {
    const arr = map.get(it.version) || [];
    arr.push(it);
    map.set(it.version, arr);
  }
  return new Map([...map.entries()].sort((a, b) => cmp(a[0], b[0])));
}

function printTable(rows: Array<Record<string, string | number | boolean>>) {
  const headers = Object.keys(rows[0] || {});
  const colWidths = headers.map((h) =>
    Math.max(h.length, ...rows.map((r) => String(r[h] ?? "").length))
  );
  const line = (cells: string[]) =>
    cells.map((c, i) => c.padEnd(colWidths[i])).join("  ");
  console.log(line(headers));
  console.log(colWidths.map((w) => "-".repeat(w)).join("  "));
  for (const r of rows) {
    console.log(line(headers.map((h) => String(r[h] ?? ""))));
  }
}

// ---- main ----

function parseArgPackage(input: string): { name: string; range?: string } {
  if (input.startsWith("@")) {
    const at = input.indexOf("@", 1);
    if (at === -1) return { name: input };
    const name = input.slice(0, at);
    const range = input.slice(at + 1) || undefined;
    return { name, range };
  } else {
    const at = input.indexOf("@");
    if (at === -1) return { name: input };
    const name = input.slice(0, at);
    const range = input.slice(at + 1) || undefined;
    return { name, range };
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || ["-h", "--help"].includes(args[0])) {
    console.log(
      `Usage: dep-scout <name>[[@]<range>] [--range "<semver range>"] [-c|--contains] [--json] [--lock <path>]`
    );
    process.exit(0);
  }

  let nameArg = args[0];
  let rangeArg: string | undefined;
  let jsonOut = false;
  let lockPathExplicit: string | undefined;
  let contains = false;

  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") jsonOut = true;
    else if (a === "--range") {
      rangeArg = args[++i];
    } else if (a === "--lock") {
      lockPathExplicit = args[++i];
    } else if (a === "--contains" || a === "-c") {
      contains = true;
    }
  }

  const { name, range } = parseArgPackage(nameArg);
  const affectedRange = rangeArg || range;

  const lock = findLockfile(lockPathExplicit);
  if (!lock) {
    console.error("No lockfile found. Use --lock to specify.");
    process.exit(1);
  }

  let occurrences: FoundOccurrence[] = [];
  if (lock.kind === "npm") {
    occurrences = await readNpmLock(lock.file, name, contains);
  } else if (lock.kind === "pnpm") {
    occurrences = await readPnpmLock(lock.file, name, contains);
  } else if (lock.kind === "yarn") {
    occurrences = await readYarnLock(lock.file, name, contains);
  }

  const versionGroups = groupByVersion(occurrences);
  const latest = await fetchLatest(name);

  const rows = [...versionGroups.entries()].map(([ver, list]) => ({
    version: ver,
    count: list.length,
    affected: affectedRange
      ? satisfies(ver, affectedRange)
        ? "yes"
        : "no"
      : "—",
    packages: list[0]?.location ?? "",
  }));

  const summary = {
    package: name,
    latest: latest || null,
    lockfile: { kind: lock.kind, path: lock.file },
    affectedRange: affectedRange || null,
    installedVersions: rows,
    totalOccurrences: occurrences.length,
  };

  if (jsonOut) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`\nPackage: ${name}`);
    console.log(`Lockfile: ${lock.kind} (${lock.file})`);
    console.log(`Latest on npm: ${latest ?? "unknown"}`);
    if (affectedRange) console.log(`Affected range: ${affectedRange}`);
    if (rows.length === 0) {
      console.log("\nNo installed versions found.");
    } else {
      console.log("\nInstalled versions:");
      printTable(rows as any);
      console.log(`\nTotal occurrences: ${occurrences.length}`);
    }
  }

  if (affectedRange && rows.some((r) => r.affected === "yes")) {
    process.exit(10);
  }
}

main().catch((e) => {
  console.error(e?.stack || String(e));
  process.exit(1);
});
