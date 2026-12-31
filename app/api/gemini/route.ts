import { NextRequest, NextResponse } from "next/server";
import {
  FinishReason,
  GoogleGenAI,
  ThinkingLevel,
  type ContentListUnion,
  type GenerateContentConfig,
  type GenerateContentResponse,
  type SchemaUnion,
} from "@google/genai";
import {
  getDefaultModelId,
  ModelId,
  SUPPORTED_MODELS,
} from "../../utils/modelConfig";

// --- Type Definitions ---

interface ApiRequestBody {
  prompt?: string;
  model?: ModelId;
  apiKey: string;
  previousPrompt?: string;
  refinementInstruction?: string;
  // New flow controls
  task?: "optimize" | "clarify" | "refine";
  selectedSuggestion?: string;
  previousOptimizedPrompt?: string;
  answers?: Array<{ question: string; answer: string }>;
}

/**
 * Cleans and constrains suggestions for reliability in the UI.
 */
function sanitizeSuggestions(suggestions?: string[]): string[] {
  if (!Array.isArray(suggestions)) return [];
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const s of suggestions) {
    if (typeof s !== "string") continue;
    let t = s.trim();
    // Remove leading prefixes like 'Ask the user:' or quotes
    t = t.replace(/^"+|"+$/g, "");
    t = t.replace(/^\s*(ask the user:|ask:|question:|prompt:)/i, "").trim();
    if (!t) continue;
    // Normalize spaces
    t = t.replace(/\s+/g, " ");
    // Enforce max of ~12 words to keep chips short
    const words = t.split(" ");
    if (words.length > 12) t = words.slice(0, 12).join(" ");
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(t);
    if (cleaned.length >= 3) break;
  }
  return cleaned;
}

/**
 * Returns the readable message from a provider error, which the SDK reports as
 * a JSON string. Other messages are returned unchanged.
 */
function getProviderMessage(raw: string): string {
  try {
    const message = JSON.parse(raw)?.error?.message;
    return typeof message === "string" ? message : raw;
  } catch {
    return raw;
  }
}

/**
 * Maps low-level provider errors to user-friendly messages.
 */
function getFriendlyErrorMessage(status: number, raw: string): string {
  const msg = raw?.toLowerCase() || "";

  // Check key problems first: their provider messages also mention "token" and
  // "GenerateContent", which the keyword checks below would misread.
  if (
    status === 401 ||
    status === 403 ||
    msg.includes("api_key_invalid") ||
    msg.includes("api key not valid") ||
    msg.includes("api key expired")
  ) {
    return "Google rejected this API key or its permissions. Please check your Gemini API key in Settings.";
  }

  // Handle 404 model not found errors
  if (status === 404 || msg.includes("not found") || msg.includes("models/")) {
    return "The selected AI model is currently unavailable. Please try a different model in Settings or wait a moment.";
  }

  if (status === 502) {
    return "The AI provider returned a temporary gateway error. Please try again in a moment.";
  }

  if (
    status === 503 ||
    msg.includes("overload") ||
    msg.includes("service unavailable")
  ) {
    return "The model is currently busy. Please try again in a moment.";
  }
  if (status === 429 || /\brate\b/.test(msg) || msg.includes("quota")) {
    return "You're sending requests too quickly or have hit a quota limit. Please wait and try again.";
  }

  // Handle context length errors for long conversations
  if (msg.includes("context") || msg.includes("token") || msg.includes("length")) {
    return "The conversation is too long. Please start a new chat to continue.";
  }

  if (status === 400) {
    // Preserve specific client errors (e.g., validation) but make them friendly if generic
    if (/missing required fields/i.test(raw)) {
      return "Please provide a prompt and API key to continue.";
    }
    if (/unsupported model/i.test(raw)) {
      return "This model isn't supported. Please choose another model in Settings.";
    }
    return (
      getProviderMessage(raw) ||
      "Your request couldn't be processed. Please check your input and try again."
    );
  }
  return "The service is temporarily unavailable. Please try again later.";
}

interface ApiResponseError {
  error: string;
}

interface ApiResponseSuccess {
  optimizedPrompt: string;
  explanations: string[];
  suggestions?: string[];
}

interface ApiResponseClarify {
  questions: string[];
}

// --- Helper Functions ---

/**
 * Checks if a given model ID is a valid, supported model.
 * @param model The model ID to check.
 * @returns True if the model is supported.
 */
