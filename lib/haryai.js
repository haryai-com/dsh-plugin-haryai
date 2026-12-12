/**
 * HaryAI API calls for the DeepSeek Harness plugin: the model list, Seedance
 * video tasks (ModelArk format) and images (OpenAI Images format). No DSH
 * imports here, so tests run it with a stubbed fetch.
 *
 * The facts this file relies on are HaryAI's API docs
 * (https://haryai.com/docs/video.md, https://haryai.com/docs/image.md):
 * - GET /v1/models lists what this key can use, each with `kind` (chat,
 *   video, image, audio) and, for video, `resolutions` and `seconds` {min, max};
 *   for images, `sizes` and `dialect` (`size`, `aspect` or `openai`).
 * - A video task without `duration` is held at the model's longest clip
 *   until it finishes, so every submit here states `duration`, `resolution`
 *   and `ratio`.
 * - Reference images may be URLs or base64 data: URLs; the gateway stores a
 *   data: URL and sends it upstream as a link.
 * - A finished task's `content.video_url` needs no key and expires after 24 h.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const DEFAULT_BASE_URL = "https://api.haryai.com";
export const DEFAULT_API_KEY_ENV = "HARYAI_API_KEY";
export const DEFAULT_WORKSPACE_FOLDER = "haryai";
export const DEFAULT_DURATION = 5;
export const DEFAULT_RESOLUTION = "720p";
export const MAX_REFERENCE_BYTES = 30 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
const ERROR_LIMIT = 2000;

/** Error with a message the model can act on (bad model, bad field, refusal). */
export class HaryaiError extends Error {
	constructor(message, status) {
		super(message);
		this.name = "HaryaiError";
		if (status !== undefined) this.status = status;
	}
}

function trimBase(baseURL) {
	const value = String(baseURL || DEFAULT_BASE_URL).trim();
	return value.endsWith("/") ? value.slice(0, -1) : value;
}

/** Sleep that rejects when the caller aborts. */
export function delay(ms, signal) {
	return new Promise((resolveDelay, reject) => {
		if (signal?.aborted) { reject(signal.reason ?? new Error("aborted")); return; }
		const timer = setTimeout(resolveDelay, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(timer);
			reject(signal.reason ?? new Error("aborted"));
		}, { once: true });
	});
}

async function readJson(response, what) {
	const text = await response.text();
	if (!response.ok) {
		let message = text.slice(0, ERROR_LIMIT);
		try {
			const body = JSON.parse(text);
			if (body?.error?.message) message = body.error.message + (body.error.code ? ` (${body.error.code})` : "");
			else if (typeof body?.message === "string") message = body.message + (body.code ? ` (${body.code})` : "");
		} catch { /* not JSON: keep the text */ }
		throw new HaryaiError(`${what} failed (${response.status}): ${message}`, response.status);
	}
	try { return JSON.parse(text); }
	catch { throw new HaryaiError(`${what} returned invalid JSON: ${text.slice(0, 200)}`); }
}

/**
 * The models this key can use, as the gateway lists them.
 * @param {{ apiKey: string, baseURL?: string, signal?: AbortSignal, fetch?: typeof fetch }} input
 * @returns {Promise<object[]>}
 */
export async function listModels(input) {
	const doFetch = input.fetch ?? fetch;
	const response = await doFetch(`${trimBase(input.baseURL)}/v1/models`, {
		headers: { authorization: `Bearer ${input.apiKey}` },
		signal: input.signal,
	});
	const body = await readJson(response, "Listing HaryAI models");
	return Array.isArray(body?.data) ? body.data : [];
}

/** The fields of one model entry an agent needs to choose and call it. */
export function summarizeModel(model) {
	const out = { id: model.id, kind: model.kind ?? "chat" };
	if (model.display_name || model.name) out.name = model.display_name || model.name;
	if (model.bestFor) out.bestFor = model.bestFor;
	if (Array.isArray(model.resolutions)) out.resolutions = model.resolutions;
	if (model.seconds && typeof model.seconds === "object") out.seconds = { min: model.seconds.min, max: model.seconds.max };
	if (Array.isArray(model.sizes)) out.sizes = model.sizes;
	if (model.draft === true) out.draft = true;
	if (out.kind === "audio") {
		if (model.references && typeof model.references === "object") out.references = model.references;
		if (model.price?.perSecond && typeof model.price.perSecond === "object") out.tasks = Object.keys(model.price.perSecond);
	}
	return out;
}

