import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";

// generate() reads its config from process.cwd() once: this file's generation
// writes all three outputs
const CONFIG_CWD = mkdtempSync(join(tmpdir(), "wmts-output-errors-cfg-"));
writeFileSync(
  join(CONFIG_CWD, "windmill-ts.yaml"),
  ["resources:", "  runtime: runtime.ts", "  pathsModule: paths.ts", ""].join("\n"),
);
process.chdir(CONFIG_CWD);
process.on("exit", () => rmSync(CONFIG_CWD, { force: true, recursive: true }));

const { generate } = await import("../dist/src/generator/index.js");

const objectSchema = (properties) => ({ type: "object", properties, required: [] });
const source = {
  kind: "remote",
  async listResourceTypes() {
    return new Map([["redis", { name: "redis", schema: objectSchema({ host: { type: "string" } }) }]]);
  },
  async *listResources() {
    yield { path: "f/demo/redis", resource_type: "redis" };
  },
  async getResourceValue() {
    throw new Error("nothing is embedded");
  },
  async *listScripts() {},
  async *listFlows() {},
};

// A stream that takes every write, and fails to finish
const failingToFinish = (message) =>
  new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
    final(callback) {
      callback(new Error(message));
    },
  });

const outputs = () => {
  const streams = { output: new PassThrough(), runtimeOutput: new PassThrough(), pathsOutput: new PassThrough() };
  for (const stream of Object.values(streams)) {
    stream.resume();
  }
  return streams;
};

test("generation succeeds when every output finishes", async () => {
  const { output, ...options } = outputs();
  await generate(output, CONFIG_CWD, { source, ...options });
});

for (const name of ["pathsOutput", "runtimeOutput", "output"]) {
  test(`generation rejects when the ${name} fails to finish`, async () => {
    const streams = { ...outputs(), [name]: failingToFinish(`${name} failed to finish`) };
    const { output, ...options } = streams;

    await assert.rejects(
      generate(output, CONFIG_CWD, { source, ...options }),
      new RegExp(`^Error: ${name} failed to finish$`),
    );
  });
}
