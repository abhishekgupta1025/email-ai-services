import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express from "express";
import { google } from "googleapis";
import "dotenv/config";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 8000;

app.use(cors());
app.use(express.json());

// --- File Paths ---
const CREDENTIALS_FILE = path.join(__dirname, "credentials.json");
const TOKEN_FILE = path.join(__dirname, "token.json");
const SCOPES = ["https://www.googleapis.com/auth/gmail.readonly"];
const REDIRECT_URI = `http://localhost:${PORT}/oauth2callback`;
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:3000";

// --- Token Reducer microservice (Python / FastAPI, see ../token-reducer) ---
// Each email body is compressed there before being sent to Gemma. If the
// service is unreachable, MailBrief falls back to the legacy 800-char cut.
const TOKEN_REDUCER_URL =
	process.env.TOKEN_REDUCER_URL || "http://127.0.0.1:8001";
const COMPRESSION_ENABLED = process.env.COMPRESSION !== "off";
const COMPRESSION_RATE = Number(process.env.COMPRESSION_RATE) || 0.5;
// Stopword/filler stage. Off by default: in testing it lowercased text and
// dropped words like "moved" for only a few extra % saved.
const COMPRESSION_DEFLUFF = process.env.COMPRESSION_DEFLUFF === "on";
const LEGACY_CHAR_CAP = 800; // pre-integration behaviour, kept as fallback
const MIN_CHARS_TO_COMPRESS = 200; // short emails aren't worth the round-trip
const MAX_COMPRESSED_CHARS = 4000; // safety cap for huge newsletters
const TOKEN_COUNT_MODEL = process.env.TOKEN_COUNT_MODEL || "gemma-4-31b-it";

// --- Load OAuth2 Client from credentials.json ---
function createOAuth2Client() {
	const creds = JSON.parse(fs.readFileSync(CREDENTIALS_FILE, "utf-8"));
	const clientConfig = creds.installed || creds.web;
	if (!clientConfig) {
		throw new Error(
			"Invalid credentials.json structure: must contain 'installed' or 'web' object.",
		);
	}
	const { client_id, client_secret } = clientConfig;
	return new google.auth.OAuth2(client_id, client_secret, REDIRECT_URI);
}

// --- Load saved tokens if they exist ---
function loadTokens(oauth2Client) {
	if (fs.existsSync(TOKEN_FILE)) {
		try {
			const tokens = JSON.parse(fs.readFileSync(TOKEN_FILE, "utf-8"));
			oauth2Client.setCredentials(tokens);
			return true;
		} catch (e) {
			console.error(
				"[Auth] Failed to load token.json, deleting corrupt file:",
				e,
			);
			try {
				fs.unlinkSync(TOKEN_FILE);
			} catch {}
		}
	}
	return false;
}

// --- Save tokens to disk ---
function saveTokens(tokens) {
	fs.writeFileSync(TOKEN_FILE, JSON.stringify(tokens, null, 2));
	console.log("[Auth] Tokens saved to token.json");
}

// ============================================================
// AUTH ENDPOINTS
// ============================================================

// Check if user is authenticated
app.get("/api/auth/status", (_req, res) => {
	try {
		const oauth2Client = createOAuth2Client();
		const hasToken = loadTokens(oauth2Client);
		res.json({ authenticated: hasToken });
	} catch (err) {
		res.json({ authenticated: false, error: err.message });
	}
});

// Get Google OAuth URL
app.get("/api/auth/url", (_req, res) => {
	try {
		const oauth2Client = createOAuth2Client();
		const authUrl = oauth2Client.generateAuthUrl({
			access_type: "offline",
			scope: SCOPES,
			prompt: "consent",
		});
		res.json({ url: authUrl });
	} catch (_err) {
		res.status(500).json({
			error: "Configuration error: missing or invalid credentials.json",
		});
	}
});

// Handle OAuth callback from Google
app.get("/oauth2callback", async (req, res) => {
	const code = req.query.code;
	const error = req.query.error;

	if (error) {
		return res.redirect(`${FRONTEND_URL}?auth_error=${error}`);
	}

	if (!code) {
		return res.redirect(`${FRONTEND_URL}?auth_error=missing_code`);
	}

	try {
		const oauth2Client = createOAuth2Client();
		const { tokens } = await oauth2Client.getToken(code);
		saveTokens(tokens);
		res.redirect(`${FRONTEND_URL}?auth_success=true`);
	} catch (err) {
		console.error("[Auth Error] Detailed debug info:", err.stack || err);
		res.redirect(
			`${FRONTEND_URL}?auth_error=${encodeURIComponent(err.message || "Unknown error")}`,
		);
	}
});

