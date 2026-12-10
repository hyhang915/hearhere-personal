import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const configFile = () => path.resolve(ROOT,
  process.env.HEARHERE_CONFIG_FILE || ".private/config.json");

export async function readConfig(file = configFile()) {
  let config;
  try { config = JSON.parse(await fs.readFile(file, "utf8")); }
  catch {
    throw new Error("请先按 README 运行 npm run configure，生成本机私有配置");
  }
  validateConfig(config);
  return config;
}

export function validateConfig(config) {
  if (!config || typeof config !== "object") throw new Error("Invalid protocol configuration");
  for (const [name, length] of [["activityKey", 16], ["signingKey", 32]]) {
    const value = config[name];
    if (typeof value !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) ||
        Buffer.from(value, "base64").length !== length ||
        Buffer.from(value, "base64").toString("base64") !== value) {
      throw new Error(`Invalid ${name} in private configuration`);
    }
  }
  if (typeof config.qrAccessKey !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(config.qrAccessKey)) {
    throw new Error("Invalid qrAccessKey in private configuration");
  }
}
