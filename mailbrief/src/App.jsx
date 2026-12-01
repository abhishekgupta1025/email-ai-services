import { useCallback, useEffect, useRef, useState } from "react";
import EmailDetailModal from "./components/EmailDetailModal.jsx";
import Header from "./components/Header.jsx";
import InputView from "./components/InputView.jsx";
import SettingsDrawer from "./components/SettingsDrawer.jsx";
import SummariesView from "./components/SummariesView.jsx";
import "./App.css";

export default function App() {
	// --- Core States ---
	const [view, setView] = useState("input"); // 'input' | 'summaries'
	const [isLoading, setIsLoading] = useState(false);
	const [summaries, setSummaries] = useState([]);
	const [error, setError] = useState("");
	const [copiedIndex, setCopiedIndex] = useState(null);

	// Progress & Filter states
	const [emailCount, setEmailCount] = useState(10);
	const [emailCategory, setEmailCategory] = useState("all");
	const [emailTimeframe, setEmailTimeframe] = useState("all");
	const [progress, setProgress] = useState(0);
	const [progressStatus, setProgressStatus] = useState("");

	// Auth states
	const [isAuthenticated, setIsAuthenticated] = useState(false);
	const [isCheckingAuth, setIsCheckingAuth] = useState(true);

	// Optional Gemini API key (passes to backend proxy in headers)
	const [geminiKey, setGeminiKey] = useState(
		localStorage.getItem("mailbrief_gemini_key") || "",
	);
	const [showSettings, setShowSettings] = useState(false);

	// Expanding modal view state
	const [activeEmailForModal, setActiveEmailForModal] = useState(null);

	// Persistent checked checklist action items
	const [checkedActions, setCheckedActions] = useState(() => {
		try {
			return JSON.parse(
				localStorage.getItem("mailbrief_checked_actions") || "{}",
			);
		} catch {
			return {};
		}
	});

	// Track whether initial auth check is done
	const didInitRef = useRef(false);

	// --- Check auth status ---
	const checkAuthStatus = useCallback(async () => {
		setIsCheckingAuth(true);
		try {
			const timestamp = Date.now();
			const res = await fetch(`/api/auth/status?t=${timestamp}`);
			const data = await res.json();
			setIsAuthenticated(data.authenticated);
		} catch {
			setIsAuthenticated(false);
		} finally {
			setIsCheckingAuth(false);
		}
	}, []);

	// --- Handle OAuth redirect params on mount ---
	useEffect(() => {
		if (didInitRef.current) return;
		didInitRef.current = true;

		const params = new URLSearchParams(window.location.search);
		if (params.get("auth_success") === "true") {
			setIsAuthenticated(true);
			window.history.replaceState({}, "", "/");
		} else if (params.get("auth_error")) {
			setError(`Authentication failed: ${params.get("auth_error")}`);
			window.history.replaceState({}, "", "/");
		}
	}, []);

	// --- Check auth status on mount ---
	useEffect(() => {
		checkAuthStatus();
	}, [checkAuthStatus]);

	// --- Connect Gmail (OAuth) ---
	const connectGmail = async () => {
		try {
			const res = await fetch("/api/auth/url");
			const data = await res.json();
			// Redirect to Google consent screen
			window.location.href = data.url;
		} catch {
			setError(
				"Failed to start authentication. Make sure the backend is running.",
			);
		}
	};

	// --- Disconnect Gmail ---
	const disconnectGmail = async () => {
		try {
			await fetch("/api/auth/logout", { method: "POST" });
			setIsAuthenticated(false);
			setSummaries([]);
			setView("input");
		} catch {
			// ignore
		}
	};

	// --- Extract sender name from "Name <email>" format ---
	const extractName = (fromStr) => {
		if (!fromStr) return "Unknown";
		const match = fromStr.match(/^(.+?)\s*<.*>$/);
		return match ? match[1].replace(/"/g, "").trim() : fromStr;
	};

	// --- Fallback if AI Key is missing or backend summarization fails ---
	const triggerLocalFallback = (emails) => {
		const results = emails.map((email) => ({
			id: email.id,
			subject: email.subject,
			from: extractName(email.from),
			date: email.date,
			priority: "MEDIUM",
			summary: email.snippet || email.body?.substring(0, 200) || "No content.",
			keyPoints: [],
			actions: [],
			body: email.body || email.snippet,
			isFallback: true,
		}));
		setSummaries(results);
		setProgress(100);
		setView("summaries");
	};

	// --- Fetch raw emails and summarize in parallel via Backend API ---
	const fetchSummaries = async () => {
		if (!isAuthenticated) {
			connectGmail();
			return;
		}

		setError("");
		setIsLoading(true);
		setProgress(0);
		setProgressStatus("Fetching emails from Gmail...");

		try {
			// 1. Fetch raw emails from backend
			const timestamp = Date.now();
			const emailRes = await fetch(
				`/api/emails?count=${emailCount}&category=${emailCategory}&timeframe=${emailTimeframe}&t=${timestamp}`,
			);
			if (!emailRes.ok) {
				const errData = await emailRes.json().catch(() => ({}));
				throw new Error(errData.error || "Failed to fetch emails");
			}

			const emailData = await emailRes.json();

			if (emailData.count === 0) {
				setError("No emails found in your inbox.");
				setIsLoading(false);
				return;
			}

			// 2. Summarize emails concurrently on backend
			setProgressStatus("Initializing summarization...");
			setProgress(0);

			try {
				const headers = { "Content-Type": "application/json" };
				if (geminiKey) {
					headers["x-gemini-key"] = geminiKey;
				}

				// Probe with the first email to check API key configuration (client or backend)
				const probeRes = await fetch("/api/summarize", {
					method: "POST",
					headers,
					body: JSON.stringify({ emails: [emailData.emails[0]] }),
				});

				if (!probeRes.ok) {
					const errData = await probeRes.json().catch(() => ({}));
					if (
						probeRes.status === 400 &&
						errData.error?.includes("key is required")
					) {
						console.warn(
							"Gemini API key is not configured. Falling back to snippets.",
						);
						triggerLocalFallback(emailData.emails);
						return;
					}
					if (errData.error) {
						throw new Error(errData.error);
					}
					throw new Error(
						`Summarization probe failed with status ${probeRes.status}`,
					);
				}

				const results = [];
				const total = emailData.emails.length;
				let startIndex = 0;
				let completed = 0;

				const probeData = await probeRes.json();
				const summaryObj = probeData.summaries[0] || {};
				results[0] = {
					id: emailData.emails[0].id,
					subject: emailData.emails[0].subject,
					from: extractName(emailData.emails[0].from),
					date: emailData.emails[0].date,
					priority: summaryObj.priority || "MEDIUM",
					summary: summaryObj.summary || emailData.emails[0].snippet,
					keyPoints: summaryObj.keyPoints || [],
					actions: summaryObj.actions || [],
					body: emailData.emails[0].body || emailData.emails[0].snippet,
					isFallback: summaryObj.isFallback || false,
				};
				completed = 1;
				startIndex = 1;

				setProgressStatus(`Summarizing email 1 of ${total}...`);
				setProgress(Math.round((1 / total) * 100));

				const remainingEmails = emailData.emails.slice(startIndex);
				const batchSize = 5;
				const batches = [];
				for (let i = 0; i < remainingEmails.length; i += batchSize) {
					batches.push({
						emails: remainingEmails.slice(i, i + batchSize),
						startIndex: startIndex + i,
					});
				}

				const worker = async () => {
					while (batches.length > 0) {
						const batchObj = batches.shift();
						if (!batchObj) continue;
						const { emails: batchEmails, startIndex: batchStart } = batchObj;

						try {
							const sumRes = await fetch("/api/summarize", {
								method: "POST",
								headers,
								body: JSON.stringify({ emails: batchEmails }),
							});

							if (!sumRes.ok) {
								throw new Error("Failed to process summary batch");
							}

							const sumData = await sumRes.json();
							const summariesList = sumData.summaries || [];

							for (let i = 0; i < batchEmails.length; i++) {
								const email = batchEmails[i];
								const summaryObj =
									summariesList.find((s) => s.id === email.id) || {};
								results[batchStart + i] = {
									id: email.id,
									subject: email.subject,
									from: extractName(email.from),
									date: email.date,
									priority: summaryObj.priority || "MEDIUM",
									summary: summaryObj.summary || email.snippet,
									keyPoints: summaryObj.keyPoints || [],
									actions: summaryObj.actions || [],
									body: email.body || email.snippet,
									isFallback: summaryObj.isFallback || false,
								};
							}
						} catch (err) {
							console.error(
								`Failed to summarize batch starting at ${batchStart}, using fallback:`,
								err,
							);
							for (let i = 0; i < batchEmails.length; i++) {
								const email = batchEmails[i];
								results[batchStart + i] = {
									id: email.id,
									subject: email.subject,
									from: extractName(email.from),
									date: email.date,
									priority: "MEDIUM",
									summary: email.snippet || "Could not summarize this email.",
									keyPoints: [],
									actions: [],
									body: email.body || email.snippet,
									isFallback: true,
								};
							}
						}

						completed += batchEmails.length;
						setProgressStatus(`Summarizing email ${completed} of ${total}...`);
						setProgress(Math.round((completed / total) * 100));
					}
				};

				// Run concurrent workers (up to 2 in parallel)
				const concurrencyLimit = Math.min(2, batches.length);
				if (concurrencyLimit > 0) {
					const workers = Array.from({ length: concurrencyLimit }, () =>
						worker(),
					);
					await Promise.all(workers);
				}

				setSummaries(results.filter(Boolean));
				setView("summaries");
			} catch (backendErr) {
				console.error(
					"Backend summarizer failed, using local snippet fallback:",
					backendErr,
				);
				triggerLocalFallback(emailData.emails);
			}
		} catch (err) {
			setError(err.message);
		} finally {
			setIsLoading(false);
			setProgress(0);
			setProgressStatus("");
		}
	};

	// --- Copy summary to clipboard ---
	const copySummary = (index) => {
		const s = summaries[index];
		const text = `Subject: ${s.subject}\nFrom: ${s.from}\nPriority: ${s.priority}\n\nSummary: ${s.summary}${s.keyPoints.length > 0 ? `\n\nKey Points:\n${s.keyPoints.map((p) => `• ${p}`).join("\n")}` : ""}${s.actions.length > 0 ? `\n\nAction Items:\n${s.actions.map((a) => `□ ${a.person}: ${a.task}`).join("\n")}` : ""}`;
		navigator.clipboard.writeText(text);
		setCopiedIndex(index);
		setTimeout(() => setCopiedIndex(null), 2000);
	};

	// --- Toggle persistent action checkboxes ---
	const toggleAction = (actionKey) => {
		const updated = {
			...checkedActions,
			[actionKey]: !checkedActions[actionKey],
		};
		setCheckedActions(updated);
		localStorage.setItem("mailbrief_checked_actions", JSON.stringify(updated));
	};

	// --- Save settings key ---
	const saveKey = () => {
		localStorage.setItem("mailbrief_gemini_key", geminiKey);
		setShowSettings(false);
	};

	return (
		<div className="app-shell">
			{/* Animated background orbs */}
			<div className="bg-orb orb-1"></div>
			<div className="bg-orb orb-2"></div>
			<div className="bg-orb orb-3"></div>

			<Header
				isAuthenticated={isAuthenticated}
				disconnectGmail={disconnectGmail}
				geminiKey={geminiKey}
				showSettings={showSettings}
				setShowSettings={setShowSettings}
				setView={setView}
				setSummaries={setSummaries}
			/>

			{showSettings && (
				<SettingsDrawer
					geminiKey={geminiKey}
					setGeminiKey={setGeminiKey}
					saveKey={saveKey}
				/>
			)}

			<main className="main-area">
				{view === "input" ? (
					<InputView
						isAuthenticated={isAuthenticated}
						emailCategory={emailCategory}
						setEmailCategory={setEmailCategory}
						emailTimeframe={emailTimeframe}
						setEmailTimeframe={setEmailTimeframe}
						emailCount={emailCount}
						setEmailCount={setEmailCount}
						isLoading={isLoading}
						isCheckingAuth={isCheckingAuth}
						error={error}
						progress={progress}
						progressStatus={progressStatus}
						fetchSummaries={fetchSummaries}
						connectGmail={connectGmail}
						geminiKey={geminiKey}
					/>
				) : (
					<SummariesView
						summaries={summaries}
						isLoading={isLoading}
						fetchSummaries={fetchSummaries}
						setView={setView}
						copySummary={copySummary}
						copiedIndex={copiedIndex}
						checkedActions={checkedActions}
						toggleAction={toggleAction}
						onViewEmail={setActiveEmailForModal}
					/>
				)}
			</main>

			{activeEmailForModal && (
				<EmailDetailModal
					email={activeEmailForModal}
					onClose={() => setActiveEmailForModal(null)}
				/>
			)}
		</div>
	);
}