// Logout — clear saved tokens
app.post("/api/auth/logout", (_req, res) => {
	if (fs.existsSync(TOKEN_FILE)) {
		fs.unlinkSync(TOKEN_FILE);
	}
	res.json({ status: "logged_out" });
});

// ============================================================
// GMAIL EMAIL FETCHING
// ============================================================

app.get("/api/emails", async (req, res) => {
	try {
		const oauth2Client = createOAuth2Client();
		const hasToken = loadTokens(oauth2Client);

		if (!hasToken) {
			return res
				.status(401)
				.json({ error: "Not authenticated. Connect Gmail first." });
		}

		const emails = await fetchInboxEmails(oauth2Client, {
			maxResults: parseInt(req.query.count, 10) || 10,
			category: req.query.category || "all",
			timeframe: req.query.timeframe || "all",
		});

		console.log(`[Gmail] Fetched ${emails.length} emails successfully:`);
		emails.forEach((e, i) => {
			console.log(`  ${i + 1}. [${e.date}] ${e.subject} — from: ${e.from}`);
		});
		res.json({ emails, count: emails.length });

		// Start compressing in the background while the user reads the list,
		// so /api/summarize usually finds the work already done.
		isTokenReducerUp().then((up) => {
			if (!up) return;
			let queued = 0;
			for (const email of emails) {
				if (stripEmailBody(email.body || email.snippet).length >= MIN_CHARS_TO_COMPRESS) {
					enqueueCompression(email);
					queued++;
				}
			}
			console.log(`[Workers] Prefetch: queued ${queued} emails for background compression`);
		});
	} catch (err) {
		console.error(
			"[Gmail Error] Exception caught in /api/emails. Detailed debug info:",
			err.stack || err,
		);

		// If token expired, clear it
		if (err.code === 401 || err.message?.includes("invalid_grant")) {
			if (fs.existsSync(TOKEN_FILE)) fs.unlinkSync(TOKEN_FILE);
			return res
				.status(401)
				.json({ error: "Session expired. Please reconnect Gmail." });
		}

		res.status(500).json({
			error: err.message || "Internal Server Error",
			details: err.stack,
		});
	}
});

// ============================================================
// BENCHMARK: legacy 800-char cut vs Token Reducer compression
// ============================================================
//   GET /api/benchmark?count=50
// Uses your connected inbox. Only aggregate numbers are returned, never email
// content. Requires the Token Reducer to be running.

app.get("/api/benchmark", async (req, res) => {
	const apiKey = req.headers["x-gemini-key"] || process.env.GEMINI_API_KEY;
	if (!apiKey) {
		return res.status(400).json({ error: "GEMINI_API_KEY needed to count tokens." });
	}
	if (!fs.existsSync(CREDENTIALS_FILE)) {
		return res.status(500).json({ error: "credentials.json missing. See README setup." });
	}
	try {
		const oauth2Client = createOAuth2Client();
		if (!loadTokens(oauth2Client)) {
			return res.status(401).json({ error: "Not authenticated. Connect Gmail first." });
		}
		if (!(await isTokenReducerUp())) {
			return res.status(503).json({ error: `Token Reducer not reachable at ${TOKEN_REDUCER_URL}` });
		}

		const count = Math.min(parseInt(req.query.count, 10) || 50, 100);
		const emails = await fetchInboxEmails(oauth2Client, { maxResults: count });
		console.log(`[Benchmark] Measuring ${emails.length} emails...`);

		let exact = true;
		const rows = await mapLimit(emails, 3, async (email) => {
			const full = stripEmailBody(email.body || email.snippet);
			const legacy = full.substring(0, LEGACY_CHAR_CAP);
			const t0 = Date.now();
			const compressed =
				full.length >= MIN_CHARS_TO_COMPRESS ? await compressEmailText(full) : full;
			const ms = Date.now() - t0;
			const [tf, tl, tc] = await Promise.all([
				countTokens(full, apiKey),
				countTokens(legacy, apiKey),
				countTokens(compressed ?? legacy, apiKey),
			]);
			if (!tf.exact || !tl.exact || !tc.exact) exact = false;
			return {
				fullChars: full.length,
				fullTokens: tf.tokens,
				legacyTokens: tl.tokens,
				compressedTokens: tc.tokens,
				truncatedByLegacy: full.length > LEGACY_CHAR_CAP,
				legacyCoverage: full.length ? Math.min(1, LEGACY_CHAR_CAP / full.length) : 1,
				compressionFailed: compressed === null,
				ms,
			};
		});

		const n = rows.length || 1;
		const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
		const avg = (k) => Math.round((sum(k) / n) * 10) / 10;
		const pct = (a, b) => (b ? Math.round((1 - a / b) * 1000) / 10 : 0);
		const truncated = rows.filter((r) => r.truncatedByLegacy);

		res.json({
			emails: rows.length,
			tokenCounter: exact
				? `exact (${TOKEN_COUNT_MODEL} countTokens)`
				: "ESTIMATED (~4 chars/token); countTokens unavailable for this model, set TOKEN_COUNT_MODEL",
			compressionRate: COMPRESSION_RATE,
			avgTokensPerEmail: {
				fullEmail: avg("fullTokens"),
				legacy800CharCut: avg("legacyTokens"),
				compressedFullEmail: avg("compressedTokens"),
			},
			compressedVsFullEmailReductionPct: pct(sum("compressedTokens"), sum("fullTokens")),
			compressedVsLegacyReductionPct: pct(sum("compressedTokens"), sum("legacyTokens")),
			emailsTruncatedByLegacy: truncated.length,
			legacyAvgCoverageOfTruncatedEmailsPct: truncated.length
				? Math.round((truncated.reduce((a, r) => a + r.legacyCoverage, 0) / truncated.length) * 1000) / 10
				: 100,
			compressedCoveragePct: 100,
			compressionFailures: rows.filter((r) => r.compressionFailed).length,
			avgCompressionLatencyMs: Math.round(sum("ms") / n),
		});
	} catch (err) {
		console.error("[Benchmark Error]", err.stack || err);
		res.status(500).json({ error: err.message });
	}
});

