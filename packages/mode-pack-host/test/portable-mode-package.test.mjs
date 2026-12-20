import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { contentHash, stableStringify } from "../../harness-core/src/index.ts";
import { createStoredPortableModePackage, parsePortableModePackage, portableModePackageContentHash } from "../src/portable-mode-package.ts";
import { storedPackage } from "./portable-mode-package-fixture.mjs";

test("strict graph comparison preserves canonical hashes and ignores object insertion order", () => {
  const archive = storedPackage();
  const content = {
    resources: archive.resources, files: archive.files, frontend: archive.frontend,
    projectCapabilities: archive.projectCapabilities, targetPlatform: archive.targetPlatform,
    externalDependencies: archive.externalDependencies, runtimeAssets: archive.runtimeAssets,
    dependencyGraph: archive.dependencyGraph, phaseSuffixes: [""],
  };
  const referenceHash = `sha256:${createHash("sha256").update(stableStringify(content)).digest("hex")}`;
  assert.equal(archive.packageContentHash, referenceHash);
  const shuffled = structuredClone(archive);
  shuffled.dependencyGraph = {
    edges: shuffled.dependencyGraph.edges.map(({ from, to }) => ({ to, from })),
    nodes: shuffled.dependencyGraph.nodes.map(({ id, kind, version, contentHash }) => ({ contentHash, version, kind, id })),
    format: shuffled.dependencyGraph.format,
  };
  const parsed = parsePortableModePackage(shuffled, { storedManifest: true });
  assert.deepEqual(parsed, archive);
  assert.equal(portableModePackageContentHash(parsed, [parsed.definition.modePackId]), referenceHash);
});

test("dependency graph rejects unknown, absent, inherited and altered fields", () => {
  const archive = storedPackage();
  const cases = [
    (graph) => { graph.unknown = true; },
    (graph) => { delete graph.format; },
    (graph) => { graph.format = "other"; },
    (graph) => { graph.nodes[0].unknown = undefined; },
    (graph) => { delete graph.nodes[0].version; },
    (graph) => { graph.nodes[0].version = undefined; },
    (graph) => { graph.nodes[0].contentHash = "changed"; },
    (graph) => { graph.nodes[0].kind = "other"; },
    (graph) => { graph.nodes[0] = Object.create(graph.nodes[0]); },
    (graph) => { graph.edges[0].unknown = false; },
    (graph) => { delete graph.edges[0].to; },
    (graph) => { graph.edges[0].from = "changed"; },
    (graph) => { graph.edges[0] = Object.create(graph.edges[0]); },
  ];
  for (const mutate of cases) {
    const value = structuredClone(archive);
    mutate(value.dependencyGraph);
    assert.throws(() => parsePortableModePackage(value, { storedManifest: true }), /dependencyGraph/u);
  }
});

test("dependency graph preserves canonical array order and the exhaustive closure", () => {
  const archive = storedPackage();
  for (const mutate of [
    (graph) => { graph.nodes.reverse(); },
    (graph) => { graph.edges.reverse(); },
    (graph) => { graph.nodes.pop(); },
    (graph) => { graph.edges.pop(); },
    (graph) => { graph.nodes.push(graph.nodes[0]); },
    (graph) => { graph.edges.push(graph.edges[0]); },
    (graph) => { graph.nodes = {}; },
    (graph) => { graph.edges = null; },
    (graph) => { graph.nodes[0] = null; },
    (graph) => { graph.edges[0] = []; },
  ]) {
    const value = structuredClone(archive);
    mutate(value.dependencyGraph);
    assert.throws(() => parsePortableModePackage(value, { storedManifest: true }), /dependencyGraph/u);
  }
});

test("historical stored packages without a graph retain their original identity format", () => {
  const archive = storedPackage();
  delete archive.dependencyGraph;
  const hash = portableModePackageContentHash(archive, [archive.definition.modePackId]);
  archive.packageContentHash = hash;
  archive.definition.packageContentHash = hash;
  const { contentHash: _old, ...definition } = archive.definition;
  archive.definition.contentHash = contentHash(definition);
  const parsed = parsePortableModePackage(archive, { storedManifest: true });
  assert.equal(parsed.packageContentHash, hash);
  assert.equal(parsed.dependencyGraph, undefined);
});

test("isolated frontend launch is explicit, included in package identity and requires one harness", () => {
  const original = storedPackage();
  const isolated = createStoredPortableModePackage({ ...original, frontend: { ...original.frontend, launch: "isolated-origin" } });
  assert.equal(isolated.frontend.launch, "isolated-origin");
  assert.notEqual(isolated.packageContentHash, original.packageContentHash);
  assert.equal(parsePortableModePackage(original, { storedManifest: true }).frontend.launch, undefined);
  assert.deepEqual(parsePortableModePackage(isolated, { storedManifest: true }), isolated);
  const tampered = structuredClone(isolated);
  delete tampered.frontend.launch;
  assert.throws(() => parsePortableModePackage(tampered, { storedManifest: true }), /package payload identity/u);
  const invalid = structuredClone(isolated);
  invalid.frontend.launch = "unknown";
  assert.throws(() => parsePortableModePackage(invalid, { storedManifest: true }), /unsupported launch/u);
  assert.throws(() => createStoredPortableModePackage({ ...original, runtimeAssets: [], frontend: { ...original.frontend, launch: "isolated-origin" } }), /exactly one harness/u);
});
