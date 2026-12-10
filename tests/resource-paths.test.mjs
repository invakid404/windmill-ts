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
const { relativeImportPath } = await import("../dist/src/generator/resources.js");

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

// NOTE: with an embedded resource, the runtime core has a \`getResource\` of
//       its own to test
const DEFAULTS = ["  defaults:", "    redis: f/demo/redis", "  embed:", "    paths:", "      - f/demo/file"];

// Keys \`Object.prototype\` has, which no lookup may mistake for a path or a
// resource type
const PROTOTYPE_KEYS = ["constructor", "__proto__", "toString", "hasOwnProperty"];

// Each way to lay the generated client out: the files it generates, and the
// one declaring the map
const MODES = {
  single: {
    config: ["resources:", ...DEFAULTS],
    files: ["client.ts"],
    mapHolder: "client.ts",
  },
  runtime: {
    config: ["resources:", "  runtime: runtime.ts", ...DEFAULTS],
    files: ["client.ts", "runtime.ts"],
    mapHolder: "runtime.ts",
  },
  pathsModule: {
    config: ["resources:", "  pathsModule: client_paths.ts", ...DEFAULTS],
    files: ["client.ts", "client_paths.ts"],
    mapHolder: "client_paths.ts",
  },
  "runtime and pathsModule": {
    config: [
      "resources:",
      "  runtime: runtime.ts",
      "  pathsModule: paths/resource_paths.ts",
      ...DEFAULTS,
    ],
    files: ["client.ts", "runtime.ts", "paths/resource_paths.ts"],
    mapHolder: "paths/resource_paths.ts",
  },
};

// What a module that may not import the client uses from the paths module
const LEAF_CONSUMER = (from) => `
  import { resourceTypePerPath, type ResourcePath, type ResourceTypeName } from "${from}";
  import type * as client from "./client.ts";

  type Equal<A, B> =
    (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
  const expectType = <T extends true>(): T | undefined => undefined;

  expectType<Equal<ResourcePath, client.ResourcePath>>();
  expectType<Equal<ResourceTypeName, client.ResourceTypeName>>();

  export const isKnownResourcePath = (path: string): path is ResourcePath =>
    Object.prototype.hasOwnProperty.call(resourceTypePerPath, path);
`;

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
const generateClient = async (dir, mode, fixture = FIXTURE) => {
  await writeFile(join(dir, "windmill-ts.yaml"), [...MODES[mode].config, ""].join("\n"));
  // NOTE: like the client's and the runtime core's, the paths module's
  //       directory has to exist
  await mkdir(join(dir, MODES[mode].mapHolder, ".."), { recursive: true });
  const generated = spawnSync(
    process.execPath,
    [CLI, "--from-folder", fixture, "--offline", "client.ts"],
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
      const { files, mapHolder } = MODES[mode];
      const sources = await generateClient(dir, mode);
      const consumers = ["consumer.ts"];
      await writeFile(join(dir, "consumer.ts"), CONSUMER);
      if (mapHolder !== "client.ts" && mapHolder !== "runtime.ts") {
        consumers.push("leaf-consumer.ts");
        await writeFile(join(dir, "leaf-consumer.ts"), LEAF_CONSUMER(`./${mapHolder}`));
      }

      const compiled = tsc([
        "--outDir",
        join(dir, "out"),
        ...[...files, ...consumers].map((file) => join(dir, file)),
      ]);
      assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);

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
      // Every other file imports the map from its holder, and re-exports it
      const holder = await import(pathToFileURL(join(out, mapHolder.replace(/\.ts$/, ".js"))).href);
      for (const file of files.filter((file) => file !== mapHolder)) {
        const specifier = relativeImportPath(join(dir, file, ".."), join(dir, mapHolder));
        assert.ok(
          sources[file].includes(
            `import { resourceTypePerPath } from "${specifier}";\nexport { resourceTypePerPath };\n`,
          ),
          sources[file],
        );
        const module = await import(pathToFileURL(join(out, file.replace(/\.ts$/, ".js"))).href);
        assert.equal(module.resourceTypePerPath, holder.resourceTypePerPath);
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

  test(`${mode}: a key of Object.prototype is no path or resource type, and reaches no resolver`, async () => {
    await withRepoTempDir(async (dir) => {
      await generateClient(dir, mode);
      const files = MODES[mode].files.map((file) => join(dir, file));
      const compiled = tsc(["--outDir", join(dir, "out"), ...files]);
      assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);

      const out = join(dir, "out");
      const client = await import(pathToFileURL(join(out, "client.js")).href);
      const runtime = MODES[mode].files.includes("runtime.ts")
        ? await import(pathToFileURL(join(out, "runtime.js")).href)
        : null;

      // The resolver runs before an embedded value or \`wmill.getResource\`: as
      // long as it isn't called, neither is the backend
      const resolved = [];
      client.setResourceResolver(({ path, hasEmbeddedResource }) => {
        resolved.push({ path, hasEmbeddedResource });
        return client.resolvedResource({ host: "resolved", content: "resolved" });
      });
      try {
        for (const key of PROTOTYPE_KEYS) {
          const unknown = new RegExp(`^Error: Unknown resource: "${key}"$`);
          await assert.rejects(client.getResource(key), unknown);
          await assert.rejects(client.getResource(key, "redis"), unknown);
          await assert.rejects(client.getResource(key, { skipValidation: true }), unknown);
          assert.throws(
            () => client.getDefaultResource(key),
            new RegExp(`^Error: No defaults found for resource type ${key}$`),
          );
          assert.throws(
            () => client.getResourcePathsForType(key),
            new RegExp(`^Error: Unknown resource type: "${key}"$`),
          );
          assert.equal(client.isResourcePathOfType(key, "redis"), false);
          assert.equal(client.isResourcePathOfType("f/a/redis", key), false);

          if (runtime != null) {
            await assert.rejects(
              runtime.getResource(key),
              new RegExp(`^Error: Unknown embedded resource: "${key}"$`),
            );
            assert.throws(
              () => runtime.getDefaultResource(key),
              new RegExp(`^Error: No embedded default for resource type "${key}"$`),
            );
          }
        }
        assert.deepEqual(resolved, []);

        // Known paths still reach the resolver, which still learns which are
        // embedded
        await client.getResource("f/demo/file");
        await client.getResource("f/demo/redis");
        if (runtime != null) {
          await runtime.getResource("f/demo/file");
          await assert.rejects(runtime.getResource("f/demo/redis"), /^Error: Unknown embedded resource: "f\/demo\/redis"$/);
        }
        assert.deepEqual(resolved, [
          { path: "f/demo/file", hasEmbeddedResource: true },
          { path: "f/demo/redis", hasEmbeddedResource: false },
          ...(runtime == null ? [] : [{ path: "f/demo/file", hasEmbeddedResource: true }]),
        ]);
      } finally {
        client.setResourceResolver(undefined);
      }
    });
  });
}

