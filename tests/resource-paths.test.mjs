import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { pathToFileURL } from "node:url";

const REPO_ROOT = join(import.meta.dirname, "..");
const CLI = join(REPO_ROOT, "dist/src/index.js");

// The local fixture, with two more redis resources: one sorting before the
// others, so that the paths of a type and the map's order are both tested
const FIXTURE = mkdtempSync(join(tmpdir(), "wmts-paths-fixture-"));
cpSync(join(import.meta.dirname, "fixtures", "local-workspace"), FIXTURE, { recursive: true });
for (const [path, host] of [["f/a/redis", "a"], ["f/demo/redis_b", "b"]]) {
  const file = join(FIXTURE, `${path}.resource.yaml`);
  await mkdir(join(file, ".."), { recursive: true });
  writeFileSync(file, `description: ""\nresource_type: redis\nvalue:\n  host: ${host}\n`);
}

// generate() reads its config from process.cwd() once: this file's in-process
// generation runs with a single-file config
const CONFIG_CWD = mkdtempSync(join(tmpdir(), "wmts-paths-cfg-"));
writeFileSync(join(CONFIG_CWD, "windmill-ts.yaml"), "{}\n");
process.chdir(CONFIG_CWD);
process.on("exit", () => {
  rmSync(CONFIG_CWD, { force: true, recursive: true });
  rmSync(FIXTURE, { force: true, recursive: true });
});

const { generate } = await import("../dist/src/generator/index.js");

const EXPECTED_MAP = {
  "f/a/redis": "redis",
  "f/demo/file": "file",
  "f/demo/redis": "redis",
  "f/demo/redis_b": "redis",
};

const MAP_SOURCE = [
  "export const resourceTypePerPath = Object.freeze({",
  ...Object.entries(EXPECTED_MAP).map(([path, type]) => `"${path}": "${type}",`),
  "} as const);",
].join("\n");

const DEFAULTS = ["  defaults:", "    redis: f/demo/redis"];

// Each way to lay the generated client out, with the files it generates
const MODES = {
  single: {
    config: ["resources:", ...DEFAULTS],
    files: ["client.ts"],
  },
  runtime: {
    config: ["resources:", "  runtime: runtime.ts", ...DEFAULTS],
    files: ["client.ts", "runtime.ts"],
  },
};

const tsc = (args) =>
  spawnSync(
    process.execPath,
    [
      join(REPO_ROOT, "node_modules/typescript/bin/tsc"),
      "--pretty",
      "false",
      "--ignoreConfig",
      "--target",
      "ESNext",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--allowImportingTsExtensions",
      "--rewriteRelativeImportExtensions",
      "--strict",
      "--skipLibCheck",
      "--types",
      "node",
      ...args,
    ],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );

