import { describe, expect, test } from "vitest";
import { createInventories, type Bom } from "../scripts/sbom.js";

const manifest = {
  name: "@mongodb/example",
  version: "1.0.0",
  peerDependencies: { "@sdk/core": "^2.0.0", database: "^3.0.0" },
};

function fixture(): Bom {
  const names = [
    "@sdk/core@2.0.0",
    "database@3.0.0",
    "shared@4.0.0",
    "build-tool@5.0.0",
    "database@2.0.0",
  ];
  const rootRef = `${manifest.name}@${manifest.version}`;
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    metadata: {
      component: {
        "bom-ref": rootRef,
        name: "arbitrary-checkout-directory",
        version: manifest.version,
        purl: "pkg:npm/%40mongodb/example@1.0.0",
      },
    },
    components: names.map((ref) => {
      const at = ref.lastIndexOf("@");
      return {
        "bom-ref": ref,
        name: ref.slice(0, at),
        version: ref.slice(at + 1),
        properties: [
          { name: "cdx:npm:package:development", value: "true" },
          { name: "keep:this", value: "original" },
        ],
      };
    }),
    dependencies: [
      {
        ref: rootRef,
        dependsOn: [
          "@sdk/core@2.0.0",
          "database@3.0.0",
          "shared@4.0.0",
          "build-tool@5.0.0",
        ],
      },
      { ref: "@sdk/core@2.0.0", dependsOn: ["shared@4.0.0"] },
      { ref: "database@3.0.0", dependsOn: ["shared@4.0.0"] },
      { ref: "shared@4.0.0", dependsOn: ["@sdk/core@2.0.0"] },
      { ref: "build-tool@5.0.0", dependsOn: ["database@2.0.0"] },
      { ref: "database@2.0.0", dependsOn: [] },
    ],
  };
}

describe("npm SBOM inventories", () => {
  test("keeps the complete inventory and projects root-resolved peers through shared dependencies and cycles", () => {
    const source = fixture();
    const original = structuredClone(source);
    const { all, runtime } = createInventories(source, manifest);

    expect(source).toEqual(original);
    expect(all.components).toEqual(original.components);
    expect(all.dependencies).toEqual(original.dependencies);
    expect(all.metadata.component).toMatchObject({
      name: manifest.name,
      version: manifest.version,
      purl: original.metadata.component.purl,
      "bom-ref": original.metadata.component["bom-ref"],
    });
    expect(runtime.components.map((c) => c["bom-ref"])).toEqual([
      "@sdk/core@2.0.0",
      "database@3.0.0",
      "shared@4.0.0",
    ]);
    expect(runtime.dependencies).toEqual([
      {
        ref: original.metadata.component["bom-ref"],
        dependsOn: ["@sdk/core@2.0.0", "database@3.0.0"],
      },
      ...original.dependencies.slice(1, 4),
    ]);
    for (const component of runtime.components) {
      expect(component.scope).toBe("required");
      expect(component.properties).toEqual([
        { name: "keep:this", value: "original" },
      ]);
    }
    expect(runtime.metadata.component.properties).toEqual(
      expect.arrayContaining([
        { name: "mongodb:sbom:peer-range:@sdk/core", value: "^2.0.0" },
      ]),
    );
  });

  test("supports CycloneDX group/name representation of scoped peers", () => {
    const source = fixture();
    source.components[0].group = "@sdk";
    source.components[0].name = "core";
    expect(createInventories(source, manifest).runtime.components).toHaveLength(
      3,
    );
  });

  test("rejects a peer absent from the root graph rather than selecting a transitive version", () => {
    const source = fixture();
    source.dependencies[0].dependsOn = source.dependencies[0].dependsOn.filter(
      (ref) => ref !== "database@3.0.0",
    );
    expect(() => createInventories(source, manifest)).toThrow(
      "root-resolved component for peer database",
    );
  });

  test.each(["dangling", "duplicate", "missing"] as const)(
    "rejects %s graph entries",
    (kind) => {
      const source = fixture();
      if (kind === "dangling")
        source.dependencies[1].dependsOn.push("not-present@1.0.0");
      if (kind === "duplicate")
        source.dependencies.push(source.dependencies[1]);
      if (kind === "missing") source.dependencies.pop();
      expect(() => createInventories(source, manifest)).toThrow(
        /dependency references|dependency graph entry/,
      );
    },
  );

  test.each(["dependencies", "optionalDependencies"] as const)(
    "fails closed if the package adds %s",
    (field) => {
      expect(() =>
        createInventories(fixture(), {
          ...manifest,
          [field]: { bundled: "^1.0.0" },
        }),
      ).toThrow("extend the peer-runtime inventory");
    },
  );

  test("rejects unsupported schemas and stale package identity", () => {
    expect(() =>
      createInventories({ ...fixture(), specVersion: "1.7" }, manifest),
    ).toThrow("CycloneDX 1.5 or 1.6");
    expect(() =>
      createInventories(fixture(), { ...manifest, version: "2.0.0" }),
    ).toThrow("mismatched package identity");
    expect(() =>
      createInventories(fixture(), { ...manifest, name: "different-product" }),
    ).toThrow("mismatched package identity");
  });
});