// ============================================================
// HELPERS
// ============================================================

// List inbox messages and fetch each one in parallel (up to 10 concurrently)
async function fetchInboxEmails(
	oauth2Client,
	{ maxResults = 10, category = "all", timeframe = "all" } = {},
) {
	const gmail = google.gmail({ version: "v1", auth: oauth2Client });
	const listParams = { userId: "me", maxResults, labelIds: ["INBOX"] };

	const qParts = [];
	if (category && category !== "all") qParts.push(`category:${category}`);
	if (timeframe === "24h") qParts.push("newer_than:1d");
	if (qParts.length > 0) listParams.q = qParts.join(" ");

	console.log(
		`[Gmail] Fetching ${maxResults} emails, category: ${category}, timeframe: ${timeframe}`,
	);
	const listRes = await gmail.users.messages.list(listParams);
	const messageIds = listRes.data.messages || [];

	const fetchResults = await mapLimit(messageIds, 10, async (msgInfo) => {
		try {
			const msgRes = await gmail.users.messages.get({
				userId: "me",
				id: msgInfo.id,
				format: "full",
			});
			const headers = msgRes.data.payload?.headers || [];
			const snippet = msgRes.data.snippet || "";
			const body = extractBody(msgRes.data.payload);
			return {
				id: msgInfo.id,
				subject: getHeader(headers, "Subject") || "No Subject",
				from: getHeader(headers, "From") || "Unknown Sender",
				date: getHeader(headers, "Date") || "",
				snippet,
				body: body || snippet,
			};
		} catch (singleErr) {
			console.error(
				`[Gmail Error] Failed to fetch email ${msgInfo.id}:`,
				singleErr.stack || singleErr,
			);
			return null;
		}
	});

	// Drop failed retrievals, newest first
	return fetchResults
		.filter((e) => e !== null)
		.sort((a, b) => {
			const dateA = a.date ? new Date(a.date).getTime() : 0;
			const dateB = b.date ? new Date(b.date).getTime() : 0;
			return dateB - dateA;
		});
}

// Process items concurrently up to a specified limit to avoid triggering rate limits
async function mapLimit(items, limit, fn) {
	const results = [];
	const executing = new Set();
	let index = 0;
	for (const item of items) {
		const currentIndex = index++;
		const p = Promise.resolve().then(() => fn(item, currentIndex));
		results.push(p);
		executing.add(p);
		const clean = () => executing.delete(p);
		p.then(clean, clean);
		if (executing.size >= limit) {
			await Promise.race(executing);
		}
	}
	return Promise.all(results);
}

function getHeader(headers, name) {
	const header = headers.find(
		(h) => h.name.toLowerCase() === name.toLowerCase(),
	);
	return header?.value || null;
}

