/**
 * dsh-haryai: HaryAI's video and image models as DeepSeek Harness tools.
 * Three tools: `haryai_models` (what this key can use), `generate_video`
 * (Seedance) and `generate_image`. The HTTP work is in ./haryai.js.
 */
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { defineTool } from "@deepseek-ai/dsh-tools";
import z from "@deepseek-ai/schemastery";

import {
	DEFAULT_API_KEY_ENV,
	DEFAULT_BASE_URL,
	DEFAULT_WORKSPACE_FOLDER,
	MAX_VIDEO_BYTES,
	HaryaiError,
	download,
	extensionOf,
	generateImage,
	imageBody,
	imageReference,
	listModels,
	pickModel,
	runVideoTask,
	saveToWorkspace,
	summarizeModel,
	videoSettings,
	videoTaskBody,
} from "./haryai.js";

export const name = "dsh-haryai";
// credentials is optional (the headless profile has none): looked up at use.
export const inject = ["tools"];

export const Config = z.object({
	apiKey: z.string().role("secret").description("HaryAI API key (from haryai.com, Account). Leave empty to use the HARYAI_API_KEY credential or environment variable.").volatile(),
	baseURL: z.string().default(DEFAULT_BASE_URL).description("HaryAI API address.").volatile(),
	videoModel: z.string().default("").description("Video model used when the agent names none. Empty: the agent picks one from haryai_models.").volatile(),
	imageModel: z.string().default("").description("Image model used when the agent names none. Empty: the agent picks one from haryai_models.").volatile(),
	workspaceFolder: z.string().default(DEFAULT_WORKSPACE_FOLDER).description("Folder in the session workspace that receives generated files.").volatile(),
	pollIntervalMs: z.number().default(5000).description("How often a video task is checked, in milliseconds.").volatile(),
	waitTimeoutMs: z.number().default(1800000).description("How long to wait for one video, in milliseconds.").volatile(),
});

/** Read a Config field whether it arrived as a volatile reference or a plain value. */
function read(value) {
	return value !== null && typeof value === "object" && typeof value.get === "function" ? value.get() : value;
}

function snapshot(config) {
	return {
		apiKey: read(config.apiKey),
		baseURL: read(config.baseURL) || DEFAULT_BASE_URL,
		videoModel: read(config.videoModel) || "",
		imageModel: read(config.imageModel) || "",
		workspaceFolder: read(config.workspaceFolder) ?? DEFAULT_WORKSPACE_FOLDER,
		pollIntervalMs: read(config.pollIntervalMs) ?? 5000,
		waitTimeoutMs: read(config.waitTimeoutMs) ?? 1800000,
	};
}

const MISSING_KEY = "No HaryAI API key. Add it in Settings, Models: Edit on HaryAI, paste the key, Save (or set HARYAI_API_KEY), then try again. Keys are on https://haryai.com, Account.";

async function apiKeyFor(ctx, cfg) {
	if (typeof cfg.apiKey === "string" && cfg.apiKey.trim() !== "") return cfg.apiKey.trim();
	const resolved = await ctx.get("credentials")?.resolve?.(credentialRef(DEFAULT_API_KEY_ENV));
	if (resolved?.value) return resolved.value;
	if (process.env[DEFAULT_API_KEY_ENV]) return process.env[DEFAULT_API_KEY_ENV];
	throw new HaryaiError(MISSING_KEY);
}

const FILE_OUTPUT = {
	type: "object",
	additionalProperties: false,
	properties: {
		model: { type: "string", required: true },
		savedTo: { type: "string" },
		url: { type: "string" },
		taskId: { type: "string" },
		bytes: { type: "integer" },
		saveError: { type: "string" },
	},
};

function renderFile(kind) {
	return (_args, value) => {
		const where = value.savedTo
			? `Saved to ${value.savedTo}.`
			: value.url
				? `Link (expires in 24 hours): ${value.url}.${value.saveError ? ` Saving it failed: ${value.saveError}.` : ""}`
				: "";
		return [{ type: "text", text: `Made one ${kind} with ${value.model}. ${where}`.trim() }];
	};
}

