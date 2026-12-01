import { Calendar, Mail, User, X } from "lucide-react";

export default function EmailDetailModal({ email, onClose }) {
	if (!email) return null;

	const formatDate = (dateStr) => {
		if (!dateStr) return "";
		try {
			const d = new Date(dateStr);
			return d.toLocaleString("en-US", {
				weekday: "long",
				year: "numeric",
				month: "long",
				day: "numeric",
				hour: "2-digit",
				minute: "2-digit",
			});
		} catch {
			return dateStr;
		}
	};

	const handleOverlayClick = (e) => {
		if (e.target === e.currentTarget) {
			onClose();
		}
	};

	const handleKeyDown = (e) => {
		if (e.key === "Escape") {
			onClose();
		}
	};

	return (
		// biome-ignore lint/a11y/useSemanticElements: backdrop overlay covers full screen and contains structured inner dialogs
		<div
			className="modal-overlay"
			onClick={handleOverlayClick}
			onKeyDown={handleKeyDown}
			role="button"
			tabIndex={0}
		>
			<div className="modal-content">
				<header className="modal-header">
					<div className="modal-title-wrapper">
						<Mail className="modal-icon" size={20} />
						<h3 className="modal-title">Original Email</h3>
					</div>
					<button
						type="button"
						className="modal-close"
						onClick={onClose}
						aria-label="Close modal"
					>
						<X size={20} />
					</button>
				</header>

				<div className="modal-body">
					<div className="modal-meta-section">
						<div className="modal-meta-row">
							<span className="modal-meta-label">
								<User size={14} /> From:
							</span>
							<span className="modal-meta-value">{email.from}</span>
						</div>
						{email.date && (
							<div className="modal-meta-row">
								<span className="modal-meta-label">
									<Calendar size={14} /> Date:
								</span>
								<span className="modal-meta-value">
									{formatDate(email.date)}
								</span>
							</div>
						)}
					</div>

					<h2 className="modal-subject">{email.subject}</h2>

					<div className="modal-email-text">
						{email.body || email.summary || "No email body contents available."}
					</div>
				</div>
			</div>
		</div>
	);
}
