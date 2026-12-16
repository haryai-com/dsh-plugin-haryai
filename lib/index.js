/**
 * dsh-haryai: HaryAI's video, image and audio models as DeepSeek Harness
 * tools. Four tools: `haryai_models` (what this key can use),
 * `generate_video` (Seedance, HappyWan), `generate_image` and
 * `generate_audio` (Seed Audio). The HTTP work is in ./haryai.js and
 * ./audio.js.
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
import {
	AUDIO_TIMEOUT_MS,
	DUBBING_LANGUAGES,
	audioBody,
	audioTask,
	billedSeconds,
	mediaReference,
	replyFiles,
	runAudio,
} from "./audio.js";

export const name = "dsh-haryai";
// credentials is optional (the headless profile has none): looked up at use.
export const inject = ["tools"];

export const Config = z.object({
	apiKey: z.string().role("secret").description("HaryAI API key (from haryai.com, Account). Leave empty to use the HARYAI_API_KEY credential or environment variable.").volatile(),
	baseURL: z.string().default(DEFAULT_BASE_URL).description("HaryAI API address.").volatile(),
	videoModel: z.string().default("").description("Video model used when the agent names none. Empty: the agent picks one from haryai_models.").volatile(),
	imageModel: z.string().default("").description("Image model used when the agent names none. Empty: the agent picks one from haryai_models.").volatile(),
	audioModel: z.string().default("").description("Audio model used when the agent names none. Empty: the agent picks one from haryai_models.").volatile(),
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
		audioModel: read(config.audioModel) || "",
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
		description: "List the HaryAI models this API key can use: video models (with resolutions and clip lengths), image models (with sizes), audio models and chat models, each with what it is best for. Call this before generate_video, generate_image or generate_audio when no model was chosen.",
		parameters: {
			kind: { type: "string", enum: ["video", "image", "audio", "chat"], description: "Only list this kind." },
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
		description: "Make one video with a HaryAI video model, from a text prompt, optional first and last frames, or reference images. Use only when the user asks for a video. It runs for one to several minutes and is paid from the user's HaryAI balance, so confirm length and resolution when the user hasn't said them. Write a full visual prompt: subject, action, camera, setting, light, style. The file is saved into the session workspace; its path is in savedTo. Don't search for the file afterwards.",
		parameters: {
			prompt: { type: "string", required: true, description: "What happens in the video." },
			model: { type: "string", description: "Video model id from haryai_models. Defaults to the one set in the plugin's settings." },
			duration: { type: "integer", description: "Clip length in seconds, within the model's range. Default 5." },
			resolution: { type: "string", description: "One of the model's resolutions, e.g. 480p, 720p, 1080p. Default 720p." },
			ratio: { type: "string", description: "Aspect ratio: 16:9, 9:16, 1:1, 4:3, 3:4, 21:9 or adaptive. Default 16:9, or adaptive when images are given." },
			first_frame: { type: "string", description: "Image the video starts on: a workspace file path or an https URL." },
			last_frame: { type: "string", description: "Image the video ends on: a workspace file path or an https URL." },
			reference_images: { type: "array", items: { type: "string" }, description: "Images for characters, products or style: workspace file paths or https URLs. Refer to them in the prompt as image 1, image 2. Only on models whose references.image (haryai_models) is above 0; otherwise use first_frame and last_frame." },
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
			// The card says how many reference images the model takes; Kling's
			// is 0 (first and last frames only), and the gateway refuses the rest.
			const maxReferences = model.references?.image;
			if (typeof maxReferences === "number" && (args.reference_images?.length ?? 0) > maxReferences) {
				throw new HaryaiError(maxReferences === 0
					? `${model.id} takes no reference images: give the image as first_frame (and a second as last_frame)`
					: `${model.id} takes at most ${maxReferences} reference images`);
			}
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
				generateAudio: model.audio === "always" ? true : args.generate_audio,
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

	ctx.tools.register(defineTool({
		name: "generate_audio",
		description: "Make audio with a HaryAI Seed Audio model. One call does one job, picked by what you give it: from a prompt alone (speech, sound effects and music in one track); with reference_audio (voices to keep: workspace wav or mp3 files, links, or preset voices speaker://<voice id>) or one reference_image; for a video (video: the sound for that clip, returned with the video); dubbing (dub_video and language: the video's Chinese or English speech translated and spoken again, with the dubbed video and subtitles); or separation (separate_audio and a prompt naming the tracks). In the prompt write out every line of dialogue with who says it (gender, age, emotion) and timing like [0.5s:3s] \"line\"; refer to reference voices as @Audio 1, @Audio 2. Use only when the user asks for audio. Paid from the user's HaryAI balance by the second of audio made; it answers in seconds to a few minutes (a dubbing takes about as long as the video). Don't call it again while it runs. Files are saved into the session workspace; their paths are in files.",
		parameters: {
			prompt: { type: "string", description: "Every line of dialogue and the sound wanted. Required except for dubbing (which takes none)." },
			model: { type: "string", description: "Audio model id from haryai_models. Defaults to the one set in the plugin's settings." },
			reference_audio: { type: "array", items: { type: "string" }, description: "Voices to keep, up to 6: workspace wav or mp3 files (2 to 30 s each), https links, or preset voices speaker://<voice id>." },
			reference_image: { type: "string", description: "One image the sound should fit: a workspace file or an https link." },
			video: { type: "string", description: "A video to make the sound for: a workspace mp4 or mov file or an https link. The video comes back with the new sound." },
			dub_video: { type: "string", description: "A video to dub (its speech in Chinese or English): a workspace mp4 or mov file or an https link." },
			language: { type: "string", enum: DUBBING_LANGUAGES, description: "The language to dub into." },
			glossary: { type: "array", items: { type: "string" }, description: "Dubbing only: terms as \"source=target\" to translate a fixed way, or a bare word to hear right. Up to 20." },
			dialogue_enhancement: { type: "string", enum: ["off", "low", "medium", "high"], description: "Dubbing only: how much to lower background sound under speech." },
			subtitle_url: { type: "string", description: "Dubbing only: an https link to an SRT file in the target language to speak exactly, instead of translating." },
			separate_audio: { type: "string", description: "A wav or mp3 to split into tracks (up to 6): a workspace file or an https link. Say in the prompt which tracks to make." },
			subtitles: { type: "boolean", description: "Also return an SRT of the speech (dubbing always returns subtitles)." },
			speech_rate: { type: "integer", description: "Speech speed from -50 (about half) to 100 (about double). Not for dubbing or separation." },
			output_format: { type: "string", enum: ["mp3", "wav", "pcm", "ogg_opus"], description: "Audio format. Default mp3." },
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					model: { type: "string", required: true },
					task: { type: "string", required: true },
					billedSeconds: { type: "integer" },
					files: { type: "array", items: { type: "json" } },
					saveError: { type: "string" },
				},
			},
			render: (_args, value) => {
				const saved = (value.files ?? []).map((f) => `${f.kind}${f.type ? ` (${f.type}${f.description ? `: ${f.description}` : ""})` : ""}: ${f.path ?? `${f.url} (link expires in 24 hours)`}`);
				return [{ type: "text", text: [`Made ${value.task} audio with ${value.model}, ${value.billedSeconds ?? 0} s billed.`, ...saved, ...(value.saveError ? [`Saving failed: ${value.saveError}.`] : [])].join("\n") }];
			},
		},
		timeoutMs: AUDIO_TIMEOUT_MS + 120000,
		async execute(args, exec) {
			const cfg = current();
			const apiKey = await apiKeyFor(ctx, cfg);
			const cwd = exec.agent?.session?.header?.cwd;
			const task = audioTask(args);
			const models = await listModels({ apiKey, baseURL: cfg.baseURL, signal: exec.signal });
			const model = pickModel(models, "audio", args.model, cfg.audioModel);
			const refs = { audio: [] };
			for (const r of args.reference_audio ?? []) refs.audio.push(await mediaReference(r, "audio", cwd, exec.signal));
			if (args.reference_image) refs.image = await mediaReference(args.reference_image, "image", cwd, exec.signal);
			if (args.video) refs.video = await mediaReference(args.video, "video", cwd, exec.signal);
			if (args.dub_video) refs.dub = await mediaReference(args.dub_video, "video", cwd, exec.signal);
			if (args.separate_audio) refs.separate = await mediaReference(args.separate_audio, "audio", cwd, exec.signal, 90 * 1024 * 1024);
			const body = audioBody({ model: model.id, task, args, refs });
			const reply = await runAudio({ apiKey, baseURL: cfg.baseURL, body, signal: exec.signal });
			const value = { model: model.id, task, billedSeconds: billedSeconds(reply), files: [] };
			for (const f of replyFiles(reply, body.output_format)) {
				const entry = { kind: f.kind, ...(f.type ? { type: f.type } : {}), ...(f.description ? { description: f.description } : {}) };
				if (cwd === undefined || value.saveError) {
					entry.url = f.url;
				} else {
					try {
						const file = await download(f.url, { signal: exec.signal, maxBytes: MAX_VIDEO_BYTES });
						entry.path = await saveToWorkspace({
							workspaceRoot: cwd, folder: cfg.workspaceFolder, prefix: f.prefix,
							mediaType: f.kind === "video" ? file.mediaType : "", data: file.data, fallbackExt: f.ext, signal: exec.signal,
						});
					} catch (error) {
						exec.signal.throwIfAborted();
						value.saveError = error instanceof Error ? error.message : String(error);
						entry.url = f.url;
					}
				}
				value.files.push(entry);
			}
			if (cwd === undefined) value.saveError = "no session workspace to save into";
			return value;
		},
	}));
}