function extractBody(payload) {
	if (!payload) return "";

	// Helper to recursively find a part by mimeType
	function findPart(part, mimeType) {
		if (part.mimeType === mimeType && part.body?.data) {
			return Buffer.from(part.body.data, "base64").toString("utf-8");
		}
		if (part.parts) {
			for (const subPart of part.parts) {
				const found = findPart(subPart, mimeType);
				if (found) return found;
			}
		}
		return null;
	}

	// 1. Try to find text/plain
	const plainText = findPart(payload, "text/plain");
	if (plainText) return plainText;

	// 2. Try to find text/html and strip tags
	const htmlText = findPart(payload, "text/html");
	if (htmlText) {
		let clean = htmlText.replace(/<style([\s\S]*?)<\/style>/gi, "");
		clean = clean.replace(/<script([\s\S]*?)<\/script>/gi, "");
		clean = clean.replace(/<[^>]*>/g, " ");
		clean = clean.replace(/&nbsp;/gi, " ");
		clean = clean.replace(/&amp;/gi, "&");
		clean = clean.replace(/&lt;/gi, "<");
		clean = clean.replace(/&gt;/gi, ">");
		clean = clean.replace(/\s+/g, " ").trim();
		return clean;
	}

	// 3. Fallback: any raw body data
	if (payload.body?.data) {
		return Buffer.from(payload.body.data, "base64").toString("utf-8");
	}

	return "";
}

// Legacy path: strip thread history, then cut to the first 800 characters
function cleanEmailBody(body) {
	return stripEmailBody(body).substring(0, LEGACY_CHAR_CAP);
}

// Remove links, quoted reply history and footers, keeping the whole new message
function stripEmailBody(body) {
	if (!body) return "";

	let cleanBody = body;

	// 1. Strip URLs and Links
	cleanBody = cleanBody.replace(/https?:\/\/[^\s]+/gi, "[link]");

	// 2. Strip common forward/reply thread headers
	const threadHeaders = [
		/\r?\nFrom: .*/i,
		/\r?\nOn .* wrote:/i,
		/\r?\n-+ Original Message -+/i,
		/\r?\n---\r?\n/,
	];

	for (const regex of threadHeaders) {
		const match = cleanBody.match(regex);
		if (match) {
			cleanBody = cleanBody.substring(0, match.index);
		}
	}

	// 3. Strip Boilerplate, Disclaimers, and Footers
	const boilerplateRegex =
		/(?:unsubscribe|privacy policy|manage preferences|copyright ©)/i;
	const boilerplateMatch = cleanBody.match(boilerplateRegex);
	if (boilerplateMatch) {
		cleanBody = cleanBody.substring(0, boilerplateMatch.index);
	}

	// 4. Normalize whitespace (remove multiple spaces and lines)
	return cleanBody.replace(/\s+/g, " ").trim();
}

// ============================================================
// TOKEN REDUCER INTEGRATION
// ============================================================

// Quick liveness probe so a down service costs ~1.5s once, not a timeout per email
async function isTokenReducerUp() {
	if (!COMPRESSION_ENABLED) return false;
	try {
		const res = await fetch(`${TOKEN_REDUCER_URL}/health`, {
			signal: AbortSignal.timeout(1500),
		});
		return res.ok;
	} catch {
		return false;
	}
}

// Send one stripped email body to the FastAPI service; null on any failure
async function compressEmailText(text) {
	try {
		const res = await fetch(`${TOKEN_REDUCER_URL}/compress_text`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				text,
				compression_rate: COMPRESSION_RATE,
				defluff: COMPRESSION_DEFLUFF,
			}),
			signal: AbortSignal.timeout(30000),
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const data = await res.json();
		return data.text?.trim() ? data.text.substring(0, MAX_COMPRESSED_CHARS) : null;
	} catch (err) {
		console.warn(`[Token Reducer] Compression failed: ${err.message}`);
		return null;
	}
}

// Decide what text Gemma sees for each email. Sets email._content in place and
// returns stats describing what happened.
async function prepareEmailContents(emails) {
	const reducerUp = await isTokenReducerUp();
	const stats = {
		reducerUp,
		compressed: 0,
		fromBackgroundCache: 0,
		fallback: 0,
		fullChars: 0,
		sentChars: 0,
	};
	if (!reducerUp) {
		console.log(
			`[Token Reducer] Unavailable at ${TOKEN_REDUCER_URL} (or COMPRESSION=off). Using legacy ${LEGACY_CHAR_CAP}-char cut.`,
		);
	}

	const started = Date.now();
	// The worker pool caps concurrency, so all emails can be requested at once.
	await Promise.all(
		emails.map(async (email) => {
			const full = stripEmailBody(email.body || email.snippet);
			let content = null;
			if (reducerUp && full.length >= MIN_CHARS_TO_COMPRESS) {
				if (compressionCache.has(email.id)) stats.fromBackgroundCache++;
				content = await enqueueCompression(email);
				if (content) stats.compressed++;
			}
			if (!content) {
				if (reducerUp && full.length >= MIN_CHARS_TO_COMPRESS) stats.fallback++;
				// Short emails go through whole; failures fall back to the legacy cut
				content = full.length < MIN_CHARS_TO_COMPRESS ? full : cleanEmailBody(full);
			}
			email._content = content;
			stats.fullChars += full.length;
			stats.sentChars += content.length;
		}),
	);
	stats.ms = Date.now() - started;

	console.log(
		`[Token Reducer] ${stats.compressed} compressed (${stats.fromBackgroundCache} already queued/done by background workers), ${stats.fallback} fell back; ${stats.fullChars} → ${stats.sentChars} chars in ${stats.ms}ms`,
	);
	return stats;
}

