import fs from "node:fs/promises";
import path from "node:path";
import { createDecipheriv } from "node:crypto";
import { ROOT, readConfig } from "../server/config.mjs";

export { ROOT };
export const API = "https://hearhere.sflep.com/api/";

export async function saveJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

export async function readToken(file = path.join(ROOT, ".private/web/logged-out.token")) {
  const token = (await fs.readFile(file, "utf8")).trim().replace(/^Bearer +/i, "");
  if (!token || token.length > 16384 || /\s/.test(token)) throw new Error("Invalid token file");
  return token;
}

export async function resourceKey(kind) {
  if (kind !== "activity") throw new Error("Only activity tasks are supported");
  return Buffer.from((await readConfig()).activityKey, "base64");
}

export function decryptJson(body, key, ivFile) {
  const ivText = ivFile.toString("utf8").trim();
  if (!/^[A-Za-z0-9+/]{22}==$/.test(ivText)) throw new Error("Unexpected IV format");
  const iv = Buffer.from(ivText, "base64");
  if (iv.length !== 16 || !body.length || body.length % 16) {
    throw new Error("Invalid AES-CBC resource lengths");
  }
  const cipher = createDecipheriv("aes-128-cbc", key, iv);
  const plain = Buffer.concat([cipher.update(body), cipher.final()]);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain));
}
