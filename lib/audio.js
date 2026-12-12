/**
 * Seed Audio through HaryAI for the DeepSeek Harness plugin: one request
 * does one task, which the roles of its content items decide (ModelArk's
 * synchronous POST /api/v3/contents/generations). No DSH imports here, so
 * tests run it with a stubbed server.
 *
 * The facts this file relies on are HaryAI's audio docs
 * (https://haryai.com/docs/audio.md):
 * - The answer comes in the same request: seconds for a short clip, about as
 *   long as the video for a dubbing. A long request is kept open with spaces
 *   before the JSON, and an error can still arrive after a 200, so the body
 *   is read either way. fetch gives up after five minutes without a reply,
 *   so this posts with node:https.
 * - Audio references are wav or mp3, as links, base64 data: URLs or preset
 *   voices (speaker://<voice id>); images and videos as links or data: URLs
 *   (the gateway stores a video sent as data and sends it upstream as a
 *   link). Custom voices (file://) aren't taken.
 * - Output links last 24 hours, so every file is saved at once.
 * - Billed: the seconds of audio made (a separation counts every track),
 *   rounded up, at the key's price for the task.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { HaryaiError, imageMediaType } from "./haryai.js";
import { DUBBING_LANGUAGES, MAX_SECONDS, REFS, TRACKS } from "./seed-audio.js";

export { DUBBING_LANGUAGES };
export const AUDIO_TIMEOUT_MS = 25 * 60 * 1000;
/** The gateway takes request bodies up to 128 MB; base64 grows a file by a third. */
const MAX_BODY_BYTES = 120 * 1024 * 1024;
const LIMITS = { audio: 15 * 1024 * 1024, separate: 90 * 1024 * 1024, image: 10 * 1024 * 1024, video: 90 * 1024 * 1024 };
const ENHANCEMENT = ["off", "low", "medium", "high"];
const FORMATS = ["mp3", "wav", "pcm", "ogg_opus"];

/** What a request does, from what it's given. */
export function audioTask(args) {
	const has = (v) => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && String(v).trim() !== "");
	if (has(args.dub_video) && has(args.separate_audio)) throw new HaryaiError("Give dub_video or separate_audio, not both");
	if (has(args.dub_video) || has(args.separate_audio)) {
		if (has(args.reference_audio) || has(args.reference_image) || has(args.video)) throw new HaryaiError("Dubbing and separation take no references");
		if (has(args.dub_video)) {
			if (has(args.prompt)) throw new HaryaiError("Dubbing takes no prompt: the video's own speech is translated into language");
			return "dubbing";
		}
		if (!has(args.prompt)) throw new HaryaiError("Separation needs a prompt saying which tracks to make");
		return "separate";
	}
	if (!has(args.prompt)) throw new HaryaiError("prompt is required: write out every line of dialogue and describe the sound");
	if (has(args.reference_image) && (has(args.reference_audio) || has(args.video))) throw new HaryaiError("An image can't go with reference audio or a video; use one or the other");
	if (has(args.video)) return "reference_video";
	if (has(args.reference_audio) || has(args.reference_image)) return "reference";
	return "t2a";
}

