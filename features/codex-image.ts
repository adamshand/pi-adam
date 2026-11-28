// Image request/stream handling adapted from pi-codex-image-tool (MIT),
// https://github.com/ross-jill-ws/pi-codex-image-tool

import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Parse } from "typebox/value";
import {
	collectCompletedImageBase64,
	detectImageMimeType,
	extractResponseId,
	extractImageGenerationError,
	type JsonValue,
	JsonValueSchema,
	parseSseDataBlocks,
	resolveResponsesUrl,
	stripDataUrl,
} from "./codex-image-utils.ts";
import { sanitizeDiagnosticError } from "./diagnostics.ts";

const TOOL_NAME = "codex_image";
const CODEX_PROVIDER = "openai-codex";
const CODEX_API = "openai-codex-responses";
const IMAGE_GENERATION_TOOL_TYPE = "image_generation";
const IMAGE_MODEL = "gpt-image-2";
const IMAGE_SIZES = ["1024x1024", "1024x1536", "1536x1024"] as const;
const DEFAULT_TARGET_PATH = "/tmp/pi-codex-image-tool";
const JWT_CLAIM_PATH = "https://api.openai.com/auth";

const JwtClaimsSchema = Type.Object({
	[JWT_CLAIM_PATH]: Type.Optional(Type.Object({
		chatgpt_account_id: Type.Optional(Type.String()),
	})),
});

const GenerateImageParams = Type.Object({
	prompt: Type.String({ description: "Detailed prompt describing the image to generate." }),
	preview: Type.Optional(Type.Boolean({ description: "Attach the generated image to a direct tool result for inspection. Default false; Codemode returns metadata only. Read outputPath separately to inspect without regenerating." })),
	size: Type.Enum(IMAGE_SIZES, {
		type: "string",
		description: "Output image size.",
		default: "1024x1024",
	}),
	"target-path": Type.String({
		description: "Directory where the generated image should be saved. Relative paths use the current working directory.",
		default: DEFAULT_TARGET_PATH,
	}),
});

export type GenerateImageParamsType = Static<typeof GenerateImageParams>;
type ImageSaveContext = Pick<ExtensionContext, "cwd">;

const GenerateImageOutputSchema = Type.Object({
	model: Type.String(),
	imageModel: Type.Literal(IMAGE_MODEL),
	size: Type.Enum(IMAGE_SIZES, { type: "string" }),
	targetPath: Type.String(),
	outputPath: Type.String(),
	mimeType: Type.String(),
	responseId: Type.Optional(Type.String()),
});
type GenerateImageDetails = Static<typeof GenerateImageOutputSchema>;

type SavedImage = {
	outputPath: string;
	mimeType: string;
	base64: string;
};

export function formatImageGenerationError(status: number, responseBody: string): string {
	return `Image generation failed (${status}): ${sanitizeDiagnosticError(responseBody, 300)}`;
}

export function isCodexImageModel(model: Model<Api> | undefined): model is Model<"openai-codex-responses"> {
	return model?.provider === CODEX_PROVIDER
		&& model.api === CODEX_API;
}

function hasHeader(headers: Headers, name: string): boolean {
	for (const key of headers.keys()) {
		if (key.toLowerCase() === name.toLowerCase()) return true;
	}
	return false;
}

function extractChatGptAccountId(token: string): string | undefined {
	try {
		const payload = token.split(".")[1];
		if (!payload) return undefined;
		const decoded = Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
		const claims = Parse(JwtClaimsSchema, JSON.parse(decoded));
		return claims[JWT_CLAIM_PATH]?.chatgpt_account_id;
	} catch {
		return undefined;
	}
}