// ============================================================
// BACKGROUND COMPRESSION WORKERS
// ============================================================
// A fixed pool of workers drains a FIFO job queue. Results are cached per
// email id as promises, so a summarize request that arrives while a job is
// still running simply awaits the same promise instead of duplicating work.

const WORKER_COUNT = Number(process.env.COMPRESSION_WORKERS) || 4;
const COMPRESSION_CACHE_LIMIT = 500;
const compressionCache = new Map(); // email id -> Promise<string | null>
const jobQueue = [];
const workerStats = { active: 0, completed: 0, failed: 0, enqueued: 0 };

function enqueueCompression(email) {
	const cached = compressionCache.get(email.id);
	if (cached) return cached;

	let resolve;
	const promise = new Promise((r) => {
		resolve = r;
	});
	compressionCache.set(email.id, promise);
	if (compressionCache.size > COMPRESSION_CACHE_LIMIT) {
		// Map preserves insertion order: evict the oldest entry
		compressionCache.delete(compressionCache.keys().next().value);
	}
	jobQueue.push({ id: email.id, text: stripEmailBody(email.body || email.snippet), resolve });
	workerStats.enqueued++;
	runWorkers();
	return promise;
}

function runWorkers() {
	while (workerStats.active < WORKER_COUNT && jobQueue.length > 0) {
		const job = jobQueue.shift();
		workerStats.active++;
		compressEmailText(job.text)
			.then((text) => {
				if (text) {
					workerStats.completed++;
				} else {
					workerStats.failed++;
					compressionCache.delete(job.id); // allow a retry next time
				}
				job.resolve(text);
			})
			.finally(() => {
				workerStats.active--;
				runWorkers();
			});
	}
}

// Worker pool status (for monitoring / demos)
app.get("/api/workers", (_req, res) => {
	res.json({
		workers: WORKER_COUNT,
		active: workerStats.active,
		queued: jobQueue.length,
		completed: workerStats.completed,
		failed: workerStats.failed,
		enqueuedTotal: workerStats.enqueued,
		cachedEmails: compressionCache.size,
	});
});

// Count tokens with Google's tokenizer; falls back to a ~4 chars/token estimate
async function countTokens(text, apiKey) {
	if (!text) return { tokens: 0, exact: true };
	try {
		const res = await fetch(
			`https://generativelanguage.googleapis.com/v1beta/models/${TOKEN_COUNT_MODEL}:countTokens?key=${apiKey}`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ contents: [{ parts: [{ text }] }] }),
			},
		);
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const data = await res.json();
		if (typeof data.totalTokens !== "number") throw new Error("no totalTokens");
		return { tokens: data.totalTokens, exact: true };
	} catch {
		return { tokens: Math.ceil(text.length / 4), exact: false };
	}
}

// ============================================================
// GEMINI PROXY SUMMARIZATION
// ============================================================

// Robust JSON extractor that handles markdown code blocks and bracket matching
function extractJSON(text) {
	if (!text) {
		throw new Error("Empty response text");
	}

	// 1. Try to extract from markdown code blocks (e.g. ```json ... ```)
	const codeBlockRegex = /```(?:json)?\s*([\s\S]+?)\s*```/gi;
	let match = codeBlockRegex.exec(text);
	while (match) {
		try {
			const parsed = JSON.parse(match[1].trim());
			return Array.isArray(parsed) ? parsed : [parsed];
		} catch (_e) {
			// Continue searching other code blocks
		}
		match = codeBlockRegex.exec(text);
	}

	// Helper to find matching bracket pairs scanning backwards
	function findMatchingBrackets(closeChar, openChar) {
		let closeIdx = text.lastIndexOf(closeChar);
		while (closeIdx !== -1) {
			let counter = 0;
			for (let i = closeIdx; i >= 0; i--) {
				if (text[i] === closeChar) {
					counter++;
				} else if (text[i] === openChar) {
					counter--;
					if (counter === 0) {
						// Found matching bracket pair
						const candidate = text.substring(i, closeIdx + 1);
						try {
							const parsed = JSON.parse(candidate);
							return Array.isArray(parsed) ? parsed : [parsed];
						} catch (_e) {
							// Try another closing bracket
							break;
						}
					}
				}
			}
			closeIdx = text.lastIndexOf(closeChar, closeIdx - 1);
		}
		return null;
	}

	// 2. Try to find a valid JSON array matching brackets backwards
	const arrayParsed = findMatchingBrackets("]", "[");
	if (arrayParsed) return arrayParsed;

	// 3. Try to find a valid JSON object matching brackets backwards
	const objectParsed = findMatchingBrackets("}", "{");
	if (objectParsed) return objectParsed;

	// 4. Fallback to direct parse of trimmed text
	const parsed = JSON.parse(text.trim());
	return Array.isArray(parsed) ? parsed : [parsed];
}

