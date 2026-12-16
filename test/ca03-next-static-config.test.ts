import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { acquireFrameworkConfig } from "../src/core/indexing/framework-config-acquisition.js";

async function acquire(source: string) {
  const bytes = Buffer.from(source);
  const hash = createHash("sha256").update(bytes).digest("hex");
  return acquireFrameworkConfig("unused", "next.config.mjs", "next", hash, async () => bytes);
}

test("recognizes only a bounded literal Next pageExtensions field", async () => {
  assert.deepEqual((await acquire("export default { pageExtensions: ['page.tsx', \"jsx\",], };")).objectiveValues,
    { pageExtensions: ["page.tsx", "jsx"] });
  const defaults = await acquire("export default {};");
  assert.equal(defaults.complete, true);
  assert.deepEqual(defaults.objectiveValues, {});
});

test("executable, ambiguous, and unrelated Next configuration is not evaluated or accepted", async () => {
  for (const source of [
    "import settings from './settings.js'; export default settings;",
    "export default { ...settings, pageExtensions: ['tsx'] };",
    "export default { pageExtensions: process.env.PAGE_EXTENSIONS };",
    "export default { pageExtensions: ['tsx'], pageExtensions: ['jsx'] };",
    "export default { pageExtensions: ['tsx', 'tsx'] };",
    "export default { pageExtensions: ['a/b'] };",
    "export default { pageExtensions: [] };",
    "export default { pageExtensions: ['tsx'], rewrites() { return []; } };",
    "export default { pageExtensions: ['tsx'] }; throw new Error('must not execute');",
  ]) {
    const value = await acquire(source);
    assert.equal(value.complete, false, source);
    assert.deepEqual(value.objectiveValues, {}, source);
  }
});

test("literal Next config remains subject to content-hash and byte-race checks", async () => {
  const source = Buffer.from("export default {};");
  const hash = createHash("sha256").update(source).digest("hex");
  let reads = 0;
  await assert.rejects(acquireFrameworkConfig("unused", "next.config.mjs", "next", hash,
    async () => ++reads === 1 ? source : Buffer.from("export default {pageExtensions:['tsx']};")),
  /config_changed/);
});
