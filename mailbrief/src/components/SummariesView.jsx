import { ArrowLeft, Check, Copy, Eye, RefreshCw } from "lucide-react";

export default function SummariesView({
	summaries,
	isLoading,
	fetchSummaries,
	setView,
	copySummary,
	copiedIndex,
	checkedActions,
	toggleAction,
	onViewEmail,
}) {
	const priorityColor = (p) => {
		if (p === "HIGH") return "priority-high";
		if (p === "MEDIUM") return "priority-medium";
		return "priority-low";
	};

	const formatDate = (dateStr) => {
		if (!dateStr) return "";
		try {
			const d = new Date(dateStr);
			return d.toLocaleDateString("en-US", {
				month: "short",
				day: "numeric",
				hour: "2-digit",
				minute: "2-digit",
			});
		} catch {
			return dateStr.substring(0, 20);
		}
	};

	return (
		<div className="summaries-view">
			<div className="summaries-header">
				<button
					type="button"
					className="btn-back"
					onClick={() => setView("input")}
				>
					<ArrowLeft size={18} />
					<span>Back</span>
				</button>
				<div className="summaries-title-block">
					<h2 className="summaries-title">Inbox Summary</h2>
					<p className="summaries-subtitle">
						{summaries.length} emails summarized
					</p>
				</div>
				<button
					type="button"
					className="btn-refresh"
					onClick={fetchSummaries}
					disabled={isLoading}
				>
					<RefreshCw size={16} className={isLoading ? "spin" : ""} />
					<span>Refresh</span>
				</button>
			</div>

			<div className="summaries-list">
				{summaries.map((s, index) => (
					<div className="summary-card" key={s.id}>
						<div className="summary-card-top">
							<div className="summary-meta">
								<span className={`priority-badge ${priorityColor(s.priority)}`}>
									{s.priority}
								</span>
								{s.isFallback && (
									<span
										className="fallback-badge"
										title="No Gemini API Key provided. Showing fallback snippet."
									>
										Snippet (AI Offline)
									</span>
								)}
								<span className="summary-from">{s.from}</span>
								{s.date && (
									<span className="summary-date">{formatDate(s.date)}</span>
								)}
							</div>
							<div
								className="summary-card-actions"
								style={{ display: "flex", gap: "8px" }}
							>
								<button
									type="button"
									className="btn-copy"
									onClick={() => onViewEmail(s)}
									title="View original email"
								>
									<Eye size={16} />
								</button>
								<button
									type="button"
									className="btn-copy"
									onClick={() => copySummary(index)}
									title="Copy summary"
								>
									{copiedIndex === index ? (
										<Check size={16} />
									) : (
										<Copy size={16} />
									)}
								</button>
							</div>
						</div>

						<h3 className="summary-subject">{s.subject}</h3>
						<p className="summary-text">{s.summary}</p>

						{s.keyPoints && s.keyPoints.length > 0 && (
							<div className="summary-section">
								<h4 className="section-label">Key Points</h4>
								<ul className="key-points">
									{s.keyPoints.map((point, i) => {
										const itemKey = `${typeof point === "string" ? point.substring(0, 10) : "obj"}-${i}`;
										return (
											<li key={itemKey}>
												{typeof point === "object"
													? JSON.stringify(point)
													: String(point)}
											</li>
										);
									})}
								</ul>
							</div>
						)}

						{s.actions && s.actions.length > 0 && (
							<div className="summary-section">
								<h4 className="section-label">Action Items</h4>
								<div className="action-items">
									{s.actions.map((action, i) => {
										const actionKey = `${s.id}-${action.person}-${action.task}-${i}`;
										const isChecked = !!checkedActions[actionKey];
										return (
											<div className="action-item" key={actionKey}>
												<input
													type="checkbox"
													className="action-check"
													id={`action-${actionKey}`}
													checked={isChecked}
													onChange={() => toggleAction(actionKey)}
												/>
												<label
													htmlFor={`action-${actionKey}`}
													style={{
														textDecoration: isChecked ? "line-through" : "none",
														opacity: isChecked ? 0.6 : 1,
														transition: "all 0.2s ease",
													}}
												>
													<strong>
														{typeof action.person === "object"
															? JSON.stringify(action.person)
															: String(action.person || "Unknown")}
													</strong>{" "}
													{typeof action.task === "object"
														? JSON.stringify(action.task)
														: String(action.task || "")}
												</label>
											</div>
										);
									})}
								</div>
							</div>
						)}
					</div>
				))}
			</div>
		</div>
	);
}