function modelsOfKind(models, kind) {
	return models.filter((m) => (m.kind ?? "chat") === kind);
}

/**
 * Pick the model for a call: the one asked for, else the configured default.
 * Fails with the ids this key can use, so the agent can retry with one.
 */
export function pickModel(models, kind, requested, fallback) {
	const usable = modelsOfKind(models, kind);
	const id = (requested || fallback || "").trim();
	const ids = usable.map((m) => m.id).join(", ") || "none";
	if (id === "") throw new HaryaiError(`No ${kind} model given. Pass model, one of: ${ids}`);
	const found = usable.find((m) => m.id === id);
	if (found === undefined) throw new HaryaiError(`${id} is not a ${kind} model this HaryAI key can use. Use one of: ${ids}`);
	return found;
}

/** Duration and resolution for a video model, checked against its entry. */
export function videoSettings(model, args) {
	const seconds = model.seconds && typeof model.seconds === "object" ? model.seconds : {};
	const min = Number.isFinite(seconds.min) ? seconds.min : 1;
	const max = Number.isFinite(seconds.max) ? seconds.max : Infinity;
	let duration = args.duration === undefined || args.duration === null ? DEFAULT_DURATION : Number(args.duration);
	if (!Number.isInteger(duration)) throw new HaryaiError("duration must be a whole number of seconds");
	if (args.duration === undefined || args.duration === null) duration = Math.min(Math.max(duration, min), max);
	if (duration < min || duration > max) throw new HaryaiError(`${model.id} makes clips of ${min} to ${max} seconds; duration ${duration} is out of range`);

	const offered = Array.isArray(model.resolutions) && model.resolutions.length > 0 ? model.resolutions : undefined;
	let resolution = args.resolution ? String(args.resolution).trim().toLowerCase() : "";
	if (resolution === "") resolution = offered === undefined || offered.includes(DEFAULT_RESOLUTION) ? DEFAULT_RESOLUTION : offered[0];
	if (offered !== undefined && !offered.includes(resolution)) throw new HaryaiError(`${model.id} offers ${offered.join(", ")}; resolution ${resolution} is not one of them`);
	return { duration, resolution };
}

const IMAGE_SIGNATURES = [
	["image/png", (d) => d[0] === 0x89 && d[1] === 0x50 && d[2] === 0x4e && d[3] === 0x47],
	["image/jpeg", (d) => d[0] === 0xff && d[1] === 0xd8 && d[2] === 0xff],
	["image/gif", (d) => String.fromCharCode(...d.subarray(0, 4)) === "GIF8"],
	["image/webp", (d) => String.fromCharCode(...d.subarray(0, 4)) === "RIFF" && String.fromCharCode(...d.subarray(8, 12)) === "WEBP"],
];

export function imageMediaType(data) {
	for (const [type, test] of IMAGE_SIGNATURES) if (data.length >= 12 && test(data)) return type;
	return undefined;
}

