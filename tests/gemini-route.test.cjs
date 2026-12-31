const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

let providerResponse;
let providerRequest;
let providerError;

class MockGoogleGenAI {
  constructor() {
    this.models = {
      generateContent: async (request) => {
        providerRequest = request;
        if (providerError) throw providerError;
        return providerResponse;
      },
    };
  }
}

const originalLoad = Module._load;
const originalTsExtension = require.extensions[".ts"];
const originalConsoleError = console.error;
require.extensions[".ts"] = (module, filename) => {
  const source = require("node:fs").readFileSync(filename, "utf8");
  module._compile(
    ts.transpile(source, {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    }),
    filename
  );
};
Module._load = function (request, parent, isMain) {
  if (request === "next/server") {
    return {
      NextResponse: {
        json: (body, init = {}) => ({ status: init.status ?? 200, body }),
      },
    };
  }
  if (request === "@google/genai") {
    return {
      FinishReason: { MAX_TOKENS: "MAX_TOKENS" },
      GoogleGenAI: MockGoogleGenAI,
      ThinkingLevel: { LOW: "LOW" },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const { POST } = require("../app/api/gemini/route.ts");
Module._load = originalLoad;
if (originalTsExtension) require.extensions[".ts"] = originalTsExtension;
else delete require.extensions[".ts"];
console.error = () => {};

test.after(() => {
  console.error = originalConsoleError;
});

test.beforeEach(() => {
  providerResponse = undefined;
  providerRequest = undefined;
  providerError = undefined;
});

async function post(body, response) {
  providerResponse = response;
  return POST({ json: async () => body });
}

const validOptimization = () => ({
  text: JSON.stringify({
    optimizedPrompt: "A clear, improved prompt.",
    explanations: ["Improves clarity."],
    suggestions: [],
  }),
  candidates: [{ finishReason: "STOP" }],
});

const baseBody = {
  apiKey: "test-only-key",
  model: "gemini-3.8-flash",
  prompt: "Improve this prompt.",
};

test("uses low thinking and an adequate output budget for optimization", async () => {
  const response = await post(baseBody, validOptimization());

  assert.equal(response.status, 200);
  assert.equal(response.body.optimizedPrompt, "A clear, improved prompt.");
  assert.equal(providerRequest.config.thinkingConfig.thinkingLevel, "LOW");
  assert.equal(providerRequest.config.maxOutputTokens, 8192);
});

test("uses a bounded output budget for clarification", async () => {
  const response = await post(
    {
      ...baseBody,
      task: "clarify",
      selectedSuggestion: "Add a target audience.",
    },
    { text: JSON.stringify({ questions: ["Who is the audience?"] }) }
  );

  assert.equal(response.status, 200);
  assert.deepEqual(response.body.questions, ["Who is the audience?"]);
  assert.equal(providerRequest.config.thinkingConfig.thinkingLevel, "LOW");
  assert.equal(providerRequest.config.maxOutputTokens, 4096);
});

test("returns 502 instead of success when provider text is absent or blank", async (t) => {
  for (const [label, text] of [["missing", undefined], ["blank", "  \n  "]]) {
    await t.test(label, async () => {
      const response = await post(baseBody, { text, candidates: [{ finishReason: "STOP" }] });
      assert.equal(response.status, 502);
      assert.match(response.body.error, /incomplete response/i);
    });
  }
});

test("returns 502 for structured output with an empty optimized prompt", async () => {
  const response = await post(baseBody, {
    text: JSON.stringify({ optimizedPrompt: "   ", explanations: [] }),
    candidates: [{ finishReason: "STOP" }],
  });

  assert.equal(response.status, 502);
  assert.match(response.body.error, /incomplete response/i);
});

test("rejects a structured response with a non-string optimized prompt", async () => {
  const response = await post(baseBody, {
    text: JSON.stringify({ optimizedPrompt: 123, explanations: [] }),
    candidates: [{ finishReason: "STOP" }],
  });

  assert.equal(response.status, 502);
  assert.match(response.body.error, /incomplete response/i);
});

test("does not misclassify a provider 502 as incomplete model output", async () => {
  providerError = Object.assign(new Error("Upstream gateway failure"), {
    status: 502,
  });
  const response = await post(baseBody, undefined);

  assert.equal(response.status, 502);
  assert.match(response.body.error, /temporary gateway error/i);
});

test("returns 502 for output truncated at the token limit", async () => {
  const response = await post(baseBody, {
    text: '{"optimizedPrompt":"partial',
    candidates: [{ finishReason: "MAX_TOKENS" }],
  });

  assert.equal(response.status, 502);
  assert.match(response.body.error, /incomplete response/i);
});

test("recovers a complete prompt from JSON with raw line breaks", async () => {
  const response = await post(baseBody, {
    text: '{"optimizedPrompt":"Line one\nSay \\"hi\\"","explanations":["Clearer."]}',
    candidates: [{ finishReason: "STOP" }],
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.optimizedPrompt, 'Line one\nSay "hi"');
});

test("returns 502 quickly for structured output cut off mid-prompt", async (t) => {
  const cutOff = {
    "after an escaped quote": '{"optimizedPrompt":"Say \\"hi\\" to the cust',
    // Took over 30 seconds when the recovery regex backtracked.
    "after many escapes": `{"optimizedPrompt":"${"line\\n".repeat(32)}`,
    "at an unescaped quote": '{"optimizedPrompt":"Say "hi" to them","explanations":[]}',
    "with explanations first":
      '{"explanations":["Clearer."],"optimizedPrompt":"Say \\"hi\\" to the cust',
    "with only explanations": '{"explanations":["Clearer.","Tighter.',
    "after prose":
      'Here is the optimized prompt:\n{"optimizedPrompt":"Say hi to the cust',
  };
  for (const [label, text] of Object.entries(cutOff)) {
    await t.test(label, async () => {
      const startedAt = Date.now();
      const response = await post(baseBody, {
        text,
        candidates: [{ finishReason: "RECITATION" }],
      });
      assert.equal(response.status, 502);
      assert.match(response.body.error, /incomplete response/i);
      assert.ok(Date.now() - startedAt < 1000);
    });
  }
});

test("explains provider errors instead of misreading or dumping them", async (t) => {
  const cases = [
    ["invalid key", 400, "API key not valid. Please pass a valid API key.", /API key in Settings/],
    ["unauthenticated", 401, "Expected OAuth 2 access token, login cookie or other valid authentication credential.", /API key in Settings/],
    ["blocked key", 403, "Requests to this API method GenerativeService.GenerateContent are blocked.", /API key in Settings/],
    ["other 400", 400, "User location is not supported for the API use.", /^User location is not supported for the API use\.$/],
    ["too many tokens", 400, "The input token count exceeds the maximum number of tokens allowed.", /too long/],
    ["quota", 429, "You exceeded your current quota.", /quota limit/],
  ];
  for (const [label, status, message, expected] of cases) {
    await t.test(label, async () => {
      // The SDK puts the provider's JSON error body in error.message.
      providerError = Object.assign(
        new Error(JSON.stringify({ error: { code: status, message } })),
        { status }
      );
      const response = await post(baseBody, undefined);
      assert.equal(response.status, status);
      assert.match(response.body.error, expected);
    });
  }
});

test("rejects malformed request bodies with 400", async (t) => {
  const refine = { ...baseBody, task: "refine" };
  const cases = {
    "null body": null,
    "non-string model": { ...baseBody, model: 5 },
    "non-string prompt": { ...baseBody, prompt: { text: "hi" } },
    "answers is not a list": { ...refine, answers: "abc" },
    "answers has a null item": { ...refine, answers: [null] },
  };
  for (const [label, body] of Object.entries(cases)) {
    await t.test(label, async () => {
      const response = await post(body, validOptimization());
      assert.equal(response.status, 400);
      assert.equal(providerRequest, undefined);
    });
  }

  await t.test("invalid JSON", async () => {
    const response = await POST({ json: async () => JSON.parse("{") });
    assert.equal(response.status, 400);
  });
});

test("accepts question and answer pairs, including blank answers", async () => {
  const response = await post(
    {
      apiKey: "test-only-key",
      model: "gemini-3.8-flash",
      task: "refine",
      previousOptimizedPrompt: "Current prompt.",
      answers: [{ question: "Who is it for?", answer: "" }],
    },
    validOptimization()
  );

  assert.equal(response.status, 200);
  assert.match(providerRequest.contents, /Q: Who is it for\?/);
});
