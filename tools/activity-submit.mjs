import { createHash, createHmac } from "node:crypto";
import { readConfig } from "../server/config.mjs";

const NAME_ID = "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier";

export function normalizeAnswers(paper, input, taskId) {
  const questions = paper.flatMap(section => section.assessmentItems.flatMap(group => group.questions));
  const rows = Array.isArray(input) ? input : input.answers;
  if (!Array.isArray(input) && input.taskId !== taskId) throw new Error("Answer task ID mismatch");
  if (!Array.isArray(rows) || rows.length !== questions.length) throw new Error("Answer count mismatch");
  const byNumber = new Map();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.qNo) || byNumber.has(row.qNo)) {
      throw new Error("Missing or duplicate question number");
    }
    const keys = ["key", "answer", "choiceId"].filter(key => Object.hasOwn(row, key));
    if (keys.length !== 1) throw new Error("Use exactly one of key, answer, or choiceId");
    byNumber.set(row.qNo, row);
  }
  return questions.map((question, index) => {
    if (question.qNo !== index + 1) throw new Error("Unexpected question ordering");
    const row = byNumber.get(question.qNo);
    if (!row) throw new Error("Question missing from answers");
    let answer;
    if (Object.hasOwn(row, "key")) {
      answer = row.key;
    } else if (Object.hasOwn(row, "answer")) {
      if (typeof row.answer !== "string" || !/^[A-Z]$/i.test(row.answer)) {
        throw new Error("Letter answers must be a single letter");
      }
      answer = row.answer.toUpperCase().charCodeAt(0) - 65;
    } else {
      answer = question.choices.findIndex(choice => choice.id === row.choiceId);
    }
    if (!Number.isInteger(answer) || answer < 0 || answer >= question.choices.length) {
      throw new Error(`Invalid choice for question ${question.qNo}`);
    }
    return {
      qNo: question.qNo, choiceIndex: answer, letter: String.fromCharCode(65 + answer),
      choiceId: question.choices[answer].id, text: question.choices[answer].text,
    };
  });
}

export function crc32(text) {
  let crc = 0xffffffff;
  for (const byte of Buffer.from(text, "utf8")) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function makeSign(choices, uid, paperId, key, now = Date.now()) {
  const seconds = Math.floor(now / 1000);
  const suffix = (crc32(choices.join("") + "|" + seconds) >>> 1) % 1000;
  const ts = seconds * 1000 + suffix;
  return {
    mode: 0, value: createHmac("sha256", key)
      .update(`${uid}|ClassTaskAct|${paperId}|${ts}`).digest("hex"),
    ts, keyVer: 1,
  };
}

export async function signingKey() {
  return Buffer.from((await readConfig()).signingKey, "base64");
}

export function identity(token) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Unexpected token format");
  const claims = JSON.parse(Buffer.from(parts[1], "base64url"));
  const uid = claims[NAME_ID];
  if (typeof uid !== "string" || !uid || /[|\r\n]/.test(uid)) {
    throw new Error("Token lacks an unambiguous account identifier");
  }
  if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now()) throw new Error("Session expired");
  return {
    uid,
    fingerprint: createHash("sha256").update(`${claims.iss}|${claims.aud}|${uid}`).digest("hex"),
  };
}
