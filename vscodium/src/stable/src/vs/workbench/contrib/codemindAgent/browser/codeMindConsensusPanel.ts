/*---------------------------------------------------------------------------------------------
 *  Multi-Agent Planning Mode (MAPM), Section 5 — Webview Host Panel
 *  Opens an editor tab hosting the CodeMind planning experience.
 *--------------------------------------------------------------------------------------------*/

import { IWebviewWorkbenchService } from '../../webviewPanel/browser/webviewWorkbenchService.js';
import { IWebview } from '../../webview/browser/webview.js';
import { asWebviewUri } from '../../webview/common/webview.js';
import { FileAccess } from '../../../../base/common/network.js';
import { Disposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { URI } from '../../../../base/common/uri.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ICodeMindAgentEngineService } from '../common/codeMindAgentEngineService.js';
import { ConsensusOrchestrator, type PlanRequest } from './consensus/consensusOrchestrator.js';
import {
	clampFraction,
	DEFAULT_CONSENSUS_SETTINGS,
	inferFamily,
	ModelConfig,
	toPublicModelInfo,
	type ConsensusSettings,
} from './consensus/models.js';

/** State the composer's Multi-Agent toggle mirrors: is the window open, and is a run in flight. */
export interface ConsensusPanelState {
	readonly open: boolean;
	readonly running: boolean;
}

export class CodeMindConsensusPanel extends Disposable {
	private static readonly MEDIA_ROOT = 'vs/workbench/contrib/codemindAgent/browser/media/';

	/**
	 * A single shared instance. The composer toggle opens and closes *this* window, so a
	 * second click must reveal the existing tab rather than spawn a duplicate. State
	 * changes (open/close/running) are broadcast so the composer can mirror them.
	 */
	private static _instance: CodeMindConsensusPanel | undefined;

	private static readonly _onDidChangeState = new Emitter<ConsensusPanelState>();
	public static readonly onDidChangeState: Event<ConsensusPanelState> = this._onDidChangeState.event;

	public static get isOpen(): boolean { return !!CodeMindConsensusPanel._instance; }
	public static get isRunning(): boolean { return CodeMindConsensusPanel._instance?._running ?? false; }
	public static get state(): ConsensusPanelState {
		const inst = CodeMindConsensusPanel._instance;
		return { open: !!inst, running: inst?._running ?? false };
	}

	/** Open the window, or reveal it if already open. */
	public static open(instantiationService: IInstantiationService): void {
		let inst = CodeMindConsensusPanel._instance;
		if (!inst) {
			inst = instantiationService.createInstance(CodeMindConsensusPanel);
			CodeMindConsensusPanel._instance = inst;
		}
		inst.show();
	}

	/**
	 * Close the window. Refused while a run is in flight so an accidental toggle can't kill
	 * an in-progress planning session. Returns whether the close actually happened.
	 */
	public static close(): boolean {
		const inst = CodeMindConsensusPanel._instance;
		if (!inst || inst._running) {
			return false;
		}
		inst._closeEditorTab();
		return true;
	}

	private static _fireState(): void {
		CodeMindConsensusPanel._onDidChangeState.fire(CodeMindConsensusPanel.state);
	}

	private _orchestrator: ConsensusOrchestrator;
	private _webviewPanel: any;
	/** Full participant configs, credentials included. Never posted to the webview as-is. */
	private _availableModels: ModelConfig[] = [];
	private _running = false;
	private _webview: IWebview | undefined;

	constructor(
		@IWebviewWorkbenchService private readonly webviewWorkbenchService: IWebviewWorkbenchService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@IFileService private readonly fileService: IFileService,
		@IEditorGroupsService private readonly editorGroupsService: IEditorGroupsService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@ICodeMindAgentEngineService private readonly engineService: ICodeMindAgentEngineService
	) {
		super();
		this._orchestrator = new ConsensusOrchestrator();
		this._register(toDisposable(() => {
			if (CodeMindConsensusPanel._instance === this) {
				CodeMindConsensusPanel._instance = undefined;
			}
			this._running = false;
			CodeMindConsensusPanel._fireState();
		}));
	}

	public show() {
		if (this._webviewPanel) {
			this._webviewPanel.reveal();
			return;
		}

		this._webviewPanel = this.webviewWorkbenchService.openWebview(
			{
				title: 'Multi-Agent Planning',
				options: {
					retainContextWhenHidden: true,
					enableFindWidget: true
				},
				contentOptions: {
					allowScripts: true,
					localResourceRoots: [FileAccess.asFileUri(CodeMindConsensusPanel.MEDIA_ROOT)]
				},
				extension: undefined
			},
			'codemind.consensus',
			'Multi-Agent Planning',
			undefined,
			{ preserveFocus: false }
		);

		this._register(toDisposable(() => {
			this._webviewPanel = undefined;
			this._webview = undefined;
		}));

		// The webview editor tab can be closed directly by the user. When it disposes,
		// tear down this instance so the singleton and the composer toggle reset.
		this._register(this._webviewPanel.onWillDispose(() => this.dispose()));

		const webview = this._webviewPanel.webview;
		this._webview = webview;
		webview.setHtml(this._getHtml(webview));

		this._register(webview.onMessage(async (e: any) => {
			await this._handleWebviewMessage(e.message);
		}));

		this._register(this._orchestrator.onDidEmitEvent((event: any) => {
			if (event.type === 'plan_ready' || event.type === 'comparison_ready' || event.type === 'error' || event.type === 'plan_blocked') {
				this._running = false;
				CodeMindConsensusPanel._fireState();
			}
			webview.postMessage(event);
		}));

		CodeMindConsensusPanel._fireState();
	}

	private async _handleWebviewMessage(message: any): Promise<void> {
		if (!message || typeof message.type !== 'string') { return; }

		switch (message.type) {
			case 'fetch_models':
				await this._sendModelCatalogue();
				break;

			case 'start_plan':
				await this._startPlan(message.payload ?? {});
				break;

			case 'stop_plan':
				this._orchestrator.stop();
				break;

			case 'request_round':
				this._running = true;
				CodeMindConsensusPanel._fireState();
				try {
					await this._orchestrator.requestAnotherRound();
				} finally {
					this._running = false;
					CodeMindConsensusPanel._fireState();
				}
				break;

			case 'approve_plan':
				await this._approvePlan(message.payload ?? {});
				break;

			case 'reject_plan':
				this._webview?.postMessage({ type: 'plan_discarded', payload: { message: 'Plan rejected. Nothing was stored.' } });
				break;
		}
	}

	private async _sendModelCatalogue(): Promise<void> {
		let models: ModelConfig[] = [];
		try {
			models = await this._buildGuiModels();
		} catch {
			models = [];
		}
		this._availableModels = models;

		this._webview?.postMessage({
			type: 'models_loaded',
			payload: {
				// Only identity and labels cross the boundary; keys stay in this process.
				models: this._availableModels.map(toPublicModelInfo),
				settings: this._readSettings(),
			}
		});
	}

	private async _startPlan(payload: any): Promise<void> {
		const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
		if (!prompt) { return; }

		const selectedIds: string[] = Array.isArray(payload.selectedModels) ? payload.selectedModels : [];
		const models = this._availableModels.filter(model => selectedIds.includes(model.id));

		const settings = this._readSettings();
		const request: PlanRequest = {
			prompt,
			models,
			mainModel: models.find(model => (model.family ?? inferFamily(model.providerId, model.openRouterId)) === 'anthropic')
				?? models.find(model => /claude/i.test(model.openRouterId)),
			projectContext: await this._buildProjectContext(),
			settings,
		};

		this._running = true;
		CodeMindConsensusPanel._fireState();
		try {
			await this._orchestrator.orchestratePlan(request);
		} catch (error: any) {
			this._running = false;
			CodeMindConsensusPanel._fireState();
			this._webview?.postMessage({ type: 'error', payload: { message: String(error?.message ?? error) } });
		}
	}

	/**
	 * Approve stores the plan (with its Decision Matrix) in the Project Brain. Rejected
	 * plans are discarded by the webview and never reach this method, so they leave no trace.
	 */
	private async _approvePlan(payload: any): Promise<void> {
		const markdown = typeof payload.markdown === 'string' ? payload.markdown : '';
		if (!markdown.trim()) {
			this._webview?.postMessage({ type: 'plan_store_failed', payload: { message: 'There is no plan to store.' } });
			return;
		}

		const decisionMatrix = payload.plan?.decisionMatrix;
		const matrixJson = decisionMatrix ? `\n\n## Decision Matrix (JSON)\n\`\`\`json\n${JSON.stringify(decisionMatrix, null, 2)}\n\`\`\`` : '';
		const text = `# Approved Implementation Plan\n\n${markdown}${matrixJson}`;

		try {
			const folder = this.workspaceContextService.getWorkspace().folders[0];
			const result = await this.engineService.storeProjectBrainMemory({
				cwd: folder?.uri.fsPath,
				text,
			});
			if (result.ok) {
				this._webview?.postMessage({ type: 'plan_stored', payload: { message: 'Plan approved and stored in the Project Brain.' } });
			} else {
				this._webview?.postMessage({ type: 'plan_store_failed', payload: { message: result.error || 'The Project Brain rejected the plan.' } });
			}
		} catch (error: any) {
			this._webview?.postMessage({ type: 'plan_store_failed', payload: { message: String(error?.message ?? error) } });
		}
	}

	private _readSettings(): ConsensusSettings {
		const threshold = clampFraction(this.configurationService.getValue<number>('codemind.consensus.threshold') ?? DEFAULT_CONSENSUS_SETTINGS.threshold);
		const maxRounds = this.configurationService.getValue<number>('codemind.consensus.maxRounds') ?? DEFAULT_CONSENSUS_SETTINGS.maxRounds;
		return { threshold, maxRounds: Math.max(1, Math.min(12, Math.round(maxRounds))) };
	}

	/**
	 * Close the editor tab hosting this panel. Closing the input fires its `onWillDispose`,
	 * which disposes this instance and resets the singleton and composer toggle.
	 */
	private _closeEditorTab(): void {
		const input = this._webviewPanel;
		if (!input) {
			this.dispose();
			return;
		}
		let closed = false;
		for (const group of this.editorGroupsService.groups) {
			if (group.contains(input)) {
				void group.closeEditor(input);
				closed = true;
			}
		}
		if (!closed) {
			this.dispose();
		}
	}

	/**
	 * Builds a short grounding document from the open workspace: folder name,
	 * README.md and package.json. This is what the planning session uses to decide
	 * whether a request belongs to the project.
	 */
	private async _buildProjectContext(): Promise<string> {
		try {
			const folders = this.workspaceContextService.getWorkspace().folders;
			if (!folders.length) {
				return '';
			}
			const root = folders[0].uri;
			const parts: string[] = [`Project: ${folders[0].name}`];

			const readHead = async (path: URI, maxChars: number): Promise<string> => {
				try {
					const stat = await this.fileService.stat(path);
					if (stat.isDirectory || stat.size > 200_000) {
						return '';
					}
					const content = (await this.fileService.readFile(path)).value.toString();
					return content.slice(0, maxChars);
				} catch {
					return '';
				}
			};

			const readme = await readHead(URI.joinPath(root, 'README.md'), 2500);
			if (readme) {
				parts.push(`README:\n${readme}`);
			}

			const pkg = await readHead(URI.joinPath(root, 'package.json'), 1500);
			if (pkg) {
				parts.push(`package.json:\n${pkg}`);
			}

			const joined = parts.join('\n\n');
			return joined.length > 4000 ? joined.slice(0, 4000) : joined;
		} catch {
			return '';
		}
	}

	/**
	 * Builds model configs from the configured providers. Each entry carries the provider's
	 * baseUrl, API key, wire and family, so planning calls route to the right endpoint.
	 */
	private async _buildGuiModels(): Promise<ModelConfig[]> {
		try {
			const providers = this.configurationService.getValue<any[]>('codemind.providers') || [];
			const pickerModels = this.configurationService.getValue<Array<{ providerId: string; model: string }>>('codemind.pickerModels') || [];
			const enabled = providers.filter(provider => provider.enabled !== false);

			// The composer's curated list wins; otherwise expose every model the provider serves.
			const entries = pickerModels.length
				? pickerModels
				: enabled.flatMap(provider => (Array.isArray(provider.models) ? provider.models : [])
					.map((model: string) => ({ providerId: provider.id, model })));

			const models: ModelConfig[] = [];
			for (const entry of entries) {
				if (!entry || typeof entry.providerId !== 'string' || typeof entry.model !== 'string') {
					continue;
				}
				const provider = enabled.find(p => p.id === entry.providerId);
				if (!provider || !Array.isArray(provider.models) || !provider.models.includes(entry.model)) {
					continue; // stale or disabled
				}
				let baseUrl = String(provider.baseUrl || '').replace(/\/+$/, '');
				// The engine treats an empty base URL as "the official API"; the planning panel
				// needs a concrete Messages endpoint, and the document's main model is Claude.
				if (!baseUrl && (provider.wire === 'anthropic' || /anthropic|claude/i.test(`${entry.providerId} ${provider.name || ''}`))) {
					baseUrl = 'https://api.anthropic.com/v1';
				}
				if (!baseUrl) { continue; }
				// A model with no stored key cannot be called, so it must not be offered.
				const apiKey = await this.engineService.getApiKey(entry.providerId).catch(() => '');
				if (!apiKey) { continue; }
				const providerName = provider.name || entry.providerId;
				models.push({
					id: `${entry.providerId}:${entry.model}`,
					displayName: `${entry.model} (${providerName})`,
					openRouterId: entry.model,
					specialty: `via ${providerName}`,
					baseReputationScore: 1.0,
					baseUrl,
					apiKey,
					wire: provider.wire === 'anthropic' ? 'anthropic' : 'openai',
					providerId: entry.providerId,
					providerName,
					family: inferFamily(`${entry.providerId} ${providerName}`, entry.model),
				});
			}
			return models;
		} catch {
			return [];
		}
	}

	private _getHtml(webview: IWebview): string {
		const cssUri = asWebviewUri(FileAccess.asFileUri(`${CodeMindConsensusPanel.MEDIA_ROOT}consensus.css`));
		const jsUri = asWebviewUri(FileAccess.asFileUri(`${CodeMindConsensusPanel.MEDIA_ROOT}consensus.js`));

		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>Multi-Agent Planning</title>
	<link rel="stylesheet" href="${cssUri.toString(true)}">
</head>
<body>
	<div id="root">
		<div class="consensus-container">
			<header class="header">
				<div class="brand">
					<span class="brand-mark" aria-hidden="true">
						<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="6" r="2.4"/><circle cx="5.5" cy="17" r="2.4"/><circle cx="18.5" cy="17" r="2.4"/><path d="M12 8.4L6.6 14.8M12 8.4l5.4 6.4M7.9 17h8.2"/></svg>
					</span>
					<div class="brand-text">
						<h1>Multi-Agent Planning</h1>
						<p>Several models plan independently; a deterministic moderator converges their decisions into one roadmap.</p>
					</div>
				</div>
			</header>

			<div class="input-area">
				<div class="model-selection">
					<div class="model-selection-head">
						<h4>Participating models <span class="hint" id="modelHint"></span></h4>
						<button id="refreshModels" class="btn-secondary" type="button" title="Reload the connected models">Refresh</button>
					</div>
					<div id="modelCheckboxes" class="model-checkboxes"></div>
					<div id="modelSelectionError" class="error-text hidden"></div>
				</div>
				<textarea id="promptInput" rows="4" placeholder="Describe the implementation goal to plan, e.g. 'Design a scalable authentication system for our SaaS platform.'"></textarea>
				<div class="action-row">
					<button id="submitBtn" class="btn-primary" disabled>
						<span class="btn-label">Start planning</span>
					</button>
					<button id="stopBtn" class="btn-secondary hidden" type="button">Stop</button>
				</div>
			</div>

			<div class="status-banner hidden" id="statusBanner">
				<div class="status-dot" aria-hidden="true"></div>
				<div class="status-text">
					<h3 id="currentPhase">Ready</h3>
					<p id="phaseMessage">Waiting for your request…</p>
				</div>
			</div>

			<div class="main-content hidden" id="mainContent">
				<div class="metrics-panel hidden" id="metricsPanel"></div>
				<div class="model-grid" id="modelGrid"></div>
				<div class="event-log-container">
					<h3>Moderator log</h3>
					<div id="eventLog" class="event-log"></div>
				</div>
			</div>

			<div class="comparison hidden" id="comparisonView"></div>

			<div class="final-result hidden" id="finalResult">
				<div class="plan-toolbar">
					<h3 id="planTitle">Unified implementation plan</h3>
					<div class="approval-bar">
						<button id="approveBtn" class="btn-primary" type="button">Approve</button>
						<button id="modifyBtn" class="btn-secondary" type="button">Modify</button>
						<button id="rejectBtn" class="btn-danger" type="button">Reject</button>
						<button id="roundBtn" class="btn-secondary" type="button">Request another round</button>
					</div>
				</div>
				<div id="planView" class="plan-view"></div>
				<textarea id="planEditor" class="plan-editor hidden" spellcheck="false"></textarea>
				<div id="decisionMatrix" class="decision-matrix"></div>
				<div class="notice hidden" id="modifyHint">Edit the plan above, then press Approve to store the edited version.</div>
			</div>
		</div>
	</div>
	<script src="${jsUri.toString(true)}"></script>
</body>
</html>`;
	}
}