export async function buildHeaders(ctx: ExtensionContext, model: Model<Api>): Promise<Headers> {
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth.ok) throw new Error(sanitizeDiagnosticError(auth.error));

	const headers = new Headers();
	for (const [name, value] of Object.entries(auth.headers ?? {})) {
		if (value === null) headers.delete(name);
		else headers.set(name, value);
	}
	headers.set("content-type", "application/json");
	headers.set("accept", "text/event-stream, application/json");
	if (auth.apiKey && !hasHeader(headers, "authorization")) {
		headers.set("authorization", `Bearer ${auth.apiKey}`);
	}
	headers.set("OpenAI-Beta", "responses=experimental");
	headers.set("originator", "pi");
	if (auth.apiKey && !hasHeader(headers, "chatgpt-account-id")) {
		const accountId = extractChatGptAccountId(auth.apiKey);
		if (accountId) headers.set("chatgpt-account-id", accountId);
	}
	return headers;
}

export function buildRequestBody(model: Model<Api>, params: GenerateImageParamsType) {
	return {
		model: model.id,
		store: false,
		stream: true,
		instructions: "You are a helpful assistant.",
		input: [{
			role: "user",
			content: [{ type: "input_text", text: params.prompt }],
		}],
		text: { verbosity: "medium" },
		tools: [{ type: IMAGE_GENERATION_TOOL_TYPE, model: IMAGE_MODEL, size: params.size }],
		tool_choice: { type: IMAGE_GENERATION_TOOL_TYPE },
		parallel_tool_calls: true,
	};
}

function resolveTargetPath(ctx: ImageSaveContext, params: GenerateImageParamsType): string {
	const targetPath = params["target-path"] || DEFAULT_TARGET_PATH;
	return isAbsolute(targetPath) ? targetPath : resolve(ctx.cwd, targetPath);
}

async function saveImageToTarget(ctx: ImageSaveContext, base64: string, params: GenerateImageParamsType): Promise<SavedImage> {
	const cleanBase64 = stripDataUrl(base64);
	const { mimeType, extension } = detectImageMimeType(cleanBase64);
	const targetPath = resolveTargetPath(ctx, params);
	const outputPath = join(targetPath, `image_${Date.now()}_${params.size.replace("x", "-")}.${extension}`);
	await mkdir(targetPath, { recursive: true });
	await writeFile(outputPath, Buffer.from(cleanBase64, "base64"));
	return { outputPath, mimeType, base64: cleanBase64 };
}

export async function readImageResponseAndSave(
	response: Response,
	ctx: ImageSaveContext,
	params: GenerateImageParamsType,
	onSaved?: (saved: SavedImage) => void,
): Promise<{ payload: JsonValue; saved: SavedImage }> {
	const saveFirst = async (payload: JsonValue, label: string) => {
		const error = extractImageGenerationError(payload);
		if (error) throw new Error(`Image generation failed: ${sanitizeDiagnosticError(error)}`);
		const imageBase64 = collectCompletedImageBase64(payload)[0];
		if (!imageBase64) throw new Error(`${label} did not contain a completed image generation result.`);
		const saved = await saveImageToTarget(ctx, imageBase64, params);
		onSaved?.(saved);
		return saved;
	};

	if (!response.body) {
		const text = await response.text();
		const payload = /^\s*(?:event:|data:)/.test(text)
			? parseSseDataBlocks(text)
			: Parse(JsonValueSchema, JSON.parse(text));
		return { payload, saved: await saveFirst(payload, "Image generation response") };
	}

	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const events: JsonValue[] = [];
	let buffer = "";
	let fullText = "";
	let saved: SavedImage | undefined;

	const processChunk = async (chunk: string) => {
		fullText += chunk;
		buffer += chunk;
		const blocks = buffer.split(/\r?\n\r?\n+/);
		buffer = blocks.pop() ?? "";
		for (const block of blocks) {
			for (const event of parseSseDataBlocks(block)) {
				events.push(event);
				if (saved) continue;
				const imageBase64 = collectCompletedImageBase64(event)[0];
				if (imageBase64) {
					saved = await saveImageToTarget(ctx, imageBase64, params);
					onSaved?.(saved);
				}
			}
		}
	};

	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		await processChunk(decoder.decode(value, { stream: true }));
	}
	await processChunk(decoder.decode());
	if (buffer.trim()) await processChunk("\n\n");

	if (events.length === 0) {
		let payload: JsonValue;
		try {
			payload = Parse(JsonValueSchema, JSON.parse(fullText));
		} catch {
			throw new Error(`Expected JSON or SSE image response: ${sanitizeDiagnosticError(fullText, 300)}`);
		}
		return { payload, saved: await saveFirst(payload, "Image generation response") };
	}
	const error = extractImageGenerationError(events);
	if (error) throw new Error(`Image generation failed: ${sanitizeDiagnosticError(error)}`);
	if (!saved) saved = await saveFirst(events, "Image generation stream");
	return { payload: events, saved };
}

