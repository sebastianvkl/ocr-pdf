import { readFile } from "node:fs/promises";

import { env } from "./env";
import {
  ModelChoice,
  type OcrLayoutPayload,
  type OcrPageResult,
} from "./types";

const FALLBACK_OLMOCR_MODEL = "allenai/olmOCR-2-7B-1025";

const resolveModel = (envKey: string, fallback: string): string => {
  const value = process.env[envKey];
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return fallback;
};

const MODEL_MAP: Record<ModelChoice, string> = {
  olmocr: resolveModel("OLMOCR_MODEL", FALLBACK_OLMOCR_MODEL),
};

const MARKDOWN_FALLBACK_INSTRUCTION =
  "Extract the textual content of this page in clean Markdown. Preserve headings, paragraphs, bullet lists, tables, figures, and math as much as possible. Do NOT summarize or omit content.";
const LAYOUT_JSON_INSTRUCTION = `
You are an expert document analyst. Produce a JSON object describing the page layout with this schema:
{
  "segments": [
    {
      "type": "text" | "figure" | "table" | "equation" | "separator" | "other",
      "bbox": [left, top, right, bottom],  // floats normalized 0-1 relative to page width/height
      "markdown": "clean markdown content for this block",
      "caption": "optional caption text for non-text blocks",
      "confidence": 0-1 (optional)
    }
  ],
  "markdown": "full-page markdown reconstruction",
  "meta": {
    "page_width_px": number (optional),
    "page_height_px": number (optional)
  }
}

Rules:
- bbox coordinates MUST be normalized floats where 0 <= value <= 1 and left < right, top < bottom.
- Return segments in top-to-bottom reading order.
- Always include the full-page markdown string.
- If you cannot follow the schema perfectly, still return the closest valid JSON (no commentary).
- Output ONLY JSON.
`.trim();

const MAX_RETRIES = 3;
const INITIAL_BACKOFF_MS = 1_000;
/**
 * Cap completion tokens so we stay comfortably inside the 16k window.
 * A full OCR page rarely exceeds 2k tokens, so this is a safe upper bound.
 */
const MAX_COMPLETION_TOKENS = 2_048;

export const getModelName = (choice: ModelChoice): string => MODEL_MAP[choice];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const buildRequestBody = (imageBase64: string, model: string) => ({
  model,
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: MARKDOWN_FALLBACK_INSTRUCTION },
        { type: "text", text: LAYOUT_JSON_INSTRUCTION },
        {
          type: "image_url",
          image_url: {
            url: `data:image/png;base64,${imageBase64}`,
          },
        },
      ],
    },
  ],
  temperature: 0,
  max_tokens: MAX_COMPLETION_TOKENS,
  response_format: { type: "json_object" },
});

const parseResponseContent = async (response: Response) => {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

const sanitizeMarkdown = (value: unknown, fallback: string): string => {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : fallback;
};

const tryParseJson = (raw: string): OcrLayoutPayload | undefined => {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object") {
      return parsed as OcrLayoutPayload;
    }
  } catch {
    // swallow parse error; caller will fall back to markdown.
  }
  return undefined;
};

export const ocrPageWithImage = async (
  imagePath: string,
  modelChoice: ModelChoice,
): Promise<OcrPageResult> => {
  const imageBuffer = await readFile(imagePath);
  const imageBase64 = imageBuffer.toString("base64");
  const model = getModelName(modelChoice);
  const url = `${env.deepinfraBaseUrl}/chat/completions`;

  let attempt = 0;
  let backoff = INITIAL_BACKOFF_MS;
  let lastError: unknown;

  while (attempt < MAX_RETRIES) {
    attempt += 1;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.deepinfraApiKey}`,
        },
        body: JSON.stringify(buildRequestBody(imageBase64, model)),
      });

      if (!response.ok) {
        const payload = await parseResponseContent(response);
        throw new Error(
          `OCR API responded with ${response.status}: ${JSON.stringify(
            payload,
          )}`,
        );
      }

      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };

      const content = data.choices?.[0]?.message?.content;
      if (!content) {
        throw new Error("OCR API response did not include any content.");
      }

      const trimmedContent = content.trim();
      const layoutPayload = tryParseJson(trimmedContent);
      const markdown = sanitizeMarkdown(
        layoutPayload?.markdown,
        trimmedContent,
      );

      return {
        rawResponse: trimmedContent,
        layoutPayload,
        markdown,
      };
    } catch (error) {
      lastError = error;
      if (attempt >= MAX_RETRIES) {
        break;
      }
      await sleep(backoff);
      backoff *= 2;
    }
  }

  throw new Error(
    `Failed to OCR image ${imagePath} after ${MAX_RETRIES} attempts: ${String(
      lastError,
    )}`,
  );
};

export type { OcrPageResult, OcrLayoutPayload } from "./types";



