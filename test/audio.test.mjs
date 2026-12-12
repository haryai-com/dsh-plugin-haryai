// Seed Audio requests (lib/audio.js): the task from what is given, the body,
// references, and reading the answer of a local server that keeps the
// connection open with spaces and may send an error after a 200.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { DUBBING_LANGUAGES, audioBody, audioTask, billedSeconds, mediaReference, mediaTypeOf, replyFiles, runAudio } from "../lib/audio.js";

test("the task follows what is given, and impossible mixes are refused", () => {
	assert.equal(audioTask({ prompt: "A: \"hi\"" }), "t2a");
	assert.equal(audioTask({ prompt: "p", reference_audio: ["speaker://v"] }), "reference");
	assert.equal(audioTask({ prompt: "p", reference_image: "a.png" }), "reference");
	assert.equal(audioTask({ prompt: "p", video: "v.mp4", reference_audio: ["a.mp3"] }), "reference_video");
	assert.equal(audioTask({ dub_video: "v.mp4" }), "dubbing");
	assert.equal(audioTask({ separate_audio: "a.mp3", prompt: "voices, the rest" }), "separate");
	assert.throws(() => audioTask({}), /prompt is required/);
	assert.throws(() => audioTask({ dub_video: "v.mp4", prompt: "x" }), /Dubbing takes no prompt/);
	assert.throws(() => audioTask({ separate_audio: "a.mp3" }), /Separation needs a prompt/);
	assert.throws(() => audioTask({ prompt: "p", reference_image: "a.png", video: "v.mp4" }), /An image can't go/);
	assert.throws(() => audioTask({ dub_video: "v.mp4", reference_audio: ["a"] }), /take no references/);
});

test("the body: roles, include, dubbing config, checks", () => {
	const t2a = audioBody({ model: "m", task: "t2a", args: { prompt: "p", subtitles: true, speech_rate: 20 }, refs: {} });
	assert.deepEqual(t2a, { model: "m", content: [{ type: "text", text: "p" }], output_format: "mp3", include: ["subtitles.srt"], audio_config: { speech_rate: 20 } });
	const rv = audioBody({ model: "m", task: "reference_video", args: { prompt: "p" }, refs: { audio: ["speaker://v"], video: "https://x/v.mp4" } });
	assert.deepEqual(rv.content.map((c) => c.role ?? c.type), ["text", "reference_audio", "reference_video"]);
	assert.deepEqual(rv.include, ["video_url"]);
	const sep = audioBody({ model: "m", task: "separate", args: { prompt: "two" }, refs: { separate: "https://x/a.mp3" } });
	assert.equal(sep.content[1].role, "separate_audio");
	assert.equal(sep.include, undefined);
	const dub = audioBody({ model: "m", task: "dubbing", args: { language: "es-MX", dialogue_enhancement: "medium", subtitle_url: "https://x/s.srt" }, refs: { dub: "https://x/v.mp4" } });
	assert.deepEqual(dub.dubbing_config, { target_language: "es-MX", dialogue_enhancement: "medium", custom_subtitle: { format: "srt", url: "https://x/s.srt" } });
	assert.deepEqual(dub.include, ["video_url"]);
	assert.equal(DUBBING_LANGUAGES.length, 30);
	assert.throws(() => audioBody({ model: "m", task: "dubbing", args: { language: "xx" }, refs: { dub: "u" } }), /not a dubbing language/);
	assert.throws(() => audioBody({ model: "m", task: "dubbing", args: {}, refs: { dub: "u" } }), /language is required/);
	assert.throws(() => audioBody({ model: "m", task: "dubbing", args: { language: "en", subtitle_url: "https://x/s.srt", glossary: ["a=b"] }, refs: { dub: "u" } }), /can't go together/);
	assert.throws(() => audioBody({ model: "m", task: "separate", args: { prompt: "p", speech_rate: 10 }, refs: { separate: "u" } }), /doesn't apply/);
	assert.throws(() => audioBody({ model: "m", task: "t2a", args: { prompt: "p", speech_rate: 500 }, refs: {} }), /-50 to 100/);
	assert.throws(() => audioBody({ model: "m", task: "t2a", args: { prompt: "p", language: "en" }, refs: {} }), /dubbing \(dub_video\) only/);
	assert.throws(() => audioBody({ model: "m", task: "reference", args: { prompt: "p" }, refs: { audio: ["1", "2", "3", "4", "5", "6", "7"] } }), /up to 6/);
});

test("references: links, data: URLs and preset voices pass; workspace files become data: URLs; others are refused", async () => {
	const root = await mkdtemp(join(tmpdir(), "dsh-audio-"));
	try {
		await writeFile(join(root, "v.wav"), Buffer.concat([Buffer.from("RIFF\0\0\0\0WAVEfmt "), Buffer.alloc(8)]));
		await writeFile(join(root, "v.mp3"), Buffer.from("ID3\x04\0\0\0\0\0\0", "latin1"));
		await writeFile(join(root, "v.m4a"), Buffer.from("000000186674797069736f6d00000200", "hex"));
		await writeFile(join(root, "c.mov"), Buffer.from("00000014667479707174202000000000", "hex"));
		assert.equal(await mediaReference("https://x/a.mp3", "audio", root), "https://x/a.mp3");
		assert.equal(await mediaReference("speaker://zh_female_vv_uranus_bigtts", "audio", root), "speaker://zh_female_vv_uranus_bigtts");
		assert.match(await mediaReference("v.wav", "audio", root), /^data:audio\/wav;base64,/);
		assert.match(await mediaReference("v.mp3", "audio", root), /^data:audio\/mpeg;base64,/);
		assert.match(await mediaReference("c.mov", "video", root), /^data:video\/quicktime;base64,/);
		await assert.rejects(mediaReference("v.m4a", "audio", root), /not a wav or mp3 file/);
		await assert.rejects(mediaReference("file://voice-1", "audio", root), /Custom voices/);
		await assert.rejects(mediaReference("speaker://x", "video", root), /File not found/);
		await assert.rejects(mediaReference("/etc/hosts", "audio", root), /inside the session workspace/);
		assert.equal(mediaTypeOf(Buffer.from([0xff, 0xfb, 0x90, 0x00]), "audio"), "audio/mpeg");
	} finally { await rm(root, { recursive: true, force: true }); }
});

async function serve(handler, fn) {
	const server = createServer(handler);
	await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
	try { return await fn(`http://127.0.0.1:${server.address().port}`); }
	finally { server.close(); }
}

test("runAudio reads the JSON after the keepalive spaces; an error after a 200 or a 402 fails with a message", async () => {
	const ok = { id: "r", content: { audios: [{ url: "https://x/1.mp3", type: "speaker", description: "voices" }, { url: "https://x/2.mp3", type: "sfx" }] }, usage: { duration_ms: 16080 } };
	const reply = await serve((req, res) => { res.write("    \n"); setTimeout(() => res.end(JSON.stringify(ok)), 20); }, (base) => runAudio({ apiKey: "k", baseURL: base, body: { model: "m" } }));
	assert.equal(billedSeconds(reply), 17);
	assert.deepEqual(replyFiles(reply, "mp3").map((f) => [f.prefix, f.type]), [["audio-track1", "speaker"], ["audio-track2", "sfx"]]);
	await assert.rejects(serve((req, res) => { res.write("  "); res.end(JSON.stringify({ error: { code: "InvalidParameter", message: "no speech" } })); }, (base) => runAudio({ apiKey: "k", baseURL: base, body: {} })), /Audio failed \(200\): no speech/);
	await assert.rejects(serve((req, res) => { res.statusCode = 402; res.end(JSON.stringify({ error: { message: "Your balance has run out" } })); }, (base) => runAudio({ apiKey: "k", baseURL: base, body: {} })), /balance is too low/);
	await assert.rejects(runAudio({ apiKey: "k", baseURL: "http://127.0.0.1:1", body: {} }), /Nothing was sent/);
});