function isValidModel(model: string): model is ModelId {
  return (SUPPORTED_MODELS.map((m) => m.id) as readonly string[]).includes(
    model
  );
}

/**
 * A structured error class for API responses.
 */
class ApiError extends Error {
  status: number;
  friendlyMessage?: string;
  constructor(message: string, status: number, friendlyMessage?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.friendlyMessage = friendlyMessage;
  }
}

/**
 * Generates content with a retry mechanism for transient errors.
 * @param genAI - The GoogleGenAI instance.
 * @param modelId - The model ID to use for generation (without 'models/' prefix).
 * @param contents - The content to send to the model.
 * @param config - The generation configuration.
 * @param retries - Total attempts, including the initial request.
 * @param delay - The initial delay between retries.
 * @returns The generated content result.
 */
async function generateWithRetry(
  genAI: GoogleGenAI,
  modelId: string,
  contents: ContentListUnion,
  config: GenerateContentConfig,
  retries = 3,
  delay = 1000
): Promise<GenerateContentResponse> {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      // Use just the model ID without 'models/' prefix
      // The SDK will handle the path formatting internally
      return await genAI.models.generateContent({
        model: modelId,
        contents,
        config,
      });
    } catch (err: unknown) {
      const error = err as { status?: number; message?: string };
      // Do not immediately retry 429s: quota windows can exceed this route's
      // short retry budget, and another request can add pressure.
      const retriable = [500, 503];

      if (
        error?.status &&
        retriable.includes(error.status) &&
        attempt < retries
      ) {
        const backoffMs = Math.min(delay * 2 ** (attempt - 1), 8_000);
        const jitterMs = Math.floor(Math.random() * 251);
        const retryDelayMs = backoffMs + jitterMs;
        console.warn(
          `GenAI transient error (status=${error.status}). Retrying attempt ${attempt}/${retries} after ${retryDelayMs}ms.`
        );
        await new Promise((res) => setTimeout(res, retryDelayMs));
        continue;
      }
      // Re-throw as a structured ApiError
      throw new ApiError(
        error?.message || "Model generation failed.",
        error?.status || 500
      );
    }
  }
  // This should not be reached if retries > 0
  throw new ApiError("Model generation failed after multiple retries.", 500);
}

/**
 * Builds the full prompt based on whether it's an initial request or a refinement.
 * Uses Chain-of-Thought and structured reasoning for better results.
 */
function buildFullPrompt(
  prompt: string,
  previousPrompt?: string,
  refinementInstruction?: string
): string {
  if (refinementInstruction && previousPrompt) {
    return `You are an expert Prompt Engineer specializing in iterative refinement.

## TASK
Refine the CURRENT PROMPT based on USER FEEDBACK while preserving its core intent.

## INPUTS
CURRENT PROMPT:
"""
${previousPrompt}
"""

USER FEEDBACK:
"""
${refinementInstruction}
"""

## REFINEMENT PROCESS
Follow these steps:
1. ANALYZE: Identify what specific changes the user wants
2. PRESERVE: Keep elements that work well and match the original intent
3. INTEGRATE: Apply feedback naturally without disrupting flow
4. ENHANCE: Add clarity, structure, and specificity where needed

## OPTIMIZATION PRINCIPLES
- Use clear, unambiguous language
- Add structure (headers, bullet points, examples) when beneficial
- Include specific constraints, formats, or output requirements
- Define the role/persona the AI should adopt
- Specify the desired tone and style

## OUTPUT FORMAT
Respond with ONLY a JSON object:
{
  "optimizedPrompt": "The complete refined prompt with all improvements integrated",
  "explanations": [
    "Change 1: Brief explanation of what was modified and why",
    "Change 2: Brief explanation of another key improvement"
  ],
  "suggestions": [
    "Specific actionable improvement 1",
    "Specific actionable improvement 2",
    "Specific actionable improvement 3"
  ]
}

## RULES
- Output ONLY the JSON object, no markdown code blocks, no extra text
- Each suggestion must be 3-8 words, action-oriented
- Explanations should be specific and reference actual changes
- Ensure the optimized prompt is ready to use as-is

BEGIN REFINEMENT:`;
  }
  return `You are an expert Prompt Engineer specializing in transforming vague inputs into high-quality, structured prompts.

## TASK
Transform the USER INPUT into an optimized, production-ready prompt.

## USER INPUT
"""
${prompt}
"""

## OPTIMIZATION FRAMEWORK
Apply these techniques:
1. ROLE DEFINITION: Assign a specific expert persona if relevant
2. CONTEXT: Add necessary background information
3. STRUCTURE: Use formatting (headers, lists, examples) for clarity
4. CONSTRAINTS: Define boundaries, formats, and requirements
5. EXAMPLES: Include input/output examples when helpful
6. OUTPUT FORMAT: Specify exactly how the response should be formatted

## QUALITY CHECKLIST
- Is the prompt unambiguous?
- Would a non-expert understand the task?
- Are outputs measurable/verifiable?
- Is the scope appropriately defined?

## OUTPUT FORMAT
Respond with ONLY a JSON object:
{
  "optimizedPrompt": "The complete optimized prompt ready for use",
  "explanations": [
    "Improvement 1: What was added and why it helps",
    "Improvement 2: Another key enhancement made"
  ],
  "suggestions": [
    "Specific actionable addition 1",
    "Specific actionable addition 2",
    "Specific actionable addition 3"
  ]
}

## RULES
- Output ONLY the JSON object, no markdown code blocks, no extra text
- Each suggestion must be 3-8 words, action-oriented
- Explanations should reference specific techniques used
- The optimized prompt must be immediately usable

BEGIN OPTIMIZATION:`;
}

