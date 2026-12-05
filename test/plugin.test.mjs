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

test("registers three tools and reads the key from the credential when settings have none", async () => {
	const tools = setup({}, "cred-key");
	assert.deepEqual([...tools.keys()], ["haryai_models", "generate_video", "generate_image"]);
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
		await assert.rejects(tools.get("haryai_models").execute({}, { signal: new AbortController().signal }), /Settings, Plugins, dsh-haryai/);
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

test("generate_image refuses a model the key can't use, listing the ones it can", async () => {
	const tools = setup({ apiKey: "k" }, undefined);
	const net = stubGlobalFetch([() => json({ data: MODELS })]);
	try {
		await assert.rejects(tools.get("generate_image").execute({ prompt: "p", model: "nope" }, { signal: new AbortController().signal }), /Use one of: seedream-a/);
	} finally { net.restore(); }
});
