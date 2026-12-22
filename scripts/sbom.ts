import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

type Property = { name: string; value: string };
type Component = {
  "bom-ref": string;
  name: string;
  group?: string;
  version: string;
  scope?: string;
  properties?: Property[];
  [key: string]: unknown;
};

export type Bom = {
  bomFormat: string;
  specVersion: string;
  serialNumber?: string;
  metadata: { component: Component; [key: string]: unknown };
  components: Component[];
  dependencies: { ref: string; dependsOn: string[] }[];
  [key: string]: unknown;
};

type Manifest = {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

const development = "cdx:npm:package:development";
const inventory = "mongodb:sbom:inventory";

export function createInventories(source: Bom, manifest: Manifest) {
  if (
    source.bomFormat !== "CycloneDX" ||
    !["1.5", "1.6"].includes(source.specVersion)
  ) {
    throw new Error("Expected npm CycloneDX 1.5 or 1.6 output.");
  }
  if (
    Object.keys(manifest.dependencies ?? {}).length > 0 ||
    Object.keys(manifest.optionalDependencies ?? {}).length > 0
  ) {
    throw new Error(
      "Runtime dependencies now exist; extend the peer-runtime inventory before generating it.",
    );
  }

  const all = structuredClone(source);
  const root = all.metadata?.component;
  const packagePath = manifest.name
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  if (
    !root?.["bom-ref"] ||
    root.version !== manifest.version ||
    root.purl !==
      `pkg:npm/${packagePath}@${encodeURIComponent(manifest.version)}` ||
    !Array.isArray(all.components) ||
    !Array.isArray(all.dependencies)
  ) {
    throw new Error("Missing SBOM graph or mismatched package identity.");
  }
  // npm derives the root display name from the checkout directory.
  root.name = manifest.name;
  delete root.group;
  root.properties = [
    ...(root.properties ?? []).filter((p) => p.name !== inventory),
    { name: inventory, value: "build-and-test" },
  ];

  const rootRef = root["bom-ref"];
  const components = new Map<string, Component>([[rootRef, root]]);
  for (const component of all.components) {
    const ref = component["bom-ref"];
    if (!ref || !component.name || !component.version || components.has(ref)) {
      throw new Error(`Missing or duplicate component identity: ${ref}`);
    }
    components.set(ref, component);
  }
  const edges = new Map<string, string[]>();
  for (const edge of all.dependencies) {
    if (
      !components.has(edge.ref) ||
      edges.has(edge.ref) ||
      !Array.isArray(edge.dependsOn) ||
      edge.dependsOn.some((ref) => !components.has(ref))
    ) {
      throw new Error(`Invalid dependency references: ${edge.ref}`);
    }
    edges.set(edge.ref, edge.dependsOn);
  }
  for (const ref of components.keys()) {
    if (!edges.has(ref)) {
      throw new Error(`Missing dependency graph entry: ${ref}`);
    }
  }

  const peerRefs = Object.keys(manifest.peerDependencies ?? {}).map((name) => {
    const matches = edges.get(rootRef)!.filter((ref) => {
      const component = components.get(ref)!;
      const fullName = component.group
        ? `${component.group}/${component.name}`
        : component.name;
      return fullName === name;
    });
    if (matches.length !== 1) {
      throw new Error(`Expected one root-resolved component for peer ${name}.`);
    }
    return matches[0];
  });

  const reachable = new Set<string>();
  const pending = [...peerRefs];
  while (pending.length > 0) {
    const ref = pending.pop()!;
    if (ref === rootRef || reachable.has(ref)) continue;
    reachable.add(ref);
    pending.push(...edges.get(ref)!);
  }

  const runtime = structuredClone(all);
  runtime.serialNumber = `urn:uuid:${randomUUID()}`;
  runtime.metadata.component.properties = [
    ...(root.properties ?? []).filter((p) => p.name !== inventory),
    {
      name: inventory,
      value:
        "locked test resolution of external peers; not bundled dependencies or all consumer resolutions",
    },
    ...Object.entries(manifest.peerDependencies ?? {}).map(([name, range]) => ({
      name: `mongodb:sbom:peer-range:${name}`,
      value: range,
    })),
  ];
  runtime.components = runtime.components
    .filter((component) => reachable.has(component["bom-ref"]))
    .map((component) => ({
      ...component,
      scope: component.scope === "optional" ? "optional" : "required",
      properties: (component.properties ?? []).filter(
        (property) => property.name !== development,
      ),
    }));
  runtime.dependencies = [
    { ref: rootRef, dependsOn: [...new Set(peerRefs)] },
    ...runtime.dependencies
      .filter((edge) => reachable.has(edge.ref))
      .map(({ ref, dependsOn }) => ({ ref, dependsOn })),
  ];
  return { all, runtime };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error("Run this script with npm run sbom:generate.");
  const root = fileURLToPath(new URL("../", import.meta.url));
  const manifest: Manifest = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  );
  const source: Bom = JSON.parse(
    execFileSync(
      process.execPath,
      [npm, "sbom", "--sbom-format=cyclonedx", "--package-lock-only"],
      {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
        maxBuffer: 20 * 1024 * 1024,
      },
    ),
  );
  const { all, runtime } = createInventories(source, manifest);
  mkdirSync(join(root, ".sbom"), { recursive: true });
  for (const [name, bom] of [
    ["all", all],
    ["peer-runtime", runtime],
  ] as const) {
    writeFileSync(
      join(root, ".sbom", `${name}.cyclonedx.json`),
      `${JSON.stringify(bom, null, 2)}\n`,
    );
    console.log(`${name}: ${bom.components.length} dependency components`);
  }
}