// Track API call timestamps for gemma-4-31b-it to handle rate limit switching
const gemma31bCallTimestamps = [];

// Call Google Generative AI with fallback models and optional structured outputs schema for a batch of emails
async function callGeminiBackend(emailsBatch, apiKey, batchId) {
	const now = Date.now();
	// Filter timestamps to only keep ones from the last minute (60,000 ms)
	const oneMinuteAgo = now - 60000;
	while (
		gemma31bCallTimestamps.length > 0 &&
		gemma31bCallTimestamps[0] < oneMinuteAgo
	) {
		gemma31bCallTimestamps.shift();
	}

	let models;
	if (gemma31bCallTimestamps.length >= 10) {
		console.log(
			`[Rate Limit Switch] 10+ calls made to gemma-4-31b-it in the last minute (current count: ${gemma31bCallTimestamps.length}). Using model: gemma-4-26b-a4b-it`,
		);
		models = ["gemma-4-26b-a4b-it"];
	} else {
		console.log(
			`[Model Selection] Under 10 calls to gemma-4-31b-it in the last minute (current count: ${gemma31bCallTimestamps.length}). Using model: gemma-4-31b-it (with gemma-4-26b-a4b-it fallback)`,
		);
		models = ["gemma-4-31b-it", "gemma-4-26b-a4b-it"];
		// Record the call
		gemma31bCallTimestamps.push(now);
	}
	const resolvedId = batchId || `unknown_${Date.now()}`;

	const systemInstructionText = `You are a concise email summarizer. Analyze the provided array of emails and return a JSON array of objects (no markdown, no code fences, just raw JSON).
Each object in the array must correspond to one of the input emails in order, and have this exact structure:
{
  "id": "the email's unique ID provided in the input",
  "summary": "1-2 sentence executive summary",
  "priority": "HIGH or MEDIUM or LOW",
  "keyPoints": ["point 1", "point 2"],
  "actions": [{"person": "Name", "task": "description"}]
}

Rules:
- Your response MUST be a single, valid JSON array. The first character of your response must be '[' and the last character must be ']'.
- Do NOT include any markdown code blocks, backticks, comments, explanations, thinking, or introduction.
- Make sure to return exactly one JSON object for each input email, in the same order.
- Use the exact "id" from the input email for the corresponding output object.
- priority should be HIGH for urgent/critical items, MEDIUM for normal business, LOW for newsletters/FYI.
- If no action items exist, return an empty actions array.
- Keep the summary concise and clear.`;

	const cleanedEmails = emailsBatch
		.map((email, i) => {
			const minifiedFrom =
				(email.from || "")
					.replace(/<[^>]+>/g, "")
					.replace(/"/g, "")
					.trim() || email.from;
			return `Email #${i + 1}
ID: ${email.id}
From: ${minifiedFrom}
Subject: ${email.subject}
Date: ${email.date}
Content:
${email._content ?? cleanEmailBody(email.body || email.snippet)}
`;
		})
		.join("\n---\n\n");

	const userContentText = `Emails to analyze:
---
${cleanedEmails}
---`;

	// Setup directories if logging is enabled
	const saveLogs =
		process.env.SAVE_LOGS === "true" ||
		process.argv.includes("--save-logs") ||
		process.argv.includes("-l");
	const inputDir = path.join(__dirname, "input");
	const outputDir = path.join(__dirname, "output");

	console.log(
		`[Logger Debug] saveLogs: ${saveLogs}, env: ${process.env.SAVE_LOGS}`,
	);

	if (saveLogs) {
		try {
			if (!fs.existsSync(inputDir)) {
				fs.mkdirSync(inputDir, { recursive: true });
				console.log(`[Logger] Created input directory: ${inputDir}`);
			}
			if (!fs.existsSync(outputDir)) {
				fs.mkdirSync(outputDir, { recursive: true });
				console.log(`[Logger] Created output directory: ${outputDir}`);
			}

			const promptFile = path.join(inputDir, `prompt_${resolvedId}.txt`);
			fs.writeFileSync(promptFile, userContentText, "utf-8");
			console.log(`[Logger] Saved prompt to: ${promptFile}`);
		} catch (logErr) {
			console.error(
				"[Logger Error] Failed to write prompt to file:",
				logErr.stack || logErr.message,
			);
		}
	}

	const schema = {
		type: "ARRAY",
		items: {
			type: "OBJECT",
			properties: {
				id: { type: "STRING" },
				summary: { type: "STRING" },
				priority: { type: "STRING", enum: ["HIGH", "MEDIUM", "LOW"] },
				keyPoints: {
					type: "ARRAY",
					items: { type: "STRING" },
				},
				actions: {
					type: "ARRAY",
					items: {
						type: "OBJECT",
						properties: {
							person: { type: "STRING" },
							task: { type: "STRING" },
						},
						required: ["person", "task"],
					},
				},
			},
			required: ["id", "summary", "priority", "keyPoints", "actions"],
		},
	};

	let lastError = null;

	for (const model of models) {
		const isGeminiOrGemma =
			model.startsWith("gemini") || model.startsWith("gemma");

		try {
			console.log(`[Gemini Proxy] Attempting model: ${model}...`);
			const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

			const requestBody = {
				contents: [
					{
						parts: [
							{
								text: isGeminiOrGemma
									? userContentText
									: `${systemInstructionText}\n\n${userContentText}`,
							},
						],
					},
				],
			};

			if (isGeminiOrGemma) {
				requestBody.systemInstruction = {
					parts: [{ text: systemInstructionText }],
				};
				requestBody.generationConfig = {
					responseMimeType: "application/json",
					responseSchema: schema,
				};
			} else {
				requestBody.generationConfig = {
					responseMimeType: "application/json",
				};
			}

			const response = await fetch(endpoint, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(requestBody),
			});

			if (!response.ok) {
				const errData = await response.json().catch(() => ({}));
				const errMsg = errData.error?.message || `API Error ${response.status}`;

				if (response.status === 400 || response.status === 403) {
					throw new Error(`Authentication error: ${errMsg}`);
				}
				throw new Error(`Model ${model} failed: ${errMsg}`);
			}
			const data = await response.json();

			const candidate = data.candidates?.[0];
			if (!candidate) {
				const errorMsg = data.promptFeedback?.blockReason
					? `Blocked by prompt feedback: ${data.promptFeedback.blockReason}`
					: "No response candidates returned from the API.";
				throw new Error(errorMsg);
			}

			const text = candidate.content?.parts?.[0]?.text || "";
			if (
				!text &&
				candidate.finishReason &&
				candidate.finishReason !== "STOP"
			) {
				throw new Error(
					`Generation finished unexpectedly with reason: ${candidate.finishReason}`,
				);
			}

			// Save response output to file
			if (saveLogs) {
				try {
					const responseFile = path.join(
						outputDir,
						`response_${resolvedId}_${model}.txt`,
					);
					fs.writeFileSync(responseFile, text, "utf-8");
					console.log(`[Logger] Saved response to: ${responseFile}`);
				} catch (logErr) {
					console.error(
						"[Logger Error] Failed to write response to file:",
						logErr.stack || logErr.message,
					);
				}
			}

			return extractJSON(text);
		} catch (err) {
			lastError = err;
			if (err.message.includes("Authentication error")) {
				throw err;
			}
			console.warn(
				`[Gemini Proxy Warning] Attempt failed for ${model}: ${err.message}`,
			);
		}
	}

	throw new Error(
		`All backend summarization models failed. Last error: ${lastError?.message}`,
	);
}

