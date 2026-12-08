import { builtinModules } from "node:module";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { VERSION } from "../session-store/src/version.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

/** Library source files under one integration's src/. */
function sourceFiles(integration: string): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return walk(path);
      return path.endsWith(".ts") ? [path] : [];
    });
  return walk(join(root, integration, "src"));
}

function importSpecifiers(text: string): string[] {
  const pattern =
    /(?:^|[\s;])(?:import|export)\b[^"'`;]*?\bfrom\s*["']([^"']+)["']|(?:^|[\s;])import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gm;
  return [...text.matchAll(pattern)].map((m) => m[1] ?? m[2] ?? m[3]);
}

describe("package", () => {
  test("the handshake version equals package.json", () => {
    expect(VERSION).toBe(pkg.version);
  });

  test("exports only the session-store subpath and package.json", () => {
    expect(Object.keys(pkg.exports).sort()).toEqual([
      "./package.json",
      "./session-store",
    ]);
  });

  test("the SDK and the driver are peers, not dependencies", () => {
    expect(pkg.dependencies ?? {}).toEqual({});
    expect(Object.keys(pkg.peerDependencies).sort()).toEqual([
      "@openai/agents-core",
      "mongodb",
    ]);
  });

  test("session-store/src imports only its own code, Node built-ins and peers", () => {
    const peers = Object.keys(pkg.peerDependencies);
    const builtins = new Set(builtinModules);
    for (const file of sourceFiles("session-store")) {
      for (const spec of importSpecifiers(readFileSync(file, "utf8"))) {
        const allowed =
          spec.startsWith("./") ||
          (spec.startsWith("node:") && builtins.has(spec.slice(5))) ||
          peers.includes(spec);
        expect(allowed, `${relative(root, file)} imports ${spec}`).toBe(true);
      }
    }
  });
});