/**
 * Builds a prompt to generate concise clarifying questions for a selected suggestion.
 * Uses focused inquiry to gather only essential missing information.
 */
function buildClarifyPrompt(params: {
  prompt: string;
  previousOptimizedPrompt?: string;
  selectedSuggestion: string;
}): string {
  const { prompt, previousOptimizedPrompt, selectedSuggestion } = params;
  return `You are a Requirements Analyst identifying critical missing information.

## TASK
Generate 2-3 specific clarifying questions to implement this suggestion:
"""
${selectedSuggestion}
"""

## CONTEXT
Original Input: "${prompt}"
Current Optimized Prompt: "${previousOptimizedPrompt || "(not yet created)"}"

## QUESTION DESIGN PRINCIPLES
1. SPECIFIC: Ask about concrete details, not vague concepts
2. ANSWERABLE: Questions should have clear, short answers
3. DISTINCT: Each question targets a different aspect
4. ESSENTIAL: Only ask for information critical to implementation
5. NOVEL: Don't ask about information already provided above

## OUTPUT FORMAT
Respond with ONLY a JSON object:
{
  "questions": [
    "First specific question under 15 words?",
    "Second specific question under 15 words?",
    "Third specific question under 15 words?"
  ]
}

## RULES
- Output ONLY the JSON object, no markdown code blocks, no extra text
- Maximum 3 questions
- Each question must end with a question mark
- Focus on actionable information needed NOW

BEGIN GENERATING QUESTIONS:`;
}

/**
 * Builds a prompt to refine the optimized prompt using Q&A answers.
 * Uses surgical precision to integrate new information with minimal disruption.
 */
function buildRefineWithAnswersPrompt(params: {
  previousOptimizedPrompt?: string;
  answers: Array<{ question: string; answer: string }>;
}): string {
  const { previousOptimizedPrompt, answers } = params;
  const qa = answers
    .map((x) => `Q: ${x.question}\nA: ${x.answer}`)
    .join("\n\n");
  return `You are a Prompt Refinement Specialist integrating user feedback.

## TASK
Incorporate the USER RESPONSES into the CURRENT PROMPT with minimal, surgical changes.

## CURRENT PROMPT
"""
${previousOptimizedPrompt || "(prompt not yet created - create from scratch using answers)"}
"""

## USER RESPONSES
${qa}

## INTEGRATION PRINCIPLES
1. PRESERVE: Keep the existing structure and effective elements
2. ENHANCE: Add specificity using the provided answers
3. NATURAL: Make additions feel organic to the original flow
4. FOCUSED: Only modify sections relevant to the new information
5. COMPLETE: Ensure all user answers are reflected in the prompt

## REFINEMENT APPROACH
- If a current prompt exists: Make targeted edits only
- If creating new: Build a complete prompt incorporating all answers
- Maintain consistent tone and style
- Ensure logical flow between sections

## OUTPUT FORMAT
Respond with ONLY a JSON object:
{
  "optimizedPrompt": "The refined prompt with all information integrated",
  "explanations": [
    "Change 1: What was modified based on which answer",
    "Change 2: Another integration made"
  ],
  "suggestions": [
    "Specific next improvement 1",
    "Specific next improvement 2",
    "Specific next improvement 3"
  ]
}

## RULES
- Output ONLY the JSON object, no markdown code blocks, no extra text
- Make minimal changes while fully incorporating answers
- Explanations must reference specific Q&A pairs
- Suggestions should target potential gaps

BEGIN REFINEMENT:`;
}

