export default function SettingsDrawer({ geminiKey, setGeminiKey, saveKey }) {
	return (
		<div className="settings-drawer">
			<label className="settings-label" htmlFor="gemini-api-key-input">
				Gemini API Key (Optional)
			</label>
			<p className="settings-help">
				Add your Google Gemini API key to enable AI-powered summaries with key
				points and action items. Without it, you'll see email snippets only.
			</p>
			<div className="settings-row">
				<input
					type="password"
					id="gemini-api-key-input"
					className="settings-input"
					placeholder="AIzaSy..."
					value={geminiKey}
					onChange={(e) => setGeminiKey(e.target.value)}
					onKeyDown={(e) => e.key === "Enter" && saveKey()}
				/>
				<button type="button" className="btn-save" onClick={saveKey}>
					Save
				</button>
			</div>
		</div>
	);
}