export function registerCodexImageFeature(pi: ExtensionAPI): void {
	pi.registerTool<typeof GenerateImageParams, GenerateImageDetails>({
		name: TOOL_NAME,
		label: "Generate Image",
		description: `Generate an image through the current Codex model's native ${IMAGE_GENERATION_TOOL_TYPE} tool using ${IMAGE_MODEL}.`,
		promptSnippet: `Generate images with ${IMAGE_MODEL} through the current OpenAI Codex model.`,
		promptGuidelines: [
			"Use codex_image when the user asks to create, draw, generate, or render an image.",
			"Pass codex_image a detailed prompt, choose the requested size, and set target-path when the user specifies a save folder.",
			"Images are saved artifacts by default. Inspect selected outputPath files with read rather than regenerating; use preview only when a direct call needs the image in context.",
			"In Codemode, filter intermediate results before printing them; preserve errors and artifact paths. Do not print or store image base64.",
		],
		parameters: GenerateImageParams,
		outputSchema: GenerateImageOutputSchema,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const model = ctx.model;
			if (!isCodexImageModel(model)) {
				throw new Error(`${TOOL_NAME} requires a model from ${CODEX_PROVIDER} using ${CODEX_API}.`);
			}
			const targetPath = resolveTargetPath(ctx, params);
			const details = (outputPath = "", mimeType = "image/png"): GenerateImageDetails => ({
				model: `${model.provider}/${model.id}`,
				imageModel: IMAGE_MODEL,
				size: params.size,
				targetPath,
				outputPath,
				mimeType,
			});
			onUpdate?.({
				content: [{ type: "text", text: `Requesting ${params.size} image from ${IMAGE_MODEL}...` }],
				details: details(),
			});

			const response = await fetch(resolveResponsesUrl(model), {
				method: "POST",
				headers: await buildHeaders(ctx, model),
				body: JSON.stringify(buildRequestBody(model, params)),
				signal,
			});
			if (!response.ok) {
				throw new Error(formatImageGenerationError(response.status, await response.text()));
			}

			const { payload, saved } = await readImageResponseAndSave(response, ctx, params, (image) => {
				onUpdate?.({
					content: [{ type: "text", text: `Image data received and saved to ${image.outputPath}` }],
					details: details(image.outputPath, image.mimeType),
				});
			});
			const metadata: GenerateImageDetails = details(saved.outputPath, saved.mimeType);
			const responseId = extractResponseId(payload);
			if (responseId) metadata.responseId = responseId;
			return {
				content: [
					{ type: "text" as const, text: `Generated image saved to ${saved.outputPath}` },
					...(params.preview ? [{ type: "image" as const, data: saved.base64, mimeType: saved.mimeType }] : []),
				],
				details: metadata,
				structuredContent: metadata,
			};
		},
	});

	const syncActiveTool = (model: Model<Api> | undefined) => {
		const activeTools = pi.getActiveTools();
		const hasTool = activeTools.includes(TOOL_NAME);
		const shouldHaveTool = isCodexImageModel(model);
		if (shouldHaveTool && !hasTool) pi.setActiveTools([...activeTools, TOOL_NAME]);
		if (!shouldHaveTool && hasTool) pi.setActiveTools(activeTools.filter((name) => name !== TOOL_NAME));
	};

	pi.on("session_start", (_event, ctx) => syncActiveTool(ctx.model));
	pi.on("model_select", (event) => syncActiveTool(event.model));
}
