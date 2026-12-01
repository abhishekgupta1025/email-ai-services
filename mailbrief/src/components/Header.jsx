import { LogOut, Sparkles } from "lucide-react";

export default function Header({
	isAuthenticated,
	disconnectGmail,
	geminiKey,
	showSettings,
	setShowSettings,
	setView,
	setSummaries,
}) {
	return (
		<header className="app-header">
			<button
				type="button"
				className="header-left"
				onClick={() => {
					setView("input");
					setSummaries([]);
				}}
				style={{
					cursor: "pointer",
					background: "none",
					border: "none",
					display: "flex",
					alignItems: "center",
					gap: "8px",
				}}
			>
				<span className="logo-glyph">✉️</span>
				<span className="logo-name">MailBrief</span>
			</button>
			<div className="header-right">
				{isAuthenticated && (
					<button
						type="button"
						className="settings-toggle connected-pill"
						onClick={disconnectGmail}
					>
						<span className="connected-dot"></span>
						<span>Gmail Connected</span>
						<LogOut size={14} />
					</button>
				)}
				<button
					type="button"
					className="settings-toggle"
					onClick={() => setShowSettings(!showSettings)}
				>
					{geminiKey ? <Sparkles size={16} /> : null}
					<span>{geminiKey ? "AI Active" : "Add API Key"}</span>
				</button>
			</div>
		</header>
	);
}