test("the paths module has no imports, and compiles on its own", async () => {
  await withRepoTempDir(async (dir) => {
    for (const mode of ["pathsModule", "runtime and pathsModule"]) {
      const { mapHolder } = MODES[mode];
      await mkdir(join(dir, mode));
      const leaf = (await generateClient(join(dir, mode), mode))[mapHolder];

      assert.equal(/\bimport\b|\brequire\s*\(|\bfrom\s*["']/.test(leaf), false, leaf);
      assert.equal(
        leaf,
        [
          "// This file is auto-generated by windmill-ts, do not modify it manually",
          MAP_SOURCE,
          "export type ResourcePath = keyof typeof resourceTypePerPath;",
          "export type ResourceTypeName = (typeof resourceTypePerPath)[ResourcePath];",
          "",
        ].join("\n"),
      );

      const compiled = tsc(["--noEmit", "--types", "", join(dir, mode, mapHolder)]);
      assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
    }
  });
});

test("the paths module needs a file output of its own", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wmts-paths-cli-"));
  const cli = (config, output) => {
    writeFileSync(join(dir, "windmill-ts.yaml"), ["resources:", ...config, ""].join("\n"));
    return spawnSync(process.execPath, [CLI, "--from-folder", FIXTURE, "--offline", output], {
      cwd: dir,
      encoding: "utf8",
    });
  };

  try {
    const toStdout = cli(["  pathsModule: client_paths.ts"], "-");
    assert.notEqual(toStdout.status, 0);
    assert.match(toStdout.stderr, /resources\.pathsModule .*can't be stdout/);
    assert.equal(toStdout.stdout, "");

    const toClient = cli(["  pathsModule: ./client.ts"], "client.ts");
    assert.notEqual(toClient.status, 0);
    assert.match(toClient.stderr, /resources\.pathsModule can't be the client's own output/);

    const toRuntime = cli(["  runtime: runtime.ts", "  pathsModule: ./runtime.ts"], "client.ts");
    assert.notEqual(toRuntime.status, 0);
    assert.match(toRuntime.stderr, /resources\.pathsModule can't be the runtime core's output/);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("integer-like paths keep the order the paths of a type are declared in", async () => {
  // NOTE: an object lists integer-like keys first, in numeric order ("2"
  //       before "10"), while the map is written, and the paths of a type are
  //       typed, in string order ("10" before "2")
  const fixture = mkdtempSync(join(tmpdir(), "wmts-paths-int-fixture-"));
  try {
    cpSync(join(import.meta.dirname, "fixtures", "local-workspace"), fixture, { recursive: true });
    for (const path of ["10", "2"]) {
      writeFileSync(
        join(fixture, `${path}.resource.yaml`),
        `description: ""\nresource_type: redis\nvalue:\n  host: h${path}\n`,
      );
    }
    const expected = ["10", "2", "f/demo/redis"];

    await withRepoTempDir(async (dir) => {
      for (const mode of ["single", "runtime"]) {
        await mkdir(join(dir, mode));
        const sources = await generateClient(join(dir, mode), mode, fixture);
        const holder = sources[MODES[mode].mapHolder];
        assert.ok(holder.includes(`readonly "redis": readonly ${JSON.stringify(expected)},`), holder);
        assert.ok(holder.includes('"10": "redis",\n"2": "redis",\n'), holder);

        const files = MODES[mode].files.map((file) => join(dir, mode, file));
        const compiled = tsc(["--outDir", join(dir, mode, "out"), ...files]);
        assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);

        const client = await import(pathToFileURL(join(dir, mode, "out", "client.js")).href);
        assert.deepEqual(Object.keys(client.resourceTypePerPath).slice(0, 2), ["2", "10"]);
        assert.deepEqual(client.getResourcePathsForType("redis"), expected);
        assert.equal(client.isResourcePathOfType("10", "redis"), true);
      }
    });
  } finally {
    rmSync(fixture, { force: true, recursive: true });
  }
});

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
