#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { extname, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { access, readFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";

const SERVER_NAME = "llm-vision-mcp";
const SERVER_VERSION = "0.1.0";

const STEPFUN_API_MODE = parseApiMode(env("STEPFUN_API_MODE", env("STEPFUN_USE_STEP_PLAN") === "true" ? "step_plan" : "standard"));
const STEPFUN_BASE_URL = env("STEPFUN_BASE_URL", defaultBaseUrl(STEPFUN_API_MODE)).replace(/\/$/, "");
const STEPFUN_VISION_MODEL = env("STEPFUN_VISION_MODEL", defaultVisionModel(STEPFUN_API_MODE));
const STEPFUN_DEFAULT_DETAIL = parseDetail(env("STEPFUN_DEFAULT_DETAIL", "high"));
const STEPFUN_TIMEOUT_MS = Number(env("STEPFUN_TIMEOUT_MS", "120000"));

const DetailSchema = z.enum(["low", "high"]);
const ApiModeSchema = z.enum(["standard", "step_plan"]);

const BaseImageInputSchema = {
  image: z
    .string()
    .min(1)
    .describe("Image source. Supports local file path, http(s) URL, or data:image/...;base64,... Data URL."),
  question: z
    .string()
    .optional()
    .describe("Optional user question or task for this image. If omitted, the tool uses its scenario-specific default task."),
  detail: DetailSchema.optional().describe("StepFun vision detail level. Use high for OCR, screenshots, UI, diagrams, and charts."),
  model: z.string().optional().describe("Optional StepFun vision model override."),
  max_tokens: z.number().int().positive().max(8192).optional().describe("Optional maximum output tokens.")
};

const UiDiffInputSchema = {
  expected_image: z
    .string()
    .min(1)
    .describe("Expected/reference image source. Supports local file path, http(s) URL, or data:image/...;base64,... Data URL."),
  actual_image: z
    .string()
    .min(1)
    .describe("Actual/current image source. Supports local file path, http(s) URL, or data:image/...;base64,... Data URL."),
  question: z.string().optional().describe("Optional focus area, acceptance criteria, or bug report context."),
  detail: DetailSchema.optional().describe("StepFun vision detail level. high is recommended for visual regression checks."),
  model: z.string().optional().describe("Optional StepFun vision model override."),
  max_tokens: z.number().int().positive().max(8192).optional().describe("Optional maximum output tokens.")
};

type BaseImageInput = z.infer<z.ZodObject<typeof BaseImageInputSchema>>;
type UiDiffInput = z.infer<z.ZodObject<typeof UiDiffInputSchema>>;
type Detail = z.infer<typeof DetailSchema>;
type ApiMode = z.infer<typeof ApiModeSchema>;

type VisionContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: Detail } };

type ChatCompletionResponse = {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
  usage?: Record<string, unknown>;
};