function containsPath(parent, child) {
	const rel = relative(parent, child);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Turn one image reference into what the API takes: an http(s) or data: URL
 * passes through; anything else is a file inside the session workspace, sent
 * as a base64 data: URL.
 */
export async function imageReference(ref, workspaceRoot, signal) {
	const value = String(ref ?? "").trim();
	if (value === "") throw new HaryaiError("An image reference is empty");
	if (/^https?:\/\//i.test(value) || /^data:image\//i.test(value)) return value;
	if (workspaceRoot === undefined) throw new HaryaiError(`Can't read ${value}: no session workspace`);
	const root = await realpath(resolve(workspaceRoot));
	let file;
	try { file = await realpath(isAbsolute(value) ? value : resolve(root, value)); }
	catch { throw new HaryaiError(`Image not found: ${value}`); }
	if (!containsPath(root, file)) throw new HaryaiError(`Image must be inside the session workspace: ${value}`);
	const info = await stat(file);
	if (!info.isFile()) throw new HaryaiError(`Not a file: ${value}`);
	if (info.size > MAX_REFERENCE_BYTES) throw new HaryaiError(`${value} is over 30 MB; use a smaller image`);
	const data = new Uint8Array(await readFile(file, { signal }));
	const type = imageMediaType(data);
	if (type === undefined) throw new HaryaiError(`${value} is not a PNG, JPEG, WebP or GIF image`);
	return `data:${type};base64,${Buffer.from(data).toString("base64")}`;
}

/**
 * The task body. ModelArk's (Seedance): `content` holds the prompt and the
 * references, each with its role. DashScope's (HappyWan, a model whose entry
 * says `api: "dashscope"`): the prompt and `media` in `input`, the settings in
 * `parameters`, the resolution as "720P". `duration`, `resolution` and `ratio`
 * are always set.
 */
export function videoTaskBody({ api, model, prompt, duration, resolution, ratio, firstFrame, lastFrame, references, generateAudio }) {
	if (api === "dashscope") {
		if (!prompt || prompt.trim() === "") throw new HaryaiError(`${model} needs a prompt`);
		const media = [];
		if (firstFrame) media.push({ type: "first_frame", url: firstFrame });
		if (lastFrame) media.push({ type: "last_frame", url: lastFrame });
		for (const url of references ?? []) media.push({ type: "reference_image", url });
		const parameters = {
			duration,
			resolution: String(resolution).toUpperCase(),
			ratio: ratio && String(ratio).trim() !== "" ? String(ratio).trim() : media.length ? "adaptive" : "16:9",
		};
		if (typeof generateAudio === "boolean") parameters.audio = generateAudio;
		return { model, input: { prompt, ...(media.length ? { media } : {}) }, parameters };
	}
	const content = [];
	if (prompt && prompt.trim() !== "") content.push({ type: "text", text: prompt });
	if (firstFrame) content.push({ type: "image_url", image_url: { url: firstFrame }, role: "first_frame" });
	if (lastFrame) content.push({ type: "image_url", image_url: { url: lastFrame }, role: "last_frame" });
	for (const url of references ?? []) content.push({ type: "image_url", image_url: { url }, role: "reference_image" });
	if (content.length === 0) throw new HaryaiError("A video needs a prompt or at least one image");
	const hasImage = content.some((item) => item.type === "image_url");
	const body = {
		model,
		content,
		duration,
		resolution,
		ratio: ratio && String(ratio).trim() !== "" ? String(ratio).trim() : hasImage ? "adaptive" : "16:9",
	};
	if (typeof generateAudio === "boolean") body.generate_audio = generateAudio;
	return body;
}

/** A DashScope task (HappyWan) in ModelArk's shape. */
function fromDashScope(reply) {
	const out = reply?.output ?? {};
	const status = { SUCCEEDED: "succeeded", FAILED: "failed", CANCELED: "cancelled", UNKNOWN: "expired" }[out.task_status] ?? "running";
	return {
		status,
		content: { video_url: out.video_url },
		...(reply?.usage ? { usage: reply.usage } : {}),
		...(out.code || out.message ? { error: { code: out.code, message: out.message } } : {}),
	};
}

/**
 * Submit a video task and poll it to the end: ModelArk's tasks (Seedance), or
 * DashScope's for a model whose entry says `api: "dashscope"` (HappyWan).
 * @returns {Promise<{ taskId: string, videoUrl: string, usage?: object }>}
 */
export async function runVideoTask(input) {
	const doFetch = input.fetch ?? fetch;
	const dashscope = input.api === "dashscope";
	const root = trimBase(input.baseURL);
	const base = dashscope ? `${root}/api/v1/tasks` : `${root}/api/v3/contents/generations/tasks`;
	const submitUrl = dashscope ? `${root}/api/v1/services/aigc/video-generation/video-synthesis` : base;
	const headers = { "content-type": "application/json", authorization: `Bearer ${input.apiKey}` };
	if (dashscope) headers["x-dashscope-async"] = "enable";
	const submitted = await readJson(await doFetch(submitUrl, {
		method: "POST", headers, body: JSON.stringify(input.body), signal: input.signal,
	}), "Submitting the video task");
	const taskId = dashscope ? submitted?.output?.task_id : submitted?.id;
	if (typeof taskId !== "string" || taskId === "") throw new HaryaiError("The video submit returned no task id");
	input.onTask?.(taskId);

	const deadline = Date.now() + (input.waitTimeoutMs ?? 30 * 60 * 1000);
	for (;;) {
		await delay(input.pollIntervalMs ?? 5000, input.signal);
		if (Date.now() > deadline) throw new HaryaiError(`Video task ${taskId} is still running; it keeps going on HaryAI, check it later`);
		const reply = await readJson(await doFetch(`${base}/${encodeURIComponent(taskId)}`, {
			headers: { authorization: `Bearer ${input.apiKey}` }, signal: input.signal,
		}), "Checking the video task");
		const task = dashscope ? fromDashScope(reply) : reply;
		if (task?.status === "succeeded") {
			const videoUrl = task.content?.video_url;
			if (typeof videoUrl !== "string" || videoUrl === "") throw new HaryaiError(`Video task ${taskId} succeeded without a video link`);
			return { taskId, videoUrl, ...(task.usage ? { usage: task.usage } : {}) };
		}
		if (task?.status === "failed" || task?.status === "cancelled" || task?.status === "expired") {
			const reason = task.error?.message ? `${task.error.message}${task.error.code ? ` (${task.error.code})` : ""}` : "no reason given";
			throw new HaryaiError(`Video task ${taskId} failed: ${reason}`);
		}
	}
}

/** GPT-Image's pixels (dialect "openai", OpenAI's own Images API): about
 *  1024², 2048² or 3840x2160 in area at the aspect ratio, no side over 3840,
 *  multiples of 16. WIDTHxHEIGHT passes through. */
const OPENAI_PIXELS = { "1K": 1024 * 1024, "2K": 2048 * 2048, "4K": 3840 * 2160 };
export function openaiSize(size, aspectRatio) {
	if (size && /^\d+x\d+$/i.test(size)) return size;
	const [a, b] = String(aspectRatio || "1:1").split(":").map(Number);
	const area = OPENAI_PIXELS[size] ?? OPENAI_PIXELS["1K"];
	let w = Math.sqrt((area * (a || 1)) / (b || 1));
	let h = (w * (b || 1)) / (a || 1);
	const over = Math.max(w, h) / 3840;
	if (over > 1) { w /= over; h /= over; }
	const r16 = (x) => Math.max(16, Math.floor(x / 16) * 16);
	return `${r16(w)}x${r16(h)}`;
}

/** The OpenAI Images body for one image, in the model's own size dialect.
 *  GPT-Image (dialect "openai"): pixels and quality high (the quality its
 *  price is quoted at); its references go to /v1/images/edits as image[]
 *  uploads, carried here as `references` for generateImage. */
export function imageBody({ model, prompt, size, aspectRatio, references }) {
	if (model.dialect === "openai") {
		const body = { model: model.id, prompt, n: 1, size: openaiSize(size, aspectRatio), quality: "high" };
		if (references && references.length > 0) body.references = references;
		return body;
	}
	const body = { model: model.id, prompt, n: 1, response_format: "b64_json" };
	if (model.dialect === "aspect") {
		if (aspectRatio) body.aspect_ratio = aspectRatio;
		if (size) {
			if (/^\d+x\d+$/i.test(size)) body.size = size;
			else body.image_size = size;
		}
	} else if (size) {
		body.size = size;
	}
	if (references && references.length > 0) body.image = references.length === 1 ? references[0] : references;
	return body;
}

/**
 * Generate one image.
 * @returns {Promise<{ data: Uint8Array, mediaType: string }>}
 */
export async function generateImage(input) {
	const doFetch = input.fetch ?? fetch;
	let request;
	if (input.body.references) {
		// GPT-Image with references: OpenAI's edits, multipart, image[] files.
		const { references, ...fields } = input.body;
		const form = new FormData();
		for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
		for (const [i, ref] of references.entries()) {
			const file = ref.startsWith("data:") ? dataUrlBytes(ref) : await download(ref, { fetch: doFetch, signal: input.signal, maxBytes: MAX_REFERENCE_BYTES });
			form.append("image[]", new Blob([file.data], { type: file.mediaType || "image/png" }), `ref-${i}${EXTENSIONS[file.mediaType] ?? ".png"}`);
		}
		request = [`${trimBase(input.baseURL)}/v1/images/edits`, { method: "POST", headers: { authorization: `Bearer ${input.apiKey}` }, body: form, signal: input.signal }];
	} else {
		request = [`${trimBase(input.baseURL)}/v1/images/generations`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${input.apiKey}` },
			body: JSON.stringify(input.body),
			signal: input.signal,
		}];
	}
	const body = await readJson(await doFetch(...request), "Generating the image");
	const item = Array.isArray(body?.data) ? body.data[0] : undefined;
	if (item?.b64_json) {
		const data = new Uint8Array(Buffer.from(item.b64_json, "base64"));
		return { data, mediaType: imageMediaType(data) ?? "image/png" };
	}
	if (item?.url) return download(item.url, { fetch: doFetch, signal: input.signal, maxBytes: MAX_REFERENCE_BYTES * 4 });
	throw new HaryaiError("The image reply had no image");
}

/** A data: URL's bytes and media type. */
function dataUrlBytes(url) {
	const [head, b64 = ""] = url.split(",", 2);
	return { data: new Uint8Array(Buffer.from(b64, "base64")), mediaType: head.slice(5).split(";")[0] };
}

/** Download a link into memory, bounded. */
export async function download(url, { fetch: doFetch = fetch, signal, maxBytes = MAX_VIDEO_BYTES } = {}) {
	const response = await doFetch(url, { redirect: "follow", signal });
	if (!response.ok) throw new HaryaiError(`Download failed (${response.status})`, response.status);
	const length = Number(response.headers.get("content-length"));
	if (Number.isFinite(length) && length > maxBytes) throw new HaryaiError(`The file is over ${maxBytes} bytes`);
	const data = new Uint8Array(await response.arrayBuffer());
	if (data.byteLength > maxBytes) throw new HaryaiError(`The file is over ${maxBytes} bytes`);
	return { data, mediaType: (response.headers.get("content-type") || "").split(";")[0].trim() };
}

const EXTENSIONS = { "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov", "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" };

/**
 * Write a file into a folder of the session workspace and return its path.
 * The folder must stay inside the workspace.
 */
export async function saveToWorkspace({ workspaceRoot, folder, prefix, mediaType, data, fallbackExt, signal }) {
	const root = await realpath(resolve(workspaceRoot));
	const name = String(folder ?? "").trim();
	if (name.includes("\\")) throw new HaryaiError(`Folder ${name} must stay inside the session workspace`);
	const dir = name === "" ? root : resolve(root, name);
	if (!containsPath(root, dir)) throw new HaryaiError(`Folder ${name} must stay inside the session workspace`);
	await mkdir(dir, { recursive: true });
	if (!containsPath(root, await realpath(dir))) throw new HaryaiError(`Folder ${name} must stay inside the session workspace`);
	const ext = EXTENSIONS[mediaType] ?? fallbackExt;
	const target = join(dir, `${prefix}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${randomUUID().slice(0, 6)}${ext}`);
	const staging = `${target}.${process.pid}.tmp`;
	try {
		await writeFile(staging, data, { flag: "wx", signal });
		await rename(staging, target);
	} catch (error) {
		await unlink(staging).catch(() => {});
		throw error;
	}
	return target;
}

export function extensionOf(url) {
	try { return extname(new URL(url).pathname) || ".mp4"; } catch { return ".mp4"; }
}
