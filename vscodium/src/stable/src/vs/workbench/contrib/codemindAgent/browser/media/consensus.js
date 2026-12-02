/*---------------------------------------------------------------------------------------------
 *  CodeMind — Multi-Agent Planning Mode (MAPM), Section 5
 *  Vanilla JS frontend. No bundler, no CDN; every colour comes from --vscode-* tokens.
 *--------------------------------------------------------------------------------------------*/

(function () {
	const vscode = acquireVsCodeApi();

	const SECTION_ORDER = [
		'architecture', 'techStack', 'folderStructure', 'authentication', 'database',
		'api', 'security', 'testing', 'deployment', 'complexity', 'tradeoffs'
	];
	const SECTION_LABELS = {
		architecture: 'Recommended architecture',
		techStack: 'Technology stack with versions',
		folderStructure: 'Folder structure',
		authentication: 'Authentication strategy',
		database: 'Database design',
		api: 'API design',
		security: 'Security approach',
		testing: 'Testing strategy',
		deployment: 'Deployment approach',
		complexity: 'Estimated complexity',
		tradeoffs: 'Advantages, disadvantages and risks'
	};
	const METRIC_LABELS = {
		architectureAgreement: 'Architecture agreement',
		technologyStackAgreement: 'Technology stack agreement',
		securityCoverage: 'Security coverage',
		scalability: 'Scalability assessment',
		maintainability: 'Maintainability rating',
		implementationCompleteness: 'Implementation completeness',
		confidenceScore: 'Confidence score',
		conflictSeverity: 'Conflict severity',
		overallAgreement: 'Overall agreement'
	};

	const state = {
		models: [],
		settings: { threshold: 2 / 3, maxRounds: 5 },
		responses: new Map(),
		normalized: new Map(),
		plan: null,
		markdown: '',
		editing: false,
		running: false,
		mode: ''
	};

	function escapeHtml(value) {
		return String(value === undefined || value === null ? '' : value)
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;')
			.replace(/'/g, '&#39;');
	}

	function inline(text) {
		return text
			.replace(/`([^`]+)`/g, '<code>$1</code>')
			.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
	}

	/** Minimal, escape-first markdown renderer — model output is never trusted as HTML. */
	function renderMarkdown(markdown) {
		const escaped = escapeHtml(markdown || '');
		const lines = escaped.split('\n');
		let html = '';
		let inList = false;
		let inCode = false;
		const closeList = () => { if (inList) { html += '</ul>'; inList = false; } };

		for (const line of lines) {
			if (/^```/.test(line)) {
				closeList();
				html += inCode ? '</code></pre>' : '<pre><code>';
				inCode = !inCode;
				continue;
			}
			if (inCode) { html += line + '\n'; continue; }
			const heading = /^(#{1,6})\s+(.*)$/.exec(line);
			if (heading) {
				closeList();
				const level = heading[1].length;
				html += `<h${level}>${inline(heading[2])}</h${level}>`;
				continue;
			}
			const item = /^\s*[-*]\s+(.*)$/.exec(line);
			if (item) {
				if (!inList) { html += '<ul>'; inList = true; }
				html += `<li>${inline(item[1])}</li>`;
				continue;
			}
			if (!line.trim()) { closeList(); continue; }
			closeList();
			html += `<p>${inline(line)}</p>`;
		}
		closeList();
		if (inCode) { html += '</code></pre>'; }
		return html;
	}

	const els = {
		refreshModels: document.getElementById('refreshModels'),
		promptInput: document.getElementById('promptInput'),
		submitBtn: document.getElementById('submitBtn'),
		stopBtn: document.getElementById('stopBtn'),
		statusBanner: document.getElementById('statusBanner'),
		currentPhase: document.getElementById('currentPhase'),
		phaseMessage: document.getElementById('phaseMessage'),
		mainContent: document.getElementById('mainContent'),
		metricsPanel: document.getElementById('metricsPanel'),
		modelGrid: document.getElementById('modelGrid'),
		eventLog: document.getElementById('eventLog'),
		comparisonView: document.getElementById('comparisonView'),
		finalResult: document.getElementById('finalResult'),
		planTitle: document.getElementById('planTitle'),
		planView: document.getElementById('planView'),
		planEditor: document.getElementById('planEditor'),
		decisionMatrix: document.getElementById('decisionMatrix'),
		modifyHint: document.getElementById('modifyHint'),
		approveBtn: document.getElementById('approveBtn'),
		modifyBtn: document.getElementById('modifyBtn'),
		rejectBtn: document.getElementById('rejectBtn'),
		roundBtn: document.getElementById('roundBtn'),
		modelCheckboxes: document.getElementById('modelCheckboxes'),
		modelSelectionError: document.getElementById('modelSelectionError'),
		modelHint: document.getElementById('modelHint')
	};

	let selectedModels = [];

	function selectedCheckboxValues() {
		const boxes = els.modelCheckboxes ? els.modelCheckboxes.querySelectorAll('input[type="checkbox"]') : [];
		return Array.from(boxes).filter(box => box.checked).map(box => box.value);
	}

	function setButtonLabel(text) {
		const label = els.submitBtn && els.submitBtn.querySelector('.btn-label');
		if (label) { label.textContent = text; } else if (els.submitBtn) { els.submitBtn.textContent = text; }
	}

	function setStatus(heading, message, tone) {
		if (!els.statusBanner) { return; }
		els.statusBanner.classList.remove('hidden', 'is-done', 'is-error');
		els.currentPhase.textContent = heading;
		els.phaseMessage.textContent = message;
		if (tone === 'done') { els.statusBanner.classList.add('is-done'); }
		else if (tone === 'error') { els.statusBanner.classList.add('is-error'); }
	}

	function appendEvent(message, isError, cssClass) {
		if (!els.eventLog) { return; }
		const item = document.createElement('div');
		item.className = 'event-item' + (isError ? ' error' : '') + (cssClass ? ` ${cssClass}` : '');
		const time = document.createElement('span');
		time.className = 'event-time';
		time.textContent = new Date().toLocaleTimeString();
		item.appendChild(time);
		item.appendChild(document.createTextNode(String(message === undefined || message === null ? '' : message)));
		els.eventLog.insertBefore(item, els.eventLog.firstChild);
	}

	function pct(value) {
		return `${Math.round((Number(value) || 0) * 100)}%`;
	}

	// ── Model rendering ──────────────────────────────────────────────────────

	function familyLabel(family) {
		return String(family || 'other');
	}

	function renderModelCheckboxes() {
		if (!els.modelCheckboxes) { return; }
		if (!state.models.length) {
			els.modelCheckboxes.innerHTML = '<div class="empty-models">No connected models. Add a provider and its API key in CodeMind settings, then press Refresh.</div>';
			validateSelection();
			return;
		}
		const html = state.models.map(model => `
			<label class="model-checkbox-label" title="${escapeHtml(model.specialty)}">
				<input type="checkbox" value="${escapeHtml(model.id)}" checked>
				<span class="model-name">${escapeHtml(model.displayName)}</span>
				<span class="model-family">${escapeHtml(familyLabel(model.family))}</span>
			</label>
		`).join('');
		els.modelCheckboxes.innerHTML = `<div class="model-checkbox-grid">${html}</div>`;
		const boxes = els.modelCheckboxes.querySelectorAll('input[type="checkbox"]');
		boxes.forEach(box => box.addEventListener('change', validateSelection));
		validateSelection();
	}

	function validateSelection() {
		selectedModels = selectedCheckboxValues();
		const count = selectedModels.length;
		const valid = count >= 1;
		let hint = '';
		if (count === 0) { hint = 'Select at least one model.'; }
		else if (count === 1) { hint = 'Single model — one plan, no consensus.'; }
		else if (count === 2) { hint = 'Comparison Mode — both plans shown side by side.'; }
		else { hint = `${count} models — full consensus (needs ${pct(state.settings.threshold)} agreement).`; }

		if (els.modelHint) { els.modelHint.textContent = hint; }
		if (els.modelSelectionError) {
			els.modelSelectionError.classList.toggle('hidden', valid);
			els.modelSelectionError.textContent = valid ? '' : 'Select at least one model.';
		}
		if (els.submitBtn) {
			els.submitBtn.disabled = state.running || !valid || !(els.promptInput && els.promptInput.value.trim());
		}
	}

	// ── Round / response rendering ───────────────────────────────────────────

	function renderCard(modelId) {
		if (!els.modelGrid) { return; }
		const response = state.responses.get(modelId) || {};
		const normalized = state.normalized.get(modelId);
		let card = document.getElementById(`card-${cssId(modelId)}`);
		if (!card) {
			card = document.createElement('div');
			card.id = `card-${cssId(modelId)}`;
			card.className = 'model-card';
			els.modelGrid.appendChild(card);
		}
		const title = normalized ? normalized.displayName : (response.displayName || modelId);
		const confidence = normalized ? normalized.confidence : response.confidence;
		card.classList.toggle('faulty', !!response.error);
		card.classList.toggle('pending', !normalized && !response.error);

		let body = '';
		if (response.error) {
			body = `<div class="card-error">${escapeHtml(response.error)}</div>`;
		} else if (normalized && normalized.sections) {
			body = SECTION_ORDER.map(section => {
				const value = normalized.sections[section];
				if (!value || !String(value).trim()) { return ''; }
				return `<div class="card-section"><h5>${escapeHtml(SECTION_LABELS[section])}</h5><p>${escapeHtml(value)}</p></div>`;
			}).join('');
		} else {
			body = '<div class="card-pending">Planning…</div>';
		}

		card.innerHTML = `
			<div class="card-header">
				<h4 class="card-title">${escapeHtml(title)}</h4>
				<span class="card-confidence">${confidence ? pct(confidence) : ''}</span>
			</div>
			<div class="card-body">${body}</div>
		`;
	}

	function cssId(value) {
		return String(value).replace(/[^a-zA-Z0-9_-]/g, '_');
	}

	function renderMetrics(metrics) {
		if (!els.metricsPanel || !metrics) { return; }
		const rows = Object.keys(METRIC_LABELS).map(key => {
			const value = Number(metrics[key]) || 0;
			const width = Math.max(0, Math.min(100, Math.round(value * 100)));
			return `
				<div class="metric-row">
					<span class="metric-label">${escapeHtml(METRIC_LABELS[key])}</span>
					<span class="metric-bar"><span style="width:${width}%"></span></span>
					<span class="metric-value">${width}%</span>
				</div>`;
		}).join('');
		els.metricsPanel.innerHTML = `<h3>Consensus evaluation</h3>${rows}`;
		els.metricsPanel.classList.remove('hidden');
	}

	function renderComparison(responses) {
		if (!els.comparisonView) { return; }
		const cards = (responses || []).map(response => {
			const sections = SECTION_ORDER.map(section => {
				const value = response.sections && response.sections[section];
				if (!value || !String(value).trim()) { return ''; }
				return `<div class="card-section"><h5>${escapeHtml(SECTION_LABELS[section])}</h5><p>${escapeHtml(value)}</p></div>`;
			}).join('');
			return `
				<div class="comparison-card">
					<div class="card-header">
						<h4 class="card-title">${escapeHtml(response.displayName || response.modelId)}</h4>
						<span class="card-confidence">${response.confidence ? pct(response.confidence) : ''}</span>
					</div>
					<div class="card-body">${sections || '<p>No structured sections returned.</p>'}</div>
				</div>`;
		}).join('');
		els.comparisonView.innerHTML = `<h3>Comparison Mode</h3><p class="comparison-note">Both plans are shown for manual comparison — no automatic consensus was applied.</p><div class="comparison-grid">${cards}</div>`;
		els.comparisonView.classList.remove('hidden');
	}

	// ── Plan + Decision Matrix ───────────────────────────────────────────────

	function renderPlan(plan, markdown) {
		state.plan = plan || null;
		state.markdown = markdown || '';
		if (els.planView) { els.planView.innerHTML = renderMarkdown(state.markdown); }
		if (els.planEditor) { els.planEditor.value = state.markdown; els.planEditor.classList.add('hidden'); }
		state.editing = false;

		renderDecisionMatrix(plan && plan.decisionMatrix);

		if (els.finalResult) { els.finalResult.classList.remove('hidden'); }
		if (els.approveBtn) { els.approveBtn.disabled = false; }
		if (els.rejectBtn) { els.rejectBtn.disabled = false; }
		if (els.roundBtn) { els.roundBtn.disabled = false; }
		if (els.modifyBtn) { els.modifyBtn.disabled = false; }
	}

	function renderDecisionMatrix(matrix) {
		if (!els.decisionMatrix) { return; }
		if (!matrix || !Array.isArray(matrix.entries)) {
			els.decisionMatrix.innerHTML = '';
			return;
		}
		const entries = matrix.entries.map(entry => {
			const perModel = entry.recommendations.map(recommendation =>
				`<li><span class="dm-model">${escapeHtml(recommendation.modelName)}:</span> ${escapeHtml(recommendation.recommendation || 'Not addressed')}</li>`
			).join('');
			const rejected = entry.rejected && entry.rejected.length
				? `<div class="dm-rejected"><strong>Rejected:</strong><ul>${entry.rejected.map(item => `<li>${escapeHtml(item.alternative)} — ${escapeHtml(item.reason)}</li>`).join('')}</ul></div>`
				: '';
			return `
				<div class="dm-entry">
					<h4>${escapeHtml(entry.decision)} <span class="dm-agreement">${pct(entry.agreement)}</span></h4>
					<p class="dm-final"><strong>Decision:</strong> ${escapeHtml(entry.finalDecision || 'Not addressed')}</p>
					<p class="dm-reason">${escapeHtml(entry.reason)}</p>
					<ul class="dm-models">${perModel}</ul>
					${rejected}
				</div>`;
		}).join('');
		els.decisionMatrix.innerHTML = `<h3>Decision Matrix</h3>${entries}`;
	}

	// ── Reset per run ────────────────────────────────────────────────────────

	function resetRun() {
		state.responses.clear();
		state.normalized.clear();
		state.plan = null;
		state.markdown = '';
		state.editing = false;
		if (els.modelGrid) { els.modelGrid.innerHTML = ''; }
		if (els.eventLog) { els.eventLog.innerHTML = ''; }
		if (els.finalResult) { els.finalResult.classList.add('hidden'); }
		if (els.comparisonView) { els.comparisonView.innerHTML = ''; els.comparisonView.classList.add('hidden'); }
		if (els.metricsPanel) { els.metricsPanel.innerHTML = ''; els.metricsPanel.classList.add('hidden'); }
		if (els.decisionMatrix) { els.decisionMatrix.innerHTML = ''; }
		if (els.planView) { els.planView.innerHTML = ''; }
		if (els.mainContent) { els.mainContent.classList.remove('hidden'); }
	}

	function setRunning(running) {
		state.running = running;
		if (els.stopBtn) { els.stopBtn.classList.toggle('hidden', !running); }
		if (els.submitBtn) { els.submitBtn.disabled = running || !els.promptInput.value.trim() || selectedModels.length === 0; }
		if (running) { setButtonLabel('Planning…'); } else { setButtonLabel('Start planning'); }
		for (const button of [els.approveBtn, els.modifyBtn, els.rejectBtn, els.roundBtn]) {
			if (button) { button.disabled = running; }
		}
	}

	// ── Wiring ───────────────────────────────────────────────────────────────

	if (els.promptInput) { els.promptInput.addEventListener('input', validateSelection); }

	if (els.refreshModels) {
		els.refreshModels.addEventListener('click', () => vscode.postMessage({ type: 'fetch_models' }));
	}

	if (els.submitBtn) {
		els.submitBtn.addEventListener('click', () => {
			const prompt = els.promptInput ? els.promptInput.value.trim() : '';
			if (!prompt || selectedModels.length === 0) { return; }
			resetRun();
			setRunning(true);
			setStatus('Starting', 'Sending the request to every participating model at once…', 'active');
			vscode.postMessage({
				type: 'start_plan',
				payload: { prompt, selectedModels }
			});
		});
	}

	if (els.stopBtn) {
		els.stopBtn.addEventListener('click', () => {
			els.stopBtn.disabled = true;
			vscode.postMessage({ type: 'stop_plan' });
		});
	}

	if (els.approveBtn) {
		els.approveBtn.addEventListener('click', () => {
			const markdown = state.editing && els.planEditor ? els.planEditor.value : state.markdown;
			els.approveBtn.disabled = true;
			vscode.postMessage({ type: 'approve_plan', payload: { markdown, plan: state.plan } });
		});
	}

	if (els.modifyBtn) {
		els.modifyBtn.addEventListener('click', () => {
			if (!els.planEditor) { return; }
			state.editing = true;
			els.planView.classList.add('hidden');
			els.planEditor.classList.remove('hidden');
			els.planEditor.value = state.markdown;
			els.planEditor.focus();
			if (els.modifyHint) { els.modifyHint.classList.remove('hidden'); }
		});
	}

	if (els.rejectBtn) {
		els.rejectBtn.addEventListener('click', () => {
			vscode.postMessage({ type: 'reject_plan' });
		});
	}

	if (els.roundBtn) {
		els.roundBtn.addEventListener('click', () => {
			els.roundBtn.disabled = true;
			vscode.postMessage({ type: 'request_round' });
		});
	}

	// ── Backend events ───────────────────────────────────────────────────────

	window.addEventListener('message', event => {
		const message = event.data;
		if (!message || typeof message.type !== 'string') { return; }
		const payload = message.payload || {};

		switch (message.type) {
			case 'models_loaded':
				state.models = payload.models || [];
				state.settings = payload.settings || state.settings;
				renderModelCheckboxes();
				break;

			case 'plan_started':
				state.mode = payload.mode || '';
				resetRun();
				setRunning(true);
				setStatus('Planning', `${(payload.models || []).length} model(s)`, 'active');
				appendEvent(`Planning started with ${(payload.models || []).length} model(s).`);
				break;

			case 'round_started':
				setStatus(`Round ${payload.round}`, `${payload.active} active model(s) · ${payload.failed} dropped`, 'active');
				appendEvent(`Round ${payload.round} started.`);
				break;

			case 'phase':
				setStatus('Planning', payload.message || '', 'active');
				if (payload.message) { appendEvent(payload.message); }
				break;

			case 'model_response': {
				const previous = state.responses.get(payload.modelId) || {};
				state.responses.set(payload.modelId, { ...previous, ...payload });
				renderCard(payload.modelId);
				break;
			}

			case 'model_normalized':
				state.normalized.set(payload.modelId, {
					modelId: payload.modelId,
					displayName: payload.displayName,
					sections: payload.sections || {},
					confidence: payload.confidence,
					missingSections: payload.missingSections || []
				});
				renderCard(payload.modelId);
				break;

			case 'model_dropped':
				appendEvent(`${payload.modelId} removed from later rounds: ${payload.reason || 'failed'}.`, true);
				break;

			case 'evaluation_complete':
				renderMetrics(payload.metrics);
				appendEvent(`Round ${payload.round}: overall agreement ${pct(payload.metrics && payload.metrics.overallAgreement)}${payload.thresholdMet ? ' — threshold met.' : '.'}`);
				break;

			case 'consensus_reached':
				setStatus('Consensus reached', `${pct(payload.agreement)} agreement after round ${payload.round}.`, 'done');
				appendEvent(`Consensus reached at ${pct(payload.agreement)}.`);
				break;

			case 'comparison_mode':
				setStatus('Comparison Mode', payload.reason || 'Fewer than three models remain.', 'active');
				appendEvent(payload.reason || 'Switched to Comparison Mode.', true);
				break;

			case 'comparison_ready':
				// The side-by-side view supersedes the small per-model cards, which would
				// otherwise sit on "Planning…" because Comparison Mode sends no normalized
				// sections. Clear them and mark the run finished so the banner stops pulsing.
				if (els.modelGrid) { els.modelGrid.innerHTML = ''; }
				renderComparison(payload.responses);
				if (payload.note) { appendEvent(payload.note); }
				setStatus('Comparison ready', payload.note || 'Both plans are ready to compare.', 'done');
				setRunning(false);
				break;

			case 'plan_ready':
				renderPlan(payload.plan, payload.markdown);
				if (payload.metrics) { renderMetrics(payload.metrics); }
				setStatus('Plan ready', 'Review the plan, then approve, modify or reject it.', 'done');
				appendEvent('Unified implementation plan is ready for approval.');
				setRunning(false);
				break;

			case 'synthesis_failed':
				appendEvent(payload.message || 'The main model could not write the plan.', true);
				break;

			case 'notice':
				appendEvent(payload.message || '', payload.level === 'warning');
				break;

			case 'plan_stored':
				setStatus('Stored', payload.message || 'Plan approved and stored.', 'done');
				appendEvent(payload.message || 'Plan stored in the Project Brain.');
				if (els.approveBtn) { els.approveBtn.disabled = true; }
				break;

			case 'plan_store_failed':
				setStatus('Not stored', payload.message || 'The plan could not be stored.', 'error');
				appendEvent(payload.message || 'Plan storage failed.', true);
				if (els.approveBtn) { els.approveBtn.disabled = false; }
				break;

			case 'plan_discarded':
				if (els.finalResult) { els.finalResult.classList.add('hidden'); }
				setStatus('Discarded', payload.message || 'Plan rejected. Nothing was stored.', 'error');
				appendEvent(payload.message || 'Plan rejected; nothing was stored.');
				break;

			case 'plan_blocked':
				setStatus('Not started', payload.message || 'The request is outside this project.', 'error');
				appendEvent(payload.message || 'Planning blocked.', true);
				setRunning(false);
				break;

			case 'error':
				setStatus('Something went wrong', payload.message || String(payload), 'error');
				appendEvent(payload.message || String(payload), true);
				setRunning(false);
				break;
		}
	});

	validateSelection();
	vscode.postMessage({ type: 'fetch_models' });
})();