/**
 * Removes markdown code fences so structured responses can be parsed reliably.
 */
function stripCodeFences(text: string): string {
  return text
    .replace(/^```json\s*/i, "")
    .replace(/^```/, "")
    .replace(/```$/, "")
    .trim();
}

/**
 * Extracts the first balanced JSON object from a response string.
 */
function extractFirstJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i += 1) {
    const char = text[i];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === "\\") {
      escaped = true;
      continue;
    }

    if (char === '"') {
      inString = !inString;
      continue;
    }

    if (inString) continue;

    if (char === "{") depth += 1;
    if (char === "}") depth -= 1;

    if (depth === 0) {
      return text.slice(start, i + 1);
    }
  }

  return null;
}

function decodeJsonStringFragment(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return JSON.parse(`"${value}"`) as string;
  } catch {
    return value
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
}

function parseStringArrayFragment(fragment: string | undefined): string[] | undefined {
  if (!fragment) return undefined;

  try {
    const parsed = JSON.parse(fragment) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return undefined;
  }
}

function normalizeSuccessResponse(parsed: unknown): ApiResponseSuccess | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const candidate = parsed as Partial<ApiResponseSuccess>;
  const optimizedPrompt =
    typeof candidate.optimizedPrompt === "string"
      ? candidate.optimizedPrompt.trim()
      : "";

  if (!optimizedPrompt) return null;

  const explanations = Array.isArray(candidate.explanations)
    ? candidate.explanations.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0
      )
    : [];

  const suggestions = Array.isArray(candidate.suggestions)
    ? candidate.suggestions.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0
      )
    : [];

  return {
    optimizedPrompt,
    explanations:
      explanations.length > 0
        ? explanations
        : ["Structured response parsed successfully."],
    suggestions: sanitizeSuggestions(suggestions),
  };
}

function tryParseStructuredJson(text: string): ApiResponseSuccess | null {
  const stripped = stripCodeFences(text);
  const extracted = extractFirstJsonObject(stripped);
  const candidates = [text, stripped, extracted].filter(
    (value, index, list): value is string => !!value && list.indexOf(value) === index
  );

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      const normalized = normalizeSuccessResponse(parsed);
      if (normalized) return normalized;
    } catch {
      // Keep trying the next parse strategy.
    }
  }

  return null;
}

function salvageSuccessResponse(text: string): ApiResponseSuccess | null {
  const stripped = stripCodeFences(text);
  const optimizedPrompt = decodeJsonStringFragment(
    // The alternatives must not overlap, or unterminated strings backtrack
    // exponentially. The lookahead rejects strings cut at an unescaped quote.
    stripped.match(
      /"optimizedPrompt"\s*:\s*"((?:\\[\s\S]|[^"\\])*)"(?=\s*(?:[,}]|$))/
    )?.[1]
  )?.trim();

  if (!optimizedPrompt) return null;

  const explanations =
    parseStringArrayFragment(
      stripped.match(/"explanations"\s*:\s*(\[[\s\S]*?\])/)?.[1]
    ) ?? ["Recovered optimized prompt from a malformed structured response."];

  const suggestions = sanitizeSuggestions(
    parseStringArrayFragment(
      stripped.match(/"suggestions"\s*:\s*(\[[\s\S]*?\])/ )?.[1]
    )
  );

  return {
    optimizedPrompt,
    explanations,
    suggestions,
  };
}

function normalizeFallbackText(text: string): string {
  return stripCodeFences(text)
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .trim();
}

function parseClarifyResponse(text: string | undefined): ApiResponseClarify {
  if (!text) return { questions: [] };

  const stripped = stripCodeFences(text);
  const extracted = extractFirstJsonObject(stripped);
  const candidates = [text, stripped, extracted].filter(
    (value, index, list): value is string => !!value && list.indexOf(value) === index
  );

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Partial<ApiResponseClarify>;
      if (Array.isArray(parsed.questions)) {
        return {
          questions: parsed.questions.filter(
            (item): item is string => typeof item === "string" && item.trim().length > 0
          ),
        };
      }
    } catch {
      // Keep trying the next parse strategy.
    }
  }

  const recovered = parseStringArrayFragment(
    stripped.match(/"questions"\s*:\s*(\[[\s\S]*?\])/)?.[1]
  );

  return { questions: recovered ?? [] };
}

/** Detects structured model output with an invalid optimized prompt. */
function hasInvalidStructuredOptimizedPrompt(text: string): boolean {
  const stripped = stripCodeFences(text);
  const extracted = extractFirstJsonObject(stripped);
  const candidates = [text, stripped, extracted].filter(
    (value, index, list): value is string =>
      !!value && list.indexOf(value) === index
  );

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      if (!("optimizedPrompt" in parsed)) continue;
      const optimizedPrompt = (parsed as { optimizedPrompt?: unknown })
        .optimizedPrompt;
      if (typeof optimizedPrompt !== "string" || !optimizedPrompt.trim()) {
        return true;
      }
    } catch {
      // Ignore non-JSON candidates; parseResponse handles its fallback formats.
    }
  }

  return false;
}

/**
 * Parses the model's text response, attempting to extract a valid JSON object.
 * It handles wrapped markdown, mixed prose, and partially malformed JSON.
 */
function parseResponse(text: string | undefined): ApiResponseSuccess {
  if (!text) {
    return {
      optimizedPrompt: "",
      explanations: ["No response text provided."],
    };
  }

  const parsed = tryParseStructuredJson(text);
  if (parsed) return parsed;

  const salvaged = salvageSuccessResponse(text);
  if (salvaged) return salvaged;

  // A JSON fragment is not a usable prompt; the route reports it as incomplete.
  // Leading prose and a different first key still leave a fragment, not a prompt.
  if (
    /^[^{]*\{\s*"(?:optimizedPrompt|explanations|suggestions)"/.test(
      stripCodeFences(text)
    )
  ) {
    return { optimizedPrompt: "", explanations: [] };
  }

  return {
    optimizedPrompt: normalizeFallbackText(text),
    explanations: ["Unable to parse structured response cleanly; normalized raw output."],
    suggestions: [],
  };
}

// --- API Route Handler ---

/**
 * Runs a prompt optimization, clarification, or refinement request.
 */
export async function POST(
  req: NextRequest
): Promise<
  NextResponse<ApiResponseSuccess | ApiResponseError | ApiResponseClarify>
> {
  try {
    const body: ApiRequestBody | null = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      throw new ApiError("The request body must be a JSON object.", 400);
    }
    const {
      prompt,
      model = getDefaultModelId(),
      apiKey,
      previousPrompt,
      refinementInstruction,
      task = "optimize",
      selectedSuggestion,
      previousOptimizedPrompt,
      answers,
    } = body;

    const textFields = [
      prompt,
      model,
      apiKey,
      previousPrompt,
      refinementInstruction,
      selectedSuggestion,
      previousOptimizedPrompt,
    ];
    if (textFields.some((value) => value != null && typeof value !== "string")) {
      throw new ApiError("Request text fields must be strings.", 400);
    }
    if (
      answers != null &&
      (!Array.isArray(answers) ||
        answers.some(
          (item) =>
            typeof item?.question !== "string" ||
            typeof item?.answer !== "string"
        ))
    ) {
      throw new ApiError("'answers' must be a list of question and answer pairs.", 400);
    }

    // Basic required fields
    if (!model || !apiKey) {
      throw new ApiError("Missing required fields: model or apiKey", 400);
    }

    // Task-specific validation
    if (task === "clarify") {
      if (!selectedSuggestion) {
        throw new ApiError(
          "Missing required parameter: 'selectedSuggestion' is required for the clarify task. Please provide a suggestion to clarify.",
          400
        );
      }
      if (!prompt) {
        throw new ApiError(
          "Missing required parameter: 'prompt' is required for the clarify task. Please provide the latest user input as 'prompt'.",
          400
        );
      }
    } else if (task === "refine") {
      if (!answers || answers.length === 0) {
        throw new ApiError("Missing answers for refine task.", 400);
      }
      // No prompt/previousPrompt required for refine; it uses previousOptimizedPrompt + answers
    } else {
      // optimize default
      const hasInitialPrompt = !!prompt;
      const hasRefinementPair = !!previousPrompt && !!refinementInstruction;
      if (!hasInitialPrompt && !hasRefinementPair) {
        throw new ApiError(
          "Missing required fields: provide 'prompt' OR 'previousPrompt' with 'refinementInstruction'",
          400
        );
      }
    }

    const resolvedModel = model.trim();
    if (!isValidModel(resolvedModel)) {
      throw new ApiError(
        `Unsupported model. Please use one of: ${SUPPORTED_MODELS.map(
          (m) => m.id
        ).join(", ")}`,
        400
      );
    }

    // Avoid SDK retryOptions here: they wrap the final provider error and lose
    // its HTTP status. The route owns the bounded retry policy below.
    const genAI = new GoogleGenAI({ apiKey });
    const supportsSchema = /^gemini-3\./.test(resolvedModel);

    let contents: ContentListUnion;
    if (task === "clarify") {
      if (!selectedSuggestion) {
        throw new ApiError(
          "Missing selectedSuggestion for clarify task.",
          400
        );
      }
      contents = buildClarifyPrompt({
        prompt: prompt || "",
        previousOptimizedPrompt,
        selectedSuggestion,
      });
    } else if (task === "refine") {
      if (!answers || answers.length === 0) {
        throw new ApiError("Missing answers for refine task.", 400);
      }
      contents = buildRefineWithAnswersPrompt({
        previousOptimizedPrompt,
        answers,
      });
    } else {
      const fullPrompt = buildFullPrompt(
        prompt || "",
        previousPrompt,
        refinementInstruction
      );
      contents = fullPrompt;
    }

    const config: GenerateContentConfig = {
      // Default to JSON output
      responseMimeType: "application/json",
      // Reliability tuning - optimized for lower token usage
      temperature: 0.3,
      topP: 0.9,
      topK: 32,
      // Keep Gemini 3 reasoning bounded while reserving room for final output.
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      // Thinking tokens are included in maxOutputTokens; leave ample room for
      // the optimized prompt and explanations (and fewer tokens for questions).
      maxOutputTokens: task === "clarify" ? 4_096 : 8_192,
    };

    if (supportsSchema) {
      if (task === "clarify") {
        config.responseSchema = {
          type: "object",
          properties: {
            questions: {
              type: "array",
              items: { type: "string" },
              maxItems: 4, // Limit questions to reduce token usage
            },
          },
          required: ["questions"],
        } as SchemaUnion;
      } else {
        config.responseSchema = {
          type: "object",
          properties: {
            optimizedPrompt: { type: "string" },
            explanations: {
              type: "array",
              items: { type: "string" },
              maxItems: 5, // Limit explanations
            },
            suggestions: {
              type: "array",
              items: { type: "string" },
              maxItems: 3, // Limit suggestions
            },
          },
          required: ["optimizedPrompt", "explanations"],
        } as SchemaUnion;
      }
    }

    const result = await generateWithRetry(
      genAI,
      resolvedModel,
      contents,
      config
    );

    if (result.candidates?.[0]?.finishReason === FinishReason.MAX_TOKENS) {
      throw new ApiError(
        "Model response reached the output token limit.",
        502,
        "The model returned an incomplete response. Please try again or shorten your prompt."
      );
    }

    const responseText =
      typeof result.text === "string" ? result.text.trim() : "";
    if (!responseText) {
      throw new ApiError(
        "Model returned an empty response.",
        502,
        "The model returned an incomplete response. Please try again or shorten your prompt."
      );
    }

    if (task === "clarify") {
      const parsed = parseClarifyResponse(responseText);
      if (parsed.questions.length > 0) {
        return NextResponse.json({ questions: parsed.questions.slice(0, 4) });
      }

      // Fallback to generic questions
      return NextResponse.json({
        questions: [
          "What specific outcome do you want?",
          "What measurable benefits should be highlighted?",
        ],
      });
    }

    if (hasInvalidStructuredOptimizedPrompt(responseText)) {
      throw new ApiError(
        "Model returned an invalid optimized prompt.",
        502,
        "The model returned an incomplete response. Please try again or shorten your prompt."
      );
    }

    const parsedData = parseResponse(responseText);
    if (!parsedData.optimizedPrompt.trim()) {
      throw new ApiError(
        "Model returned an empty optimized prompt.",
        502,
        "The model returned an incomplete response. Please try again or shorten your prompt."
      );
    }

    return NextResponse.json({
      ...parsedData,
      suggestions: sanitizeSuggestions(parsedData.suggestions),
    });
  } catch (error: unknown) {
    console.error("Error in GenAI API route:", error);
    const apiError =
      error instanceof ApiError
        ? error
        : new ApiError("An unexpected error occurred.", 500);

    const friendly =
      apiError.friendlyMessage ??
      getFriendlyErrorMessage(apiError.status, apiError.message);
    return NextResponse.json({ error: friendly }, { status: apiError.status });
  }
}
