import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
	generateImage,
	imageBody,
	imageReference,
	listModels,
	pickModel,
	runVideoTask,
	saveToWorkspace,
	videoSettings,
	videoTaskBody,
} from "../lib/haryai.js";

const SEEDANCE = { id: "seedance-a", kind: "video", resolutions: ["480p", "720p", "1080p"], seconds: { min: 4, max: 30 } };
const SEEDANCE_LOW = { id: "seedance-b", kind: "video", resolutions: ["480p"], seconds: { min: 4, max: 15 } };
const SEEDREAM = { id: "seedream-a", kind: "image", sizes: ["1K", "2K"], dialect: "size" };
const BANANA = { id: "banana-a", kind: "image", sizes: ["1K", "2K", "4K"], dialect: "aspect" };
const MODELS = [SEEDANCE, SEEDANCE_LOW, SEEDREAM, BANANA, { id: "chat-a", kind: "chat" }];
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");

function json(body, status = 200) {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** A fetch that answers from a list of handlers and records every call. */
function stubFetch(handlers) {
	const calls = [];
	const fn = async (url, init = {}) => {
		calls.push({ url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers });
		const next = handlers.shift();
		if (!next) throw new Error(`unexpected request ${url}`);
		return next(String(url), init);
	};
	fn.calls = calls;
	return fn;
}

test("listModels reads /v1/models with the key", async () => {
	const fetch = stubFetch([() => json({ data: MODELS })]);
	const models = await listModels({ apiKey: "k", baseURL: "https://api.example/", fetch });
	assert.equal(models.length, 5);
	assert.equal(fetch.calls[0].url, "https://api.example/v1/models");
	assert.equal(fetch.calls[0].headers.authorization, "Bearer k");
});

test("pickModel takes the asked model, else the default, and names the usable ones on a miss", () => {
	assert.equal(pickModel(MODELS, "video", "seedance-b", "seedance-a").id, "seedance-b");
	assert.equal(pickModel(MODELS, "video", undefined, "seedance-a").id, "seedance-a");
	assert.throws(() => pickModel(MODELS, "video", undefined, ""), /seedance-a, seedance-b/);
	assert.throws(() => pickModel(MODELS, "video", "seedream-a"), /not a video model/);
});

test("videoSettings defaults to 5 s at 720p, falls back to a resolution the model has, and checks ranges", () => {
	assert.deepEqual(videoSettings(SEEDANCE, {}), { duration: 5, resolution: "720p" });
	assert.deepEqual(videoSettings(SEEDANCE_LOW, {}), { duration: 5, resolution: "480p" });
	assert.deepEqual(videoSettings(SEEDANCE, { duration: 12, resolution: "1080P" }), { duration: 12, resolution: "1080p" });
	assert.throws(() => videoSettings(SEEDANCE_LOW, { duration: 20 }), /4 to 15 seconds/);
	assert.throws(() => videoSettings(SEEDANCE_LOW, { resolution: "1080p" }), /offers 480p/);
});

test("the task body always states duration, resolution and ratio", () => {
	const text = videoTaskBody({ model: "m", prompt: "a cat", duration: 5, resolution: "720p" });
	assert.deepEqual(text, { model: "m", content: [{ type: "text", text: "a cat" }], duration: 5, resolution: "720p", ratio: "16:9" });
	const withImages = videoTaskBody({ model: "m", prompt: "go", duration: 4, resolution: "480p", firstFrame: "https://x/1.png", references: ["data:image/png;base64,AA"], generateAudio: false });
	assert.equal(withImages.ratio, "adaptive");
	assert.equal(withImages.duration, 4);
	assert.equal(withImages.resolution, "480p");
	assert.equal(withImages.generate_audio, false);
	assert.deepEqual(withImages.content.slice(1), [
		{ type: "image_url", image_url: { url: "https://x/1.png" }, role: "first_frame" },
		{ type: "image_url", image_url: { url: "data:image/png;base64,AA" }, role: "reference_image" },
	]);
	assert.equal(videoTaskBody({ model: "m", prompt: "x", duration: 5, resolution: "720p", ratio: "9:16" }).ratio, "9:16");
});

test("a workspace image becomes a data: URL; URLs pass through; paths outside the workspace are refused", async () => {
	const root = await mkdtemp(join(tmpdir(), "dsh-haryai-"));
	try {
		await writeFile(join(root, "cat.png"), PNG);
		const url = await imageReference("cat.png", root);
		assert.equal(url, `data:image/png;base64,${PNG.toString("base64")}`);
		assert.equal(await imageReference("https://x/a.jpg", root), "https://x/a.jpg");
		await assert.rejects(imageReference("/etc/hosts", root), /inside the session workspace/);
		await writeFile(join(root, "notes.txt"), "hello world, not an image");
		await assert.rejects(imageReference("notes.txt", root), /not a PNG/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("runVideoTask submits once, polls until succeeded, and returns the link", async () => {
	const fetch = stubFetch([
		() => json({ id: "task-1" }),
		() => json({ id: "task-1", status: "queued" }),
		() => json({ id: "task-1", status: "running" }),
		() => json({ id: "task-1", status: "succeeded", content: { video_url: "https://api.example/v.mp4" }, usage: { total_tokens: 1 } }),
	]);
	const body = videoTaskBody({ model: "m", prompt: "a cat", duration: 5, resolution: "720p" });
	const result = await runVideoTask({ apiKey: "k", baseURL: "https://api.example", body, pollIntervalMs: 1, fetch });
	assert.deepEqual(result, { taskId: "task-1", videoUrl: "https://api.example/v.mp4", usage: { total_tokens: 1 } });
	assert.equal(fetch.calls[0].url, "https://api.example/api/v3/contents/generations/tasks");
	assert.equal(fetch.calls[0].method, "POST");
	assert.equal(fetch.calls[0].body.duration, 5);
	assert.equal(fetch.calls[0].body.resolution, "720p");
	assert.equal(fetch.calls[0].body.ratio, "16:9");
	assert.equal(fetch.calls[3].url, "https://api.example/api/v3/contents/generations/tasks/task-1");
});

test("runVideoTask reports a failed task with its reason, and a refused submit with the gateway message", async () => {
	const failed = stubFetch([() => json({ id: "t" }), () => json({ id: "t", status: "failed", error: { code: "OutputVideoSensitiveContentDetected", message: "refused" } })]);
	await assert.rejects(runVideoTask({ apiKey: "k", body: {}, pollIntervalMs: 1, fetch: failed }), /failed: refused \(OutputVideoSensitiveContentDetected\)/);
	const refused = stubFetch([() => json({ error: { code: "insufficient_user_quota", message: "balance too low" } }, 403)]);
	await assert.rejects(runVideoTask({ apiKey: "k", body: {}, pollIntervalMs: 1, fetch: refused }), /\(403\): balance too low \(insufficient_user_quota\)/);
});

test("a DashScope model (HappyWan): Alibaba's body, its submit and task paths, its states", async () => {
	const body = videoTaskBody({ api: "dashscope", model: "happywan", prompt: "a cat", duration: 5, resolution: "720p", firstFrame: "https://x/a.png", generateAudio: true });
	assert.deepEqual(body, {
		model: "happywan",
		input: { prompt: "a cat", media: [{ type: "first_frame", url: "https://x/a.png" }] },
		parameters: { duration: 5, resolution: "720P", ratio: "adaptive", audio: true },
	});
	assert.throws(() => videoTaskBody({ api: "dashscope", model: "happywan", prompt: "", duration: 5, resolution: "720p" }), /needs a prompt/);
	const fetch = stubFetch([
		() => json({ output: { task_id: "task-9", task_status: "PENDING" } }),
		() => json({ output: { task_id: "task-9", task_status: "RUNNING" } }),
		() => json({ output: { task_id: "task-9", task_status: "SUCCEEDED", video_url: "https://api.example/v.mp4" }, usage: { output_video_duration: 5 } }),
	]);
	const result = await runVideoTask({ api: "dashscope", apiKey: "k", baseURL: "https://api.example", body, pollIntervalMs: 1, fetch });
	assert.deepEqual(result, { taskId: "task-9", videoUrl: "https://api.example/v.mp4", usage: { output_video_duration: 5 } });
	assert.equal(fetch.calls[0].url, "https://api.example/api/v1/services/aigc/video-generation/video-synthesis");
	assert.equal(fetch.calls[0].headers["x-dashscope-async"], "enable");
	assert.equal(fetch.calls[2].url, "https://api.example/api/v1/tasks/task-9");
	const failed = stubFetch([() => json({ output: { task_id: "t" } }), () => json({ output: { task_id: "t", task_status: "FAILED", code: "DataInspectionFailed", message: "refused" } })]);
	await assert.rejects(runVideoTask({ api: "dashscope", apiKey: "k", body, pollIntervalMs: 1, fetch: failed }), /failed: refused \(DataInspectionFailed\)/);
	const refused = stubFetch([() => json({ code: "InvalidParameter", message: "happywan requires a prompt" }, 400)]);
	await assert.rejects(runVideoTask({ api: "dashscope", apiKey: "k", body, pollIntervalMs: 1, fetch: refused }), /\(400\): happywan requires a prompt \(InvalidParameter\)/);
});

test("runVideoTask stops when the caller aborts", async () => {
	const controller = new AbortController();
	const fetch = stubFetch([() => json({ id: "t" })]);
	const run = runVideoTask({ apiKey: "k", body: {}, pollIntervalMs: 10_000, fetch, signal: controller.signal });
	controller.abort(new Error("stop"));
	await assert.rejects(run, /stop/);
});

test("imageBody speaks each model's size dialect and asks for base64", () => {
	assert.deepEqual(imageBody({ model: SEEDREAM, prompt: "p", size: "2K" }), { model: "seedream-a", prompt: "p", n: 1, response_format: "b64_json", size: "2K" });
	assert.deepEqual(imageBody({ model: BANANA, prompt: "p", size: "2K", aspectRatio: "16:9", references: ["https://x/a.png"] }), {
		model: "banana-a", prompt: "p", n: 1, response_format: "b64_json", aspect_ratio: "16:9", image_size: "2K", image: "https://x/a.png",
	});
	assert.equal(imageBody({ model: BANANA, prompt: "p", size: "1536x1024" }).size, "1536x1024");
	assert.deepEqual(imageBody({ model: SEEDREAM, prompt: "p", references: ["a", "b"] }).image, ["a", "b"]);
});

test("generateImage decodes b64_json and saveToWorkspace writes inside the workspace only", async () => {
	const fetch = stubFetch([() => json({ data: [{ b64_json: PNG.toString("base64") }] })]);
	const image = await generateImage({ apiKey: "k", baseURL: "https://api.example", body: { model: "seedream-a" }, fetch });
	assert.equal(image.mediaType, "image/png");
	assert.equal(fetch.calls[0].url, "https://api.example/v1/images/generations");
	const root = await mkdtemp(join(tmpdir(), "dsh-haryai-"));
	try {
		const path = await saveToWorkspace({ workspaceRoot: root, folder: "haryai", prefix: "image", mediaType: image.mediaType, data: image.data, fallbackExt: ".png" });
		assert.ok(path.startsWith(join(await (await import("node:fs/promises")).realpath(root), "haryai")));
		assert.ok(path.endsWith(".png"));
		assert.deepEqual(new Uint8Array(await readFile(path)), image.data);
		await assert.rejects(saveToWorkspace({ workspaceRoot: root, folder: "../out", prefix: "x", mediaType: "image/png", data: image.data }), /inside the session workspace/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("imageBody speaks GPT-Image's own dialect: pixels, quality, references for edits", () => {
	const GPT = { id: "gpt-image-2.6-flare", dialect: "openai" };
	assert.deepEqual(imageBody({ model: GPT, prompt: "p", size: "1K", aspectRatio: "1:1" }), { model: "gpt-image-2.6-flare", prompt: "p", n: 1, size: "1024x1024", quality: "high" });
	assert.equal(imageBody({ model: GPT, prompt: "p", size: "4K", aspectRatio: "21:9" }).size, "3840x1632");
	assert.equal(imageBody({ model: GPT, prompt: "p", size: "1536x1024" }).size, "1536x1024");
	assert.deepEqual(imageBody({ model: GPT, prompt: "p", references: ["data:image/png;base64,AA=="] }).references, ["data:image/png;base64,AA=="]);
});

test("generateImage sends GPT-Image references to edits as image[] uploads", async () => {
	let seen;
	const fakeFetch = async (url, init) => { seen = { url, init }; return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64") }] }), { status: 200, headers: { "content-type": "application/json" } }); };
	const body = imageBody({ model: { id: "gpt-image-2.6-flare", dialect: "openai" }, prompt: "p", size: "1K", references: ["data:image/png;base64,iVBORw=="] });
	await generateImage({ apiKey: "k", baseURL: "https://api.example.com", body, fetch: fakeFetch });
	assert.equal(seen.url, "https://api.example.com/v1/images/edits");
	assert.ok(seen.init.body instanceof FormData);
	assert.equal(seen.init.body.get("size"), "1024x1024");
	assert.equal(seen.init.body.getAll("image[]").length, 1);
});