const tools = [
  {
    name: "analyze_image",
    title: "Analyze Image",
    description: "General-purpose image understanding for photos, screenshots, documents, objects, scenes, and visual questions.",
    defaultQuestion: "Analyze this image carefully. Describe the important visual information and answer the user's question if provided.",
    systemPrompt:
      "You are a precise vision analyst. Focus on observable visual evidence. If something is uncertain, say so instead of guessing."
  },
  {
    name: "extract_text_from_image",
    title: "Extract Text From Image",
    description: "OCR for screenshots, documents, terminal output, logs, code snippets, forms, and UI text.",
    defaultQuestion:
      "Extract all readable text from this image. Preserve line breaks, code formatting, table structure, labels, error messages, and important symbols as much as possible.",
    systemPrompt:
      "You are an OCR specialist. Return faithful extracted text first. Add a short note only when text is ambiguous or partially unreadable."
  },
  {
    name: "diagnose_error_screenshot",
    title: "Diagnose Error Screenshot",
    description: "Analyze error screenshots, stack traces, console output, IDE errors, terminal failures, and crash dialogs.",
    defaultQuestion:
      "Diagnose the error shown in this screenshot. Extract the key error text, identify the likely root cause, and provide concrete next debugging or fix steps.",
    systemPrompt:
      "You are a senior debugging assistant. Ground the diagnosis in visible error text and UI context. Separate confirmed facts from hypotheses."
  },
  {
    name: "understand_technical_diagram",
    title: "Understand Technical Diagram",
    description: "Explain architecture diagrams, flowcharts, UML, sequence diagrams, ER diagrams, network diagrams, and system maps.",
    defaultQuestion:
      "Explain this technical diagram. Identify components, relationships, data/control flow, assumptions, and any risks or unclear parts.",
    systemPrompt:
      "You are a software architecture analyst. Convert the diagram into clear textual structure and call out ambiguous or missing links."
  },
  {
    name: "analyze_data_visualization",
    title: "Analyze Data Visualization",
    description: "Interpret charts, graphs, tables, dashboards, metrics screenshots, and data visualizations.",
    defaultQuestion:
      "Analyze this data visualization. Extract axes, labels, legends, values, trends, anomalies, and the most important takeaways.",
    systemPrompt:
      "You are a data visualization analyst. Be careful with numbers. If exact values are hard to read, give ranges and explain uncertainty."
  },
  {
    name: "ui_to_artifact",
    title: "UI To Artifact",
    description: "Convert UI screenshots into implementation notes, layout structure, design specs, or recreation prompts.",
    defaultQuestion:
      "Analyze this UI screenshot and produce a concise implementation-ready artifact: layout hierarchy, components, typography, spacing, colors, states, and notable interaction hints.",
    systemPrompt:
      "You are a product UI implementation analyst. Describe the interface in practical engineering terms without inventing hidden behavior."
  }
] as const;

const server = new McpServer({
  name: SERVER_NAME,
  version: SERVER_VERSION
});

for (const tool of tools) {
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      inputSchema: BaseImageInputSchema
    },
    async (input: BaseImageInput) => {
      const result = await analyzeSingleImage(input, tool.systemPrompt, tool.defaultQuestion);
      return textResult(result);
    }
  );
}

server.registerTool(
  "ui_diff_check",
  {
    title: "UI Diff Check",
    description:
      "Compare expected and actual UI screenshots for visual regression, missing elements, layout differences, typography, color, spacing, and priority.",
    inputSchema: UiDiffInputSchema
  },
  async (input: UiDiffInput) => {
    const result = await analyzeUiDiff(input);
    return textResult(result);
  }
);

async function analyzeSingleImage(
  input: BaseImageInput,
  systemPrompt: string,
  defaultQuestion: string
): Promise<string> {
  const imageUrl = await normalizeImageSource(input.image);
  const detail = input.detail ?? STEPFUN_DEFAULT_DETAIL;
  const question = input.question?.trim() || defaultQuestion;

  return createVisionCompletion({
    model: input.model ?? STEPFUN_VISION_MODEL,
    maxTokens: input.max_tokens,
    systemPrompt,
    content: [
      { type: "image_url", image_url: { url: imageUrl, detail } },
      { type: "text", text: question }
    ]
  });
}

async function analyzeUiDiff(input: UiDiffInput): Promise<string> {
  const expectedUrl = await normalizeImageSource(input.expected_image);
  const actualUrl = await normalizeImageSource(input.actual_image);
  const detail = input.detail ?? STEPFUN_DEFAULT_DETAIL;
  const focus = input.question?.trim()
    ? `\n\nUser focus or acceptance criteria:\n${input.question.trim()}`
    : "";

  return createVisionCompletion({
    model: input.model ?? STEPFUN_VISION_MODEL,
    maxTokens: input.max_tokens,
    systemPrompt:
      "You are a meticulous UI visual regression reviewer. Compare screenshots based only on visible evidence. Prioritize differences by user impact.",
    content: [
      { type: "text", text: "Expected/reference screenshot:" },
      { type: "image_url", image_url: { url: expectedUrl, detail } },
      { type: "text", text: "Actual/current screenshot:" },
      { type: "image_url", image_url: { url: actualUrl, detail } },
      {
        type: "text",
        text:
          "Compare the expected and actual UI screenshots. Report missing elements, layout shifts, typography differences, color differences, spacing differences, clipping/overlap, and likely severity. Return concise actionable findings." +
          focus
      }
    ]
  });
}