export function apply(ctx, config = {}) {
	const current = () => snapshot(config);

	ctx.tools.register(defineTool({
		name: "haryai_models",
		description: "List the HaryAI models this API key can use: video models (with resolutions and clip lengths), image models (with sizes) and chat models, each with what it is best for. Call this before generate_video or generate_image when no model was chosen.",
		parameters: {
			kind: { type: "string", enum: ["video", "image", "chat"], description: "Only list this kind." },
		},
		output: {
			schema: { type: "array", items: { type: "json" } },
			render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
		},
		async execute(args, exec) {
			const cfg = current();
			const models = await listModels({ apiKey: await apiKeyFor(ctx, cfg), baseURL: cfg.baseURL, signal: exec.signal });
			return models.map(summarizeModel).filter((m) => !args.kind || m.kind === args.kind);
		},
	}));

	ctx.tools.register(defineTool({
		name: "generate_video",
		description: "Make one video with a HaryAI Seedance model, from a text prompt, optional first and last frames, or reference images. Use only when the user asks for a video. It runs for one to several minutes and is paid from the user's HaryAI balance, so confirm length and resolution when the user hasn't said them. Write a full visual prompt: subject, action, camera, setting, light, style. The file is saved into the session workspace; its path is in savedTo. Don't search for the file afterwards.",
		parameters: {
			prompt: { type: "string", required: true, description: "What happens in the video." },
			model: { type: "string", description: "Video model id from haryai_models. Defaults to the one set in the plugin's settings." },
			duration: { type: "integer", description: "Clip length in seconds, within the model's range. Default 5." },
			resolution: { type: "string", description: "One of the model's resolutions, e.g. 480p, 720p, 1080p. Default 720p." },
			ratio: { type: "string", description: "Aspect ratio: 16:9, 9:16, 1:1, 4:3, 3:4, 21:9 or adaptive. Default 16:9, or adaptive when images are given." },
			first_frame: { type: "string", description: "Image the video starts on: a workspace file path or an https URL." },
			last_frame: { type: "string", description: "Image the video ends on: a workspace file path or an https URL." },
			reference_images: { type: "array", items: { type: "string" }, description: "Images for characters, products or style: workspace file paths or https URLs. Refer to them in the prompt as image 1, image 2." },
			generate_audio: { type: "boolean", description: "Whether the video has sound, on models that make it." },
		},
		output: { schema: FILE_OUTPUT, render: renderFile("video") },
		timeoutMs: current().waitTimeoutMs + 120000,
		async execute(args, exec) {
			const cfg = current();
			const apiKey = await apiKeyFor(ctx, cfg);
			const cwd = exec.agent?.session?.header?.cwd;
			const models = await listModels({ apiKey, baseURL: cfg.baseURL, signal: exec.signal });
			const model = pickModel(models, "video", args.model, cfg.videoModel);
			const { duration, resolution } = videoSettings(model, args);
			const references = [];
			for (const ref of args.reference_images ?? []) references.push(await imageReference(ref, cwd, exec.signal));
			const body = videoTaskBody({
				api: model.api,
				model: model.id,
				prompt: args.prompt,
				duration,
				resolution,
				ratio: args.ratio,
				firstFrame: args.first_frame ? await imageReference(args.first_frame, cwd, exec.signal) : undefined,
				lastFrame: args.last_frame ? await imageReference(args.last_frame, cwd, exec.signal) : undefined,
				references,
				generateAudio: args.generate_audio,
			});
			const task = await runVideoTask({
				apiKey, baseURL: cfg.baseURL, body, api: model.api,
				pollIntervalMs: cfg.pollIntervalMs, waitTimeoutMs: cfg.waitTimeoutMs, signal: exec.signal,
			});
			const value = { model: model.id, taskId: task.taskId, url: task.videoUrl };
			if (cwd === undefined) return value;
			try {
				const file = await download(task.videoUrl, { signal: exec.signal, maxBytes: MAX_VIDEO_BYTES });
				value.bytes = file.data.byteLength;
				value.savedTo = await saveToWorkspace({
					workspaceRoot: cwd, folder: cfg.workspaceFolder, prefix: "video",
					mediaType: file.mediaType, data: file.data, fallbackExt: extensionOf(task.videoUrl), signal: exec.signal,
				});
				delete value.url;
			} catch (error) {
				exec.signal.throwIfAborted();
				value.saveError = error instanceof Error ? error.message : String(error);
			}
			return value;
		},
	}));

	ctx.tools.register(defineTool({
		name: "generate_image",
		description: "Make one image with a HaryAI image model, from a text prompt and optional reference images (to edit a picture or keep a person or product the same). Use only when the user asks for an image. Paid from the user's HaryAI balance. The file is saved into the session workspace; its path is in savedTo.",
		parameters: {
			prompt: { type: "string", required: true, description: "What the image shows. With reference images, say what to keep and what to change." },
			model: { type: "string", description: "Image model id from haryai_models. Defaults to the one set in the plugin's settings." },
			size: { type: "string", description: "One of the model's sizes (e.g. 1K, 2K) or WIDTHxHEIGHT." },
			aspect_ratio: { type: "string", description: "Aspect ratio such as 1:1, 3:2, 16:9, 9:16, for models that take it; otherwise describe the shape in the prompt." },
			reference_images: { type: "array", items: { type: "string" }, description: "Workspace file paths or https URLs of images to edit or follow. Refer to them in the prompt as image 1, image 2." },
		},
		output: { schema: FILE_OUTPUT, render: renderFile("image") },
		timeoutMs: 300000,
		async execute(args, exec) {
			const cfg = current();
			const apiKey = await apiKeyFor(ctx, cfg);
			const cwd = exec.agent?.session?.header?.cwd;
			const models = await listModels({ apiKey, baseURL: cfg.baseURL, signal: exec.signal });
			const model = pickModel(models, "image", args.model, cfg.imageModel);
			const references = [];
			for (const ref of args.reference_images ?? []) references.push(await imageReference(ref, cwd, exec.signal));
			const image = await generateImage({
				apiKey, baseURL: cfg.baseURL, signal: exec.signal,
				body: imageBody({ model, prompt: args.prompt, size: args.size, aspectRatio: args.aspect_ratio, references }),
			});
			const value = { model: model.id, bytes: image.data.byteLength };
			if (cwd === undefined) {
				value.saveError = "no session workspace to save into";
				return value;
			}
			value.savedTo = await saveToWorkspace({
				workspaceRoot: cwd, folder: cfg.workspaceFolder, prefix: "image",
				mediaType: image.mediaType, data: image.data, fallbackExt: ".png", signal: exec.signal,
			});
			return value;
		},
	}));
}
