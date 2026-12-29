const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const ts = require("typescript");

const originalTsExtension = require.extensions[".ts"];
require.extensions[".ts"] = (module, filename) => {
  module._compile(
    ts.transpile(fs.readFileSync(filename, "utf8"), {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    }),
    filename
  );
};
const { isGeminiApiKeyFormat } = require("../app/utils/apiKeyFormat.ts");
if (originalTsExtension) require.extensions[".ts"] = originalTsExtension;
else delete require.extensions[".ts"];

test("accepts both Gemini API key formats", () => {
  assert.equal(isGeminiApiKeyFormat(`AQ.${"x".repeat(50)}`), true);
  assert.equal(isGeminiApiKeyFormat(`AIza${"x".repeat(35)}`), true);
});

test("rejects text that is not a Gemini API key", () => {
  for (const key of ["", "AIza", "AQ.", "AQ.short", `sk-${"x".repeat(40)}`, `AQ.${"x".repeat(30)} y`]) {
    assert.equal(isGeminiApiKeyFormat(key), false, key);
  }
});
