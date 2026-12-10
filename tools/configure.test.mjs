import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { extractConfig } from "./configure.mjs";
import { readConfig, validateConfig } from "../server/config.mjs";
import { saveJson } from "./read-protocol.mjs";

const fixture = {
  activityKey: Buffer.alloc(16, 1).toString("base64"),
  signingKey: Buffer.alloc(32, 2).toString("base64"),
  qrAccessKey: "synthetic-provider-parameter",
};

test("configuration extraction reads only matched modules and validates lengths", () => {
  const source = `define("config/interface_activity.js",function(){var b=0,c="${fixture.activityKey}";});` +
    `define("utils/public.js",function(){var a=0,o=e.enc.Base64.parse("${fixture.signingKey}");});`;
  assert.deepEqual(extractConfig(source, `YYB_AUTH_ACCESS_KEY = "${fixture.qrAccessKey}"`), fixture);
  assert.throws(() => extractConfig(source.replace(fixture.activityKey, "AAAA"), `YYB_AUTH_ACCESS_KEY = "${fixture.qrAccessKey}"`));
  assert.throws(() => extractConfig('define("other",function(){});', ""), /Missing module/);
});

test("private configuration is exclusive, private, validated, and round trips", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "personal-config-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "config.json");
  await saveJson(file, fixture);
  assert.deepEqual(await readConfig(file), fixture);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  await assert.rejects(saveJson(file, {}), { code: "EEXIST" });
  assert.deepEqual(await readConfig(file), fixture);
  assert.throws(() => validateConfig({ ...fixture, signingKey: "missing" }));
  await assert.rejects(readConfig(path.join(directory, "missing.json")), /configure/);
});
