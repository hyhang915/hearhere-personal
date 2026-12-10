import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configFile, validateConfig } from "../server/config.mjs";
import { saveJson } from "./read-protocol.mjs";

function moduleText(source, name) {
  const start = source.indexOf(`define("${name}"`);
  if (start < 0) throw new Error(`Missing module: ${name}`);
  const end = source.indexOf('define("', start + 8);
  return source.slice(start, end < 0 ? undefined : end);
}

export function extractConfig(appSource, providerSource) {
  const config = {
    activityKey: moduleText(appSource, "config/interface_activity.js")
      .match(/,c="([A-Za-z0-9+/=]+)"/)?.[1],
    signingKey: moduleText(appSource, "utils/public.js")
      .match(/,o=e\.enc\.Base64\.parse\("([A-Za-z0-9+/=]+)"\)/)?.[1],
    qrAccessKey: providerSource.match(/^YYB_AUTH_ACCESS_KEY\s*=\s*["']([A-Za-z0-9_-]+)["']/m)?.[1],
  };
  validateConfig(config);
  return config;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2) {
    throw new Error("Usage: npm run configure -- /path/to/appservice.app.js /path/to/vocabgo_qr_login.py");
  }
  const [appSource, providerSource] = await Promise.all(args.map(file => fs.readFile(path.resolve(file), "utf8")));
  const config = extractConfig(appSource, providerSource);
  await saveJson(configFile(), config);
  console.log("Private configuration created. No source files or credentials were copied.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.code === "EEXIST" ? "Private configuration already exists; it was not overwritten."
      : error.code === "ENOENT" ? "Source file not found." : error.message);
    process.exitCode = 1;
  });
}
