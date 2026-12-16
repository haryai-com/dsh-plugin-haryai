// The plugin wiring, with DSH's tool registry stubbed: defineTool is the
// identity, so the test calls each tool's execute() the way the registry would.
// Needs @deepseek-ai/dsh-tools, dsh-credentials and schemastery resolvable
// (node_modules, not committed); run with --experimental-test-module-mocks.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";

mock.module("@deepseek-ai/dsh-tools", { namedExports: { defineTool: (definition) => definition } });
const plugin = await import("../lib/index.js");

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");
const MODELS = [
	{ id: "seedance-a", kind: "video", resolutions: ["480p", "720p"], seconds: { min: 4, max: 15 } },
	{ id: "seedream-a", kind: "image", sizes: ["1K", "2K"], dialect: "size" },
];

function json(body, status = 200) {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function setup(config, credential) {
	const tools = new Map();
	const ctx = {
		tools: { register: (definition) => tools.set(definition.name, definition) },
	};
	const credentials = { resolve: async (ref) => (String(ref) === "HARYAI_API_KEY" && credential ? { value: credential } : undefined) };
	ctx.get = (name) => (name === "credentials" ? credentials : undefined);
	plugin.apply(ctx, plugin.Config(config));
	return tools;
}

function stubGlobalFetch(handlers) {
	const calls = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => {
		calls.push({ url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers?.authorization });
		const next = handlers.shift();
		if (!next) throw new Error(`unexpected request ${url}`);
		return next(String(url));
	};
	return { calls, restore: () => { globalThis.fetch = original; } };
}

test("registers four tools and reads the key from the credential when settings have none", async () => {
	const tools = setup({}, "cred-key");
	assert.deepEqual([...tools.keys()], ["haryai_models", "generate_video", "generate_image", "generate_audio"]);
	const net = stubGlobalFetch([() => json({ data: MODELS })]);
	try {
		const list = await tools.get("haryai_models").execute({ kind: "video" }, { signal: new AbortController().signal });
		assert.deepEqual(list, [{ id: "seedance-a", kind: "video", resolutions: ["480p", "720p"], seconds: { min: 4, max: 15 } }]);
		assert.equal(net.calls[0].auth, "Bearer cred-key");
	} finally { net.restore(); }
});

test("without any key the tool says where to add one", async () => {
	const saved = process.env.HARYAI_API_KEY;
	delete process.env.HARYAI_API_KEY;
	try {
		const tools = setup({}, undefined);
		await assert.rejects(tools.get("haryai_models").execute({}, { signal: new AbortController().signal }), /Settings, Models: Edit on HaryAI/);
	} finally { if (saved !== undefined) process.env.HARYAI_API_KEY = saved; }
});

test("generate_video sends a data: URL reference with duration, resolution and ratio, then saves the file", async () => {
	const root = await mkdtemp(join(tmpdir(), "dsh-haryai-"));
	await writeFile(join(root, "hero.png"), PNG);
	const tools = setup({ apiKey: "settings-key", videoModel: "seedance-a", pollIntervalMs: 1 }, "cred-key");
	const net = stubGlobalFetch([
		() => json({ data: MODELS }),
		() => json({ id: "task-9" }),
		() => json({ id: "task-9", status: "succeeded", content: { video_url: "https://api.example/v/task-9.mp4" } }),
		() => new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), { headers: { "content-type": "video/mp4" } }),
	]);
	try {
		const value = await tools.get("generate_video").execute(
			{ prompt: "the hero waves", reference_images: ["hero.png"] },
			{ signal: new AbortController().signal, agent: { session: { header: { cwd: root } } } },
		);
		const submit = net.calls[1];
		assert.equal(submit.auth, "Bearer settings-key");
		assert.equal(submit.body.model, "seedance-a");
		assert.equal(submit.body.duration, 5);
		assert.equal(submit.body.resolution, "720p");
		assert.equal(submit.body.ratio, "adaptive");
		assert.equal(submit.body.content[1].role, "reference_image");
		assert.match(submit.body.content[1].image_url.url, /^data:image\/png;base64,/);
		assert.equal(value.model, "seedance-a");
		assert.equal(value.taskId, "task-9");
		assert.match(value.savedTo, /haryai\/video-.*\.mp4$/);
		assert.equal((await readFile(value.savedTo)).byteLength, 8);
		assert.equal(value.url, undefined);
	} finally {
		net.restore();
		await rm(root, { recursive: true, force: true });
	}
});