async function createVisionCompletion(args: {
  model: string;
  systemPrompt: string;
  content: VisionContentPart[];
  maxTokens?: number;
}): Promise<string> {
  const apiKey = env("STEPFUN_API_KEY");
  if (!apiKey) {
    throw new Error("Missing STEPFUN_API_KEY. Set it in the MCP server environment.");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), STEPFUN_TIMEOUT_MS);

  try {
    const response = await fetch(`${STEPFUN_BASE_URL}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: args.model,
        messages: [
          { role: "system", content: args.systemPrompt },
          { role: "user", content: args.content }
        ],
        ...(args.maxTokens ? { max_tokens: args.maxTokens } : {})
      })
    });

    const raw = await response.text();
    if (!response.ok) {
      throw new Error(`StepFun API error ${response.status}: ${truncate(raw, 2000)}`);
    }

    const json = JSON.parse(raw) as ChatCompletionResponse;
    const content = json.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error(`StepFun API returned no assistant content: ${truncate(raw, 2000)}`);
    }

    const usage = json.usage ? `\n\nUsage:\n${JSON.stringify(json.usage)}` : "";
    return `${content}${usage}`;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new Error(`StepFun API request timed out after ${STEPFUN_TIMEOUT_MS}ms.`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function normalizeImageSource(source: string): Promise<string> {
  const value = source.trim();
  if (value.startsWith("data:image/")) {
    return value;
  }
  if (value.startsWith("http://") || value.startsWith("https://")) {
    return value;
  }
  if (value.startsWith("file://")) {
    return fileToDataUrl(fileURLToPath(value));
  }
  return fileToDataUrl(value);
}

async function fileToDataUrl(path: string): Promise<string> {
  const absolutePath = resolve(expandHome(path));
  try {
    await access(absolutePath, fsConstants.R_OK);
  } catch {
    throw new Error(`Image file not found: ${absolutePath}`);
  }

  const mimeType = mimeTypeFromPath(absolutePath);
  if (!isSupportedImageMimeType(mimeType)) {
    throw new Error(
      `Unsupported image type "${mimeType}" for ${absolutePath}. Supported types: image/jpeg, image/png, image/webp, image/gif.`
    );
  }

  const bytes = await readFile(absolutePath);
  return `data:${mimeType};base64,${bytes.toString("base64")}`;
}

function expandHome(path: string): string {
  if (path === "~") {
    return homedir();
  }
  if (path.startsWith("~/")) {
    return `${homedir()}${path.slice(1)}`;
  }
  return path;
}

function mimeTypeFromPath(path: string): string {
  switch (extname(path).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    default:
      return "application/octet-stream";
  }
}

function isSupportedImageMimeType(mimeType: string): boolean {
  return ["image/jpeg", "image/png", "image/webp", "image/gif"].includes(mimeType);
}

function textResult(text: string) {
  return {
    content: [
      {
        type: "text" as const,
        text
      }
    ]
  };
}

function env(name: string, fallback = ""): string {
  return process.env[name] ?? fallback;
}

function parseDetail(value: string): Detail {
  return value === "low" ? "low" : "high";
}

function parseApiMode(value: string): ApiMode {
  return value === "step_plan" ? "step_plan" : "standard";
}

function defaultBaseUrl(mode: ApiMode): string {
  return mode === "step_plan" ? "https://api.stepfun.com/step_plan/v1" : "https://api.stepfun.com/v1";
}

function defaultVisionModel(mode: ApiMode): string {
  return mode === "step_plan" ? "step-3.7-flash" : "step-1o-turbo-vision";
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}...`;
}

const transport = new StdioServerTransport();
await server.connect(transport);
