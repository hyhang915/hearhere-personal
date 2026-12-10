import test from "node:test";
import assert from "node:assert/strict";
import { normalizeAnswers, crc32, makeSign } from "./activity-submit.mjs";

const paper = [{
  assessmentItems: [{
    questions: [1, 2].map(qNo => ({
      qNo,
      choices: [
        { id: 10, text: "First" }, { id: 30, text: "Second" },
        { id: 20, text: "Third" }, { id: 40, text: "Fourth" },
      ],
    })),
  }],
}];

test("letters, zero-based keys, and nonsequential option IDs produce the same choices", () => {
  for (const answers of [
    [{ qNo: 1, key: 2 }, { qNo: 2, key: 0 }],
    [{ qNo: 2, answer: "a" }, { qNo: 1, answer: "C" }],
    [{ qNo: 1, choiceId: 20 }, { qNo: 2, choiceId: 10 }],
  ]) {
    const normalized = normalizeAnswers(paper, { taskId: 123, answers }, 123);
    assert.deepEqual(normalized.map(row => row.choiceIndex), [2, 0]);
    assert.deepEqual(normalized.map(row => row.choiceId), [20, 10]);
  }
});

test("incomplete, ambiguous, duplicate, and out-of-range answers fail", () => {
  for (const answers of [
    [{ qNo: 1, key: 0 }],
    [{ qNo: 1, key: 0 }, { qNo: 1, key: 1 }],
    [{ qNo: 1, key: -1 }, { qNo: 2, key: 0 }],
    [{ qNo: 1, key: 4 }, { qNo: 2, key: 0 }],
    [{ qNo: 1, key: "2" }, { qNo: 2, key: 0 }],
    [{ qNo: 1, key: 2, answer: "C" }, { qNo: 2, key: 0 }],
    [{ qNo: 1, choiceId: 2 }, { qNo: 2, key: 0 }],
  ]) {
    assert.throws(() => normalizeAnswers(paper, answers, 123));
  }
  assert.throws(() => normalizeAnswers(paper, {
    taskId: 456, answers: [{ qNo: 1, key: 2 }, { qNo: 2, key: 0 }],
  }, 123), /task ID mismatch/);
});

test("CRC32 matches the standard check vector", () => {
  assert.equal(crc32("123456789"), 0xcbf43926);
});

test("signature matches independent Python zlib/hmac fixture", () => {
  const result = makeSign(
    [2, 3, 2, 3, 2, 0, 2, 0, 3], "fixture-student", 94,
    Buffer.alloc(32, 0xa5), 1796904000789,
  );
  assert.deepEqual(result, {
    mode: 0,
    value: "b3989be270ece6726d745256ff0579a968195c0ffe70078424620a04fca0716f",
    ts: 1796904000031,
    keyVer: 1,
  });
});
