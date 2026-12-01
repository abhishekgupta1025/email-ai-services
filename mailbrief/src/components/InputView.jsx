import { ArrowRight, Inbox, Loader2, Mail, Sparkles } from "lucide-react";

export default function InputView({
	isAuthenticated,
	emailCategory,
	setEmailCategory,
	emailTimeframe,
	setEmailTimeframe,
	emailCount,
	setEmailCount,
	isLoading,
	isCheckingAuth,
	error,
	progress,
	progressStatus,
	fetchSummaries,
	connectGmail,
	geminiKey,
}) {
	const renderError = (errString) => {
		if (!errString) return null;

		if (
			errString.includes("Gmail API has not been used") ||
			errString.includes("https://console.developers.google.com")
		) {
			const urlMatch = errString.match(
				/https:\/\/console\.developers\.google\.com[^\s]+/,
			);
			const url = urlMatch ? urlMatch[0] : null;

			return (
				<div
					className="input-error api-error"
					style={{
						background: "rgba(239, 68, 68, 0.1)",
						padding: "12px",
						borderRadius: "8px",
						border: "1px solid rgba(239, 68, 68, 0.2)",
					}}
				>
					<p style={{ color: "#f87171", fontWeight: 600, marginBottom: "8px" }}>
						Gmail API is disabled for this project.
					</p>
					{url ? (
						<p>
							<a
								href={url}
								target="_blank"
								rel="noopener noreferrer"
								style={{
									color: "#fff",
									textDecoration: "underline",
									background: "var(--accent)",
									padding: "6px 12px",
									borderRadius: "4px",
									display: "inline-block",
									marginBottom: "8px",
								}}
							>
								Enable Gmail API Here
							</a>
							<br />
							<span style={{ fontSize: "12px", color: "var(--text-muted)" }}>
								Wait ~60 seconds after enabling, then try again.
							</span>
						</p>
					) : (
						<p>{errString}</p>
					)}
				</div>
			);
		}

		return <p className="input-error">{errString}</p>;
	};

	return (
		<div className="input-view">
			<div className="input-card">
				<div className="input-icon-wrapper">
					<Inbox size={48} strokeWidth={1.5} />
				</div>
				<h1 className="input-title">Summarize Your Inbox</h1>
				<p className="input-subtitle">
					{isAuthenticated
						? "Your Gmail is connected. Click below to fetch and summarize your recent emails."
						: "Connect your Gmail account to get AI-powered summaries of your recent emails."}
				</p>

				<div className="email-input-group">
					{renderError(error)}

					{isAuthenticated && (
						<>
							<div className="filter-group">
								<label htmlFor="email-category">Category:</label>
								<select
									id="email-category"
									value={emailCategory}
									onChange={(e) => setEmailCategory(e.target.value)}
									disabled={isLoading}
								>
									<option value="all">All Inbox</option>
									<option value="primary">Primary</option>
									<option value="social">Social</option>
									<option value="promotions">Promotions</option>
									<option value="updates">Updates</option>
								</select>
							</div>
							<div className="filter-group">
								<label htmlFor="email-timeframe">Timeframe:</label>
								<select
									id="email-timeframe"
									value={emailTimeframe}
									onChange={(e) => setEmailTimeframe(e.target.value)}
									disabled={isLoading}
								>
									<option value="all">All Time</option>
									<option value="24h">Last 24 Hours</option>
								</select>
							</div>
							<div className="filter-group">
								<label htmlFor="email-count">Emails to summarize:</label>
								<select
									id="email-count"
									value={emailCount}
									onChange={(e) => setEmailCount(Number(e.target.value))}
									disabled={isLoading}
								>
									<option value="5">5 most recent</option>
									<option value="10">10 most recent</option>
									<option value="20">20 most recent</option>
									<option value="50">50 most recent</option>
								</select>
							</div>
						</>
					)}

					<button
						type="button"
						id="btn-get-summaries"
						className="btn-primary"
						onClick={isAuthenticated ? fetchSummaries : connectGmail}
						disabled={isLoading || isCheckingAuth}
					>
						{isCheckingAuth ? (
							<>
								<Loader2 size={18} className="spin" />
								<span>Checking connection...</span>
							</>
						) : isLoading ? (
							<>
								<Loader2 size={18} className="spin" />
								<span>Working...</span>
							</>
						) : isAuthenticated ? (
							<>
								<Mail size={18} />
								<span>Get My Email Summaries</span>
								<ArrowRight size={18} />
							</>
						) : (
							<>
								<svg
									viewBox="0 0 24 24"
									width="18"
									height="18"
									aria-labelledby="google-icon-title"
									role="img"
								>
									<title id="google-icon-title">Google logo</title>
									<path
										fill="#fff"
										d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 01-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z"
									/>
									<path
										fill="#fff"
										d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
									/>
									<path
										fill="#fff"
										d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
									/>
									<path
										fill="#fff"
										d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
									/>
								</svg>
								<span>Connect Gmail</span>
							</>
						)}
					</button>

					{isLoading && (
						<div className="progress-container">
							<div className="progress-text">
								<span>{progressStatus}</span>
								<span>{progress}%</span>
							</div>
							<div className="progress-bar-bg">
								<div
									className="progress-bar-fill"
									style={{ width: `${progress}%` }}
								></div>
							</div>
						</div>
					)}
				</div>

				{!geminiKey && isAuthenticated && (
					<p className="demo-notice">
						<Sparkles size={14} />
						Add a Gemini API key for AI-powered summaries with key points &
						action items
					</p>
				)}
			</div>
		</div>
	);
}