function containsPath(parent, child) {
	const rel = relative(parent, child);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The media type of an audio or video file from its first bytes. */
export function mediaTypeOf(data, kind) {
	const ascii = (from, to) => String.fromCharCode(...data.subarray(from, to));
	if (kind === "audio") {
		if (data.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return "audio/wav";
		if (data.length >= 3 && (ascii(0, 3) === "ID3" || (data[0] === 0xff && (data[1] & 0xe0) === 0xe0))) return "audio/mpeg";
		return undefined;
	}
	if (kind === "video") {
		if (data.length >= 12 && ascii(4, 8) === "ftyp") return ascii(8, 10) === "qt" ? "video/quicktime" : "video/mp4";
		return undefined;
	}
	return imageMediaType(data);
}

const KIND_WORDS = { audio: "a wav or mp3 file", video: "an mp4 or mov file", image: "a PNG, JPEG, WebP or GIF image" };

/**
 * One reference as the API takes it: an https or data: URL (and, for audio,
 * a preset voice speaker://<id>) passes through; anything else is a file
 * inside the session workspace, sent as a base64 data: URL.
 */
export async function mediaReference(ref, kind, workspaceRoot, signal, limit = LIMITS[kind]) {
	const value = String(ref ?? "").trim();
	if (value === "") throw new HaryaiError(`An ${kind} reference is empty`);
	if (/^file:\/\//i.test(value)) throw new HaryaiError("Custom voices (file://) aren't taken; use a preset voice (speaker://<voice id>) or the recording itself");
	if (/^https?:\/\//i.test(value) || new RegExp(`^data:${kind}/`, "i").test(value)) return value;
	if (kind === "audio" && /^speaker:\/\/\S+$/i.test(value)) return value;
	if (workspaceRoot === undefined) throw new HaryaiError(`Can't read ${value}: no session workspace`);
	const root = await realpath(resolve(workspaceRoot));
	let file;
	try { file = await realpath(isAbsolute(value) ? value : resolve(root, value)); }
	catch { throw new HaryaiError(`File not found: ${value}`); }
	if (!containsPath(root, file)) throw new HaryaiError(`The file must be inside the session workspace: ${value}`);
	const info = await stat(file);
	if (!info.isFile()) throw new HaryaiError(`Not a file: ${value}`);
	if (info.size > limit) throw new HaryaiError(`${value} is over ${Math.round(limit / 1024 / 1024)} MB; ${kind === "video" ? "pass a public https link instead" : "use a shorter file"}`);
	const data = new Uint8Array(await readFile(file, { signal }));
	const type = mediaTypeOf(data, kind);
	if (type === undefined) throw new HaryaiError(`${value} is not ${KIND_WORDS[kind]}${kind === "audio" ? "; convert it first, e.g. ffmpeg -i in.m4a out.mp3" : ""}`);
	return `data:${type};base64,${Buffer.from(data).toString("base64")}`;
}

function intIn(value, name, min, max) {
	if (value === undefined || value === null) return undefined;
	const n = Number(value);
	if (!Number.isInteger(n) || n < min || n > max) throw new HaryaiError(`${name} must be a whole number from ${min} to ${max}`);
	return n;
}

/**
 * The request body for one task. `refs` holds the references already turned
 * into URLs: { audio: [], image, video, separate, dub }.
 */
export function audioBody({ model, task, args, refs }) {
	const content = [];
	if (args.prompt && String(args.prompt).trim() !== "") content.push({ type: "text", text: String(args.prompt) });
	if ((refs.audio ?? []).length > REFS.audio) throw new HaryaiError(`${model} takes up to ${REFS.audio} reference audio clips`);
	for (const url of refs.audio ?? []) content.push({ type: "audio_url", audio_url: { url }, role: "reference_audio" });
	if (refs.image) content.push({ type: "image_url", image_url: { url: refs.image }, role: "reference_image" });
	if (refs.video) content.push({ type: "video_url", video_url: { url: refs.video }, role: "reference_video" });
	if (refs.separate) content.push({ type: "audio_url", audio_url: { url: refs.separate }, role: "separate_audio" });
	if (refs.dub) content.push({ type: "video_url", video_url: { url: refs.dub }, role: "dubbing_video" });

	const format = args.output_format ? String(args.output_format) : "mp3";
	if (!FORMATS.includes(format)) throw new HaryaiError(`output_format is one of ${FORMATS.join(", ")}`);
	const body = { model, content, output_format: format };

	const include = [];
	if (task === "reference_video" || task === "dubbing") include.push("video_url");
	if (task === "dubbing" && !args.subtitle_url) include.push("subtitles.srt", "subtitles_source.srt");
	else if (args.subtitles === true && task !== "dubbing") include.push("subtitles.srt");
	if (include.length) body.include = include;

	const speed = intIn(args.speech_rate, "speech_rate", -50, 100);
	if (speed !== undefined) {
		if (task === "dubbing" || task === "separate") throw new HaryaiError("speech_rate doesn't apply to dubbing or separation");
		body.audio_config = { speech_rate: speed };
	}

	if (task === "dubbing") {
		const language = String(args.language ?? "").trim();
		if (language === "") throw new HaryaiError(`language is required for dubbing, one of: ${DUBBING_LANGUAGES.join(", ")}`);
		if (!DUBBING_LANGUAGES.includes(language)) throw new HaryaiError(`${language} is not a dubbing language; use one of: ${DUBBING_LANGUAGES.join(", ")}`);
		body.dubbing_config = { target_language: language };
		if (args.dialogue_enhancement !== undefined && args.dialogue_enhancement !== null) {
			if (!ENHANCEMENT.includes(args.dialogue_enhancement)) throw new HaryaiError(`dialogue_enhancement is one of ${ENHANCEMENT.join(", ")}`);
			body.dubbing_config.dialogue_enhancement = args.dialogue_enhancement;
		}
		const glossary = args.glossary ?? [];
		if (args.subtitle_url) {
			if (!/^https:\/\//i.test(args.subtitle_url)) throw new HaryaiError("subtitle_url must be a public https link to an SRT file");
			if (glossary.length) throw new HaryaiError("subtitle_url and glossary can't go together: the subtitle file is already the translation");
			body.dubbing_config.custom_subtitle = { format: "srt", url: args.subtitle_url };
		}
		if (glossary.length > 20) throw new HaryaiError("glossary takes up to 20 terms");
		if (glossary.length) {
			body.dubbing_config.glossaries = glossary.map((term) => {
				const [source, target] = String(term).split("=");
				return target && target.trim() !== "" ? { source: source.trim(), target: target.trim() } : { source: source.trim() };
			});
		}
	} else if (args.language || args.glossary?.length || args.subtitle_url || args.dialogue_enhancement) {
		throw new HaryaiError("language, glossary, subtitle_url and dialogue_enhancement are for dubbing (dub_video) only");
	}
	return body;
}

/**
 * POST and wait however long the answer takes.
 * @returns {Promise<{ status: number, text: string }>}
 */
export function postLong(url, headers, body, { signal, timeoutMs = AUDIO_TIMEOUT_MS } = {}) {
	return new Promise((resolvePost, reject) => {
		const u = new URL(url);
		const req = (u.protocol === "http:" ? httpRequest : httpsRequest)(u, {
			method: "POST",
			headers: { ...headers, "content-length": Buffer.byteLength(body) },
		}, (res) => {
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => resolvePost({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
			res.on("error", reject);
		});
		// Whether the request got out: one that fails before that sent nothing.
		let sent = false;
		req.on("finish", () => { sent = true; });
		req.on("error", (error) => reject(Object.assign(error, { sent })));
		req.setTimeout(timeoutMs, () => req.destroy(new Error(`no answer in ${Math.round(timeoutMs / 60000)} minutes`)));
		const abort = () => req.destroy(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
		if (signal) {
			if (signal.aborted) { abort(); return; }
			signal.addEventListener("abort", abort, { once: true });
			req.on("close", () => signal.removeEventListener("abort", abort));
		}
		req.end(body);
	});
}

/**
 * Send one Seed Audio request and read its answer.
 * @returns {Promise<object>} the reply: content.audios[], content.video_url,
 *   content.subtitles[], content.subtitles_source[], usage.duration_ms
 */
export async function runAudio({ apiKey, baseURL, body, signal, post = postLong, timeoutMs }) {
	const text = JSON.stringify(body);
	if (Buffer.byteLength(text) > MAX_BODY_BYTES) throw new HaryaiError(`The request is ${Math.round(Buffer.byteLength(text) / 1024 / 1024)} MB; pass large files as public https links`);
	const url = `${String(baseURL).replace(/\/+$/, "")}/api/v3/contents/generations`;
	let res;
	try {
		res = await post(url, { "content-type": "application/json", authorization: `Bearer ${apiKey}` }, text, { signal, timeoutMs });
	} catch (error) {
		signal?.throwIfAborted();
		if (!error.sent) throw new HaryaiError(`Couldn't reach HaryAI (${error.message}). Nothing was sent; try again.`);
		throw new HaryaiError(`The connection dropped (${error.message}). The request may still have finished and been charged; check the usage on https://haryai.com/en/dashboard before sending it again.`);
	}
	let reply;
	try { reply = JSON.parse(res.text.trim()); }
	catch { throw new HaryaiError(`Audio failed (${res.status}): ${res.text.trim().slice(0, 300)}`, res.status); }
	if (res.status >= 400 || reply?.error) {
		const message = reply?.error?.message ?? JSON.stringify(reply?.error ?? reply).slice(0, 300);
		const why = res.status === 402 ? "the HaryAI balance is too low; top up on https://haryai.com/en/dashboard" : message;
		throw new HaryaiError(`Audio failed (${res.status}): ${why}. A failed request isn't charged.`, res.status);
	}
	const audios = reply?.content?.audios;
	if (!Array.isArray(audios) || audios.length === 0) throw new HaryaiError(`The reply had no audio: ${JSON.stringify(reply).slice(0, 300)}`);
	return reply;
}

/** Every file of a reply, in order: audio (one per track), video, subtitles. */
export function replyFiles(reply, format) {
	const ext = format === "ogg_opus" ? ".ogg" : `.${format}`;
	const files = [];
	const audios = reply.content?.audios ?? [];
	for (const [i, a] of audios.entries()) {
		files.push({ kind: "audio", url: a.url, ext, prefix: audios.length > 1 ? `audio-track${i + 1}` : "audio", ...(a.type ? { type: a.type } : {}), ...(a.description ? { description: a.description } : {}) });
	}
	const video = reply.content?.video_url;
	const videoUrl = typeof video === "string" ? video : video?.url;
	if (videoUrl) files.push({ kind: "video", url: videoUrl, ext: ".mp4", prefix: "audio-video" });
	for (const s of reply.content?.subtitles ?? []) files.push({ kind: "subtitles", url: s.url, ext: `.${s.format || "srt"}`, prefix: "audio-subtitles" });
	for (const s of reply.content?.subtitles_source ?? []) files.push({ kind: "source subtitles", url: s.url, ext: `.${s.format || "srt"}`, prefix: "audio-subtitles-source" });
	return files.filter((f) => typeof f.url === "string" && f.url !== "");
}

/** The seconds a reply is billed: usage.duration_ms rounded up. */
export function billedSeconds(reply) {
	return Math.ceil((Number(reply?.usage?.duration_ms) || 0) / 1000);
}

export { MAX_SECONDS, TRACKS };