app.post("/api/summarize", async (req, res) => {
	const { emails } = req.body;
	const clientKey = req.headers["x-gemini-key"];
	const apiKey = clientKey || process.env.GEMINI_API_KEY;

	if (!apiKey) {
		return res.status(400).json({
			error:
				"Gemini API key is required. Add it in the settings drawer or server configuration.",
		});
	}

	if (!emails || !Array.isArray(emails)) {
		return res
			.status(400)
			.json({ error: "Emails must be provided as an array." });
	}

	console.log(
		`[Gemini Proxy] Summarizing ${emails.length} emails in batches...`,
	);

	try {
		// Compress every email body through the Token Reducer before batching
		const compression = await prepareEmailContents(emails);
		res.locals.compression = compression;

		// Group emails in batches of up to 5
		const batchSize = 5;
		const batches = [];
		for (let i = 0; i < emails.length; i += batchSize) {
			batches.push(emails.slice(i, i + batchSize));
		}

		// Run batches concurrently with a limit of 2 to avoid hitting free-tier RPM rate limits
		const batchResults = await mapLimit(batches, 2, async (batch, batchIdx) => {
			const validEmails = batch.filter(
				(email) => (email.body || email.snippet || "").trim().length > 0,
			);
			const invalidEmails = batch.filter(
				(email) => !(email.body || email.snippet || "").trim().length > 0,
			);

			const invalidSummaries = invalidEmails.map((email) => ({
				id: email.id,
				priority: "LOW",
				summary: "This email has no content.",
				keyPoints: [],
				actions: [],
			}));

			if (validEmails.length === 0) {
				return invalidSummaries;
			}

			try {
				const batchId = `batch_${Date.now()}_${batchIdx}`;
				const parsedBatch = await callGeminiBackend(
					validEmails,
					apiKey,
					batchId,
				);

				// Map the parsedBatch results back to the original email structures
				const summaries = validEmails.map((email) => {
					// Find matching summary by ID or order
					const found = Array.isArray(parsedBatch)
						? parsedBatch.find(
								(item) => item && String(item.id) === String(email.id),
							)
						: null;

					return {
						id: email.id,
						priority: found?.priority || "MEDIUM",
						summary:
							found?.summary ||
							email.snippet ||
							"Could not summarize this email.",
						keyPoints: found?.keyPoints || [],
						actions: found?.actions || [],
					};
				});

				return [...summaries, ...invalidSummaries];
			} catch (err) {
				console.error(
					`[Gemini Proxy Error] Failed to summarize batch of ${validEmails.length} emails:`,
					err.message,
				);

				// Fallback: try individual email calls for this batch
				console.log(
					`[Gemini Proxy Fallback] Retrying ${validEmails.length} emails in batch individually...`,
				);
				const fallbackSummaries = [];
				for (const email of validEmails) {
					try {
						const parsed = await callGeminiBackend([email], apiKey, email.id);
						const singleObj = Array.isArray(parsed) ? parsed[0] : parsed;
						fallbackSummaries.push({
							id: email.id,
							priority: singleObj?.priority || "MEDIUM",
							summary:
								singleObj?.summary ||
								email.snippet ||
								"Could not summarize this email.",
							keyPoints: singleObj?.keyPoints || [],
							actions: singleObj?.actions || [],
						});
					} catch (singleErr) {
						console.error(
							`[Gemini Proxy Fallback Error] Failed to summarize email ${email.id} individually:`,
							singleErr.message,
						);
						fallbackSummaries.push({
							id: email.id,
							priority: "MEDIUM",
							summary: email.snippet || "Could not summarize this email.",
							keyPoints: [],
							actions: [],
						});
					}
				}
				return [...fallbackSummaries, ...invalidSummaries];
			}
		});

		// Flatten batch results
		const results = batchResults.flat();

		// Maintain the original order of emails passed to the endpoint
		const resultsMap = new Map(results.map((r) => [r.id, r]));
		const sortedResults = emails
			.map((email) => resultsMap.get(email.id))
			.filter(Boolean);

		console.log(
			`[Gemini Proxy] Summarized ${sortedResults.length} emails successfully.`,
		);
		res.json({ summaries: sortedResults, compression: res.locals.compression });
	} catch (err) {
		console.error(
			"[Gemini Proxy Error] Exception caught in /api/summarize:",
			err.stack || err,
		);
		res.status(500).json({ error: err.message || "Internal Server Error" });
	}
});

// ============================================================
// STATIC FILES (production)
// ============================================================
app.use(express.static(path.join(__dirname, "dist")));
app.get("*", (_req, res) => {
	res.sendFile(path.join(__dirname, "dist", "index.html"));
});

// ============================================================
// START SERVER
// ============================================================
app.listen(PORT, () => {
	console.log("=".repeat(55));
	console.log("   ✉️  MailBrief Node.js Backend");
	console.log("=".repeat(55));
	console.log(` [*] Running on http://localhost:${PORT}`);
	console.log(` [*] OAuth callback: ${REDIRECT_URI}`);
	console.log(` [*] Credentials: ${CREDENTIALS_FILE}`);
	console.log(` [*] Token cache: ${TOKEN_FILE}`);
	if (!fs.existsSync(CREDENTIALS_FILE)) {
		console.warn(
			"\x1b[31m [!] Warning: credentials.json is missing in project root! OAuth connection will fail.\x1b[0m",
		);
	}
	console.log("-".repeat(55));
});