const withRepoTempDir = async (fn) => {
  const dir = await mkdtemp(join(REPO_ROOT, ".tmp-windmill-ts-paths-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
};

// Generates the client in `mode` from the fixture into `dir` (under the
// repository, so that it resolves zod and windmill-client), and returns the
// generated sources by file name
const generateClient = async (dir, mode) => {
  await writeFile(join(dir, "windmill-ts.yaml"), [...MODES[mode].config, ""].join("\n"));
  const generated = spawnSync(
    process.execPath,
    [CLI, "--from-folder", FIXTURE, "--offline", "client.ts"],
    { cwd: dir, encoding: "utf8" },
  );
  assert.equal(generated.status, 0, generated.stderr);

  const sources = {};
  for (const file of MODES[mode].files) {
    sources[file] = await readFile(join(dir, file), "utf8");
  }
  return sources;
};

// Existing consumer usage, which must compile as it did before the map: the
// type assertions held for the clients generated before it as well
const CONSUMER = `
  import {
    getDefaultResource,
    getResource,
    getResourcePathsForType,
    isResourcePathOfType,
    resourceTypePerPath,
    runScript,
    type ResourcePath,
    type ResourceTypeName,
    type ResourceTypes,
  } from "./client.ts";

  type Equal<A, B> =
    (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
  const expectType = <T extends true>(): T | undefined => undefined;

  type RedisPath = "f/a/redis" | "f/demo/redis" | "f/demo/redis_b";

  expectType<Equal<ResourcePath, RedisPath | "f/demo/file">>();
  expectType<Equal<ResourceTypeName, "file" | "redis">>();
  expectType<Equal<ResourceTypeName, keyof ResourceTypes & string>>();

  expectType<Equal<keyof typeof resourceTypePerPath, ResourcePath>>();
  expectType<Equal<(typeof resourceTypePerPath)[ResourcePath], ResourceTypeName>>();
  expectType<Equal<(typeof resourceTypePerPath)["f/a/redis"], "redis">>();
  // @ts-expect-error the map is read-only
  resourceTypePerPath["f/a/redis"] = "file";

  export const consume = async (claimed: string) => {
    const redis = await getResource("f/demo/redis");
    expectType<Equal<typeof redis, ResourceTypes["redis"]>>();
    const file = await getResource("f/demo/file", { skipValidation: true });
    expectType<Equal<typeof file, ResourceTypes["file"]>>();
    const byType = await getResource(claimed, "redis");
    expectType<Equal<typeof byType, ResourceTypes["redis"]>>();
    const untyped = await getResource(claimed, "no_such_type");
    expectType<Equal<typeof untyped, object>>();
    const byDefault = await getDefaultResource("redis");
    expectType<Equal<typeof byDefault, ResourceTypes["redis"]>>();
    // An unknown path falls through to the untyped overload
    const unknown = await getResource("f/demo/nope");
    expectType<Equal<typeof unknown, object>>();

    const redisPaths = getResourcePathsForType("redis");
    expectType<Equal<typeof redisPaths, readonly ["f/a/redis", "f/demo/redis", "f/demo/redis_b"]>>();
    expectType<Equal<Parameters<typeof isResourcePathOfType>[1], "file" | "redis">>();
    if (isResourcePathOfType(claimed, "redis")) {
      expectType<Equal<typeof claimed, RedisPath>>();
    }

    // A resource reference in a script's arguments
    await runScript("f/demo/hello", { name: "x", db: "$res:f/demo/redis" });
    // @ts-expect-error a reference to a resource of another type
    await runScript("f/demo/hello", { name: "x", db: "$res:f/demo/file" });
    // @ts-expect-error an unknown resource type
    getResourcePathsForType("nope");
  };
`;

for (const mode of Object.keys(MODES)) {
  test(`${mode}: the client exports the map, and existing consumers still compile`, async () => {
    await withRepoTempDir(async (dir) => {
      const sources = await generateClient(dir, mode);
      await writeFile(join(dir, "consumer.ts"), CONSUMER);

      const files = [...MODES[mode].files, "consumer.ts"].map((file) => join(dir, file));
      const compiled = tsc(["--outDir", join(dir, "out"), ...files]);
      assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);

      const mapHolder = mode === "single" ? "client.ts" : "runtime.ts";
      assert.ok(sources[mapHolder].includes(MAP_SOURCE), sources[mapHolder]);
      for (const [file, source] of Object.entries(sources)) {
        assert.equal(
          source.split("export const resourceTypePerPath").length - 1,
          file === mapHolder ? 1 : 0,
          `${file} declares the map ${file === mapHolder ? "once" : "nowhere"}`,
        );
      }

      const out = join(dir, "out");
      const client = await import(pathToFileURL(join(out, "client.js")).href);
      assert.deepEqual({ ...client.resourceTypePerPath }, EXPECTED_MAP);
      assert.deepEqual(Object.keys(client.resourceTypePerPath), Object.keys(EXPECTED_MAP));
      assert.ok(Object.isFrozen(client.resourceTypePerPath));
      if (mode !== "single") {
        const holder = await import(pathToFileURL(join(out, "runtime.js")).href);
        assert.equal(client.resourceTypePerPath, holder.resourceTypePerPath);
      }

      // The helpers built over the map behave as before
      assert.deepEqual(client.getResourcePathsForType("redis"), [
        "f/a/redis",
        "f/demo/redis",
        "f/demo/redis_b",
      ]);
      assert.equal(client.getResourcePathsForType("redis"), client.getResourcePathsForType("redis"));
      assert.deepEqual(client.getResourcePathsForType("file"), ["f/demo/file"]);
      assert.throws(() => client.getResourcePathsForType("nope"), /^Error: Unknown resource type: "nope"$/);
      assert.equal(client.isResourcePathOfType("f/a/redis", "redis"), true);
      assert.equal(client.isResourcePathOfType("f/a/redis", "file"), false);
      assert.equal(client.isResourcePathOfType("f/demo/nope", "redis"), false);
      assert.equal(client.isResourcePathOfType("f/a/redis", "nope"), false);
      await assert.rejects(client.getResource("f/demo/nope"), /^Error: Unknown resource: "f\/demo\/nope"$/);
      await assert.rejects(
        client.getResource("f/demo/file", "redis"),
        /^Error: Unexpected resource type: expected "redis" but resource "f\/demo\/file" has type "file"$/,
      );

      client.setResourceResolver(({ path, resourceType }) =>
        client.resolvedResource({ host: `${resourceType}:${path}` }),
      );
      try {
        assert.deepEqual(await client.getResource("f/demo/redis_b"), { host: "redis:f/demo/redis_b" });
      } finally {
        client.setResourceResolver(undefined);
      }
    });
  });
}

const collect = (stream) => {
  let text = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => (text += chunk));
  return () => text;
};

test("the map is in path order whatever the source's order, and leaves out resources of unknown types", async () => {
  const objectSchema = (properties) => ({ type: "object", properties, required: [] });
  const source = (reverse) => {
    const order = (items) => (reverse ? items.toReversed() : items);

    return {
      kind: "remote",
      async listResourceTypes() {
        return new Map(
          order([
            ["file", { name: "file", schema: objectSchema({ content: { type: "string" } }) }],
            ["redis", { name: "redis", schema: objectSchema({ host: { type: "string" } }) }],
          ]),
        );
      },
      async *listResources() {
        yield* order([
          { path: "f/b/redis", resource_type: "redis" },
          { path: "f/a/file", resource_type: "file" },
          { path: "f/c/mystery", resource_type: "no_such_type" },
          { path: "f/a/redis", resource_type: "redis" },
        ]);
      },
      async getResourceValue() {
        throw new Error("nothing is embedded");
      },
      async *listScripts() {},
      async *listFlows() {},
    };
  };

  const generateFrom = async (reverse) => {
    const output = new PassThrough();
    const text = collect(output);
    await generate(output, CONFIG_CWD, { source: source(reverse) });
    return text();
  };

  const forward = await generateFrom(false);
  assert.equal(await generateFrom(true), forward);
  assert.ok(
    forward.includes(
      [
        "export const resourceTypePerPath = Object.freeze({",
        '"f/a/file": "file",',
        '"f/a/redis": "redis",',
        '"f/b/redis": "redis",',
        "} as const);",
      ].join("\n"),
    ),
    forward,
  );
  assert.equal(forward.includes("f/c/mystery"), false);
});