test("generate_video refuses reference images on a model whose card takes none, before anything is sent", async () => {
	const tools = setup({ apiKey: "k" }, undefined);
	const frames = { id: "frames-only", kind: "video", resolutions: ["480p"], seconds: { min: 3, max: 45 }, references: { image: 0, video: 0, audio: 0, seconds: 0 }, audio: "always" };
	const net = stubGlobalFetch([() => json({ data: [frames] })]);
	try {
		await assert.rejects(
			tools.get("generate_video").execute({ prompt: "p", model: "frames-only", reference_images: ["https://x/y.png"] }, { signal: new AbortController().signal }),
			/takes no reference images: give the image as first_frame/,
		);
		assert.equal(net.calls.length, 1);
	} finally { net.restore(); }
});

test("generate_image refuses a model the key can't use, listing the ones it can", async () => {
	const tools = setup({ apiKey: "k" }, undefined);
	const net = stubGlobalFetch([() => json({ data: MODELS })]);
	try {
		await assert.rejects(tools.get("generate_image").execute({ prompt: "p", model: "nope" }, { signal: new AbortController().signal }), /Use one of: seedream-a/);
	} finally { net.restore(); }
});

test("generate_audio dubs a workspace video against a local gateway: data: URL, Ark body, every file saved", async () => {
	const { createServer } = await import("node:http");
	const root = await mkdtemp(join(tmpdir(), "dsh-haryai-"));
	await writeFile(join(root, "talk.mp4"), Buffer.from("000000186674797069736f6d00000200", "hex"));
	const seen = [];
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const base = `http://127.0.0.1:${server.address().port}`;
		if (req.url === "/v1/models") {
			res.end(JSON.stringify({ data: [{ id: "seed-audio-a", kind: "audio", references: { audio: 6, image: 1, video: 1 }, price: { perSecond: { t2a: 0.002, dubbing: 0.009 } } }] }));
		} else if (req.url === "/api/v3/contents/generations") {
			seen.push({ auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
			res.write("   \n  ");
			res.end(JSON.stringify({ id: "r1", content: { audios: [{ url: `${base}/f/a.mp3` }], video_url: `${base}/f/v.mp4`, subtitles: [{ format: "srt", url: `${base}/f/s.srt` }], subtitles_source: [{ format: "srt", url: `${base}/f/src.srt` }] }, usage: { duration_ms: 4086 } }));
		} else {
			res.setHeader("content-type", req.url.endsWith(".mp4") ? "video/mp4" : "application/octet-stream");
			res.end(req.url);
		}
	});
	await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
	try {
		const tools = setup({ apiKey: "k", baseURL: `http://127.0.0.1:${server.address().port}` }, undefined);
		const value = await tools.get("generate_audio").execute(
			{ dub_video: "talk.mp4", language: "ja", glossary: ["HaryAI=ハリーAI"], model: "seed-audio-a" },
			{ signal: new AbortController().signal, agent: { session: { header: { cwd: root } } } },
		);
		const body = seen[0].body;
		assert.equal(seen[0].auth, "Bearer k");
		assert.equal(body.content.length, 1);
		assert.equal(body.content[0].role, "dubbing_video");
		assert.match(body.content[0].video_url.url, /^data:video\/mp4;base64,/);
		assert.deepEqual(body.dubbing_config, { target_language: "ja", glossaries: [{ source: "HaryAI", target: "ハリーAI" }] });
		assert.deepEqual(body.include, ["video_url", "subtitles.srt", "subtitles_source.srt"]);
		assert.equal(value.task, "dubbing");
		assert.equal(value.billedSeconds, 5);
		assert.deepEqual(value.files.map((f) => f.kind), ["audio", "video", "subtitles", "source subtitles"]);
		assert.match(value.files[0].path, /haryai\/audio-.*\.mp3$/);
		assert.match(value.files[1].path, /haryai\/audio-video-.*\.mp4$/);
		assert.match(value.files[3].path, /audio-subtitles-source-.*\.srt$/);
		assert.equal(await readFile(value.files[2].path, "utf8"), "/f/s.srt");
	} finally {
		server.close();
		await rm(root, { recursive: true, force: true });
	}
});
