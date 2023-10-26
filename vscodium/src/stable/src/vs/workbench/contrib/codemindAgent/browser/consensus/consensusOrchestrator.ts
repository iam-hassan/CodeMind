/*---------------------------------------------------------------------------------------------
 *  CodeMind — Multi-Agent Planning Mode (MAPM), Section 5
 *  The planning session driver.
 *
 *  Flow (§5.6): parallel distribution → normalization → deterministic moderator →
 *  evaluation → focused next round → final plan + Decision Matrix → developer approval.
 *  The moderator never calls a model; only the participant round and the final synthesis do.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../../base/common/event.js';
import { computeQuorum, type ConsensusSettings, type ModelConfig } from './models.js';
import {
	queryPlanningModels,
	synthesizePlan,
	type LLMResponse,
} from './openRouterService.js';
import {
	buildDecisionMatrix,
	buildFocusedSummary,
	buildPlanScaffold,
	evaluateConsensus,
	normalizeResponse,
	renderPlanMarkdown,
	type ConsensusEvaluation,
	type ConsensusMetrics,
	type DecisionMatrix,
	type NormalizedResponse,
	type UnifiedImplementationPlan,
} from './consensusEngine.js';

export type PlanSessionMode = 'single' | 'comparison' | 'consensus';

export interface PlanRequest {
	prompt: string;
	/** Models in the selected consensus profile (1, 2 or 3+). */
	models: readonly ModelConfig[];
	/** The main model (Claude) that writes the final plan. */
	mainModel?: ModelConfig;
	projectContext?: string;
	settings: ConsensusSettings;
	/** Per-model abort budget. */
	timeoutMs?: number;
}

export interface PlanResult {
	sessionId: string;
	mode: PlanSessionMode;
	finalPlanMarkdown: string;
	plan?: UnifiedImplementationPlan;
	comparison?: NormalizedResponse[];
	roundsCompleted: number;
	metrics?: ConsensusMetrics;
	decisionMatrix?: DecisionMatrix;
	participatingModels: string[];
	failedModels: string[];
	error?: string;
}

export interface ConsensusEvent {
	type: string;
	sessionId: string;
	payload: any;
}

interface SessionState {
	sessionId: string;
	request: PlanRequest;
	mode: PlanSessionMode;
	normalized: NormalizedResponse[];
	failed: ModelConfig[];
	roundsCompleted: number;
	evaluation?: ConsensusEvaluation;
	decisionMatrix?: DecisionMatrix;
	result?: PlanResult;
}

function dedupeModels(models: readonly ModelConfig[]): ModelConfig[] {
	const seen = new Set<string>();
	const result: ModelConfig[] = [];
	for (const model of models) {
		if (!model || seen.has(model.id)) { continue; }
		seen.add(model.id);
		result.push(model);
	}
	return result;
}

/** The document's main/final output model is Claude; fall back to the first participant. */
function pickMainModel(request: PlanRequest): ModelConfig | undefined {
	if (request.mainModel) { return request.mainModel; }
	return request.models.find(model => model.family === 'anthropic')
		?? request.models.find(model => /claude/i.test(model.openRouterId))
		?? request.models[0];
}

export class ConsensusOrchestrator {
	private readonly _onDidEmitEvent = new Emitter<ConsensusEvent>();
	public readonly onDidEmitEvent: Event<ConsensusEvent> = this._onDidEmitEvent.event;

	private _stopRequested = false;
	private _running = false;
	private _session: SessionState | undefined;

	private _emit(sessionId: string, type: string, payload: any): void {
		this._onDidEmitEvent.fire({ type, sessionId, payload });
	}

	/** Ask the current session to stop after the in-flight round. */
	public stop(): void {
		this._stopRequested = true;
	}

	public get isRunning(): boolean {
		return this._running;
	}

	/** True when the retained session can be sent back for another round. */
	public get canContinue(): boolean {
		return !!this._session?.evaluation && !this._running;
	}

	// ── Entry point ──────────────────────────────────────────────────────────

	async orchestratePlan(request: PlanRequest): Promise<PlanResult> {
		const models = dedupeModels(request.models);
		const sessionId = `plan-${Date.now()}`;
		this._stopRequested = false;

		const mode: PlanSessionMode = models.length === 1
			? 'single'
			: (models.length === 2 ? 'comparison' : 'consensus');

		this._emit(sessionId, 'plan_started', {
			mode,
			models: models.map(model => ({ id: model.id, displayName: model.displayName })),
			settings: request.settings,
		});

		if (models.length === 0) {
			const message = 'No planning models are available. Connect a provider (and select its models) first.';
			this._emit(sessionId, 'error', { message });
			return this._errorResult(sessionId, mode, message);
		}

		const state: SessionState = {
			sessionId,
			request: { ...request, models },
			mode,
			normalized: [],
			failed: [],
			roundsCompleted: 0,
		};
		this._session = state;

		this._running = true;
		try {
			if (mode === 'single') {
				return await this._runSingle(state);
			}
			if (mode === 'comparison') {
				return await this._runComparison(state);
			}
			await this._runRounds(state, Math.max(1, request.settings.maxRounds));
			return await this._finalize(state);
		} finally {
			this._running = false;
		}
	}

	/**
	 * Manual "request an additional round" from the approval bar. Runs one focused round
	 * against the retained session and re-finalizes.
	 */
	async requestAnotherRound(): Promise<PlanResult | undefined> {
		const state = this._session;
		if (!state || state.mode !== 'consensus' || this._running || !state.evaluation) {
			return undefined;
		}
		this._stopRequested = false;
		this._running = true;
		try {
			await this._runRounds(state, 1);
			return await this._finalize(state);
		} finally {
			this._running = false;
		}
	}

	// ── Single model (§5.5) ─────────────────────────────────────────────────

	private async _runSingle(state: SessionState): Promise<PlanResult> {
		const model = state.request.models[0];
		this._emit(state.sessionId, 'round_started', { round: 1, active: 1, failed: 0 });
		const responses = await queryPlanningModels([model], state.request.prompt, {
			timeoutMs: state.request.timeoutMs,
			projectContext: state.request.projectContext,
		}, (modelId, response) => this._emit(state.sessionId, 'model_response', {
			round: 1, ...this._publicResponse(modelId, response),
		}));

		const response = responses[0];
		if (!response || response.error) {
			const message = response?.error ?? 'The model did not return a plan.';
			this._emit(state.sessionId, 'error', { message });
			return this._errorResult(state.sessionId, 'single', message);
		}

		const normalized = normalizeResponse(response);
		state.normalized = [normalized];
		state.roundsCompleted = 1;
		const quorum = computeQuorum(1, 1, 0, state.request.settings);
		const evaluation = evaluateConsensus([normalized], quorum, state.request.settings, 1);
		const decisionMatrix = buildDecisionMatrix([normalized], evaluation, 1);
		state.evaluation = evaluation;
		state.decisionMatrix = decisionMatrix;

		const plan = buildPlanScaffold(state.request.prompt, [normalized], evaluation, decisionMatrix, 1);
		const markdown = renderPlanMarkdown(plan);
		const result: PlanResult = {
			sessionId: state.sessionId,
			mode: 'single',
			finalPlanMarkdown: markdown,
			plan,
			roundsCompleted: 1,
			metrics: evaluation.metrics,
			decisionMatrix,
			participatingModels: [normalized.modelId],
			failedModels: [],
		};
		state.result = result;
		this._emit(state.sessionId, 'plan_ready', {
			mode: 'single', markdown, plan, metrics: evaluation.metrics, decisionMatrix,
		});
		return result;
	}

	// ── Two models: Comparison Mode (§5.5) ──────────────────────────────────

	private async _runComparison(state: SessionState): Promise<PlanResult> {
		const responses = await queryPlanningModels(state.request.models, state.request.prompt, {
			timeoutMs: state.request.timeoutMs,
			projectContext: state.request.projectContext,
		}, (modelId, response) => this._emit(state.sessionId, 'model_response', {
			round: 1, ...this._publicResponse(modelId, response),
		}));

		const usable = responses.filter(response => !response.error);
		const failed = responses.filter(response => !!response.error);
		const normalized = usable.map(normalizeResponse);
		state.normalized = normalized;
		state.failed = state.request.models.filter(model => failed.some(response => response.modelId === model.id));
		state.roundsCompleted = 1;

		for (const response of failed) {
			this._emit(state.sessionId, 'model_dropped', { modelId: response.modelId, reason: response.error });
		}
		this._emit(state.sessionId, 'comparison_ready', {
			responses: normalized.map(response => this._publicNormalized(response)),
			note: 'Two models were compared manually — no automatic consensus was attempted.',
		});

		const result: PlanResult = {
			sessionId: state.sessionId,
			mode: 'comparison',
			finalPlanMarkdown: '',
			comparison: normalized,
			roundsCompleted: 1,
			participatingModels: normalized.map(response => response.modelId),
			failedModels: state.failed.map(model => model.id),
		};
		if (normalized.length === 0) {
			const message = failed[0]?.error ?? 'Neither model returned a plan.';
			this._emit(state.sessionId, 'error', { message });
			result.error = message;
		}
		state.result = result;
		return result;
	}

	// ── Three or more: full consensus (§5.6) ────────────────────────────────

	private async _runRounds(state: SessionState, roundsToRun: number): Promise<void> {
		const settings = state.request.settings;
		for (let index = 0; index < roundsToRun; index++) {
			if (this._stopRequested) {
				this._emit(state.sessionId, 'notice', { level: 'info', message: 'Stopped at your request. Preparing the plan from the rounds so far.' });
				return;
			}
			if (state.mode !== 'consensus') { return; }

			const round = state.roundsCompleted + 1;
			const activeModels = state.request.models.filter(model => !state.failed.some(failed => failed.id === model.id));
			if (activeModels.length === 0) { return; }

			this._emit(state.sessionId, 'round_started', { round, active: activeModels.length, failed: state.failed.length });
			if (round > 1 && state.evaluation) {
				this._emit(state.sessionId, 'phase', {
					phase: 'round',
					round,
					message: `Round ${round}: sending only the conflicting decisions back to the models.`,
				});
			}

			const focusedSummary = round > 1 && state.evaluation
				? buildFocusedSummary(state.evaluation, round - 1)
				: undefined;

			const responses = await queryPlanningModels(activeModels, state.request.prompt, {
				timeoutMs: state.request.timeoutMs,
				projectContext: state.request.projectContext,
				focusedSummary,
			}, (modelId, response) => this._emit(state.sessionId, 'model_response', {
				round, ...this._publicResponse(modelId, response),
			}));

			for (const response of responses.filter(r => !!r.error)) {
				if (!state.failed.some(failed => failed.id === response.modelId)) {
					const model = state.request.models.find(m => m.id === response.modelId);
					if (model) { state.failed.push(model); }
					this._emit(state.sessionId, 'model_dropped', { modelId: response.modelId, reason: response.error });
				}
			}

			for (const response of responses.filter(r => !r.error)) {
				const normalized = normalizeResponse(response);
				const existing = state.normalized.findIndex(item => item.modelId === normalized.modelId);
				if (existing >= 0) { state.normalized[existing] = normalized; } else { state.normalized.push(normalized); }
				this._emit(state.sessionId, 'model_normalized', {
					round,
					modelId: normalized.modelId,
					displayName: normalized.displayName,
					sections: normalized.sections,
					confidence: normalized.confidence,
				});
			}
			// A model removed from later rounds contributes nothing further.
			state.normalized = state.normalized.filter(item => !state.failed.some(failed => failed.id === item.modelId));
			state.roundsCompleted = round;

			const quorum = computeQuorum(state.request.models.length, state.normalized.length, state.failed.length, settings);
			const evaluation = evaluateConsensus(state.normalized, quorum, settings, round);
			const decisionMatrix = buildDecisionMatrix(state.normalized, evaluation, round);
			state.evaluation = evaluation;
			state.decisionMatrix = decisionMatrix;

			this._emit(state.sessionId, 'evaluation_complete', {
				round,
				metrics: evaluation.metrics,
				thresholdMet: evaluation.thresholdMet,
				quorum,
				strongAgreement: evaluation.strongAgreement,
				needsAnotherRound: evaluation.needsAnotherRound,
				developerChoice: evaluation.developerChoice,
				gaps: evaluation.gaps,
			});

			if (state.normalized.length < 3) {
				state.mode = 'comparison';
				this._emit(state.sessionId, 'comparison_mode', {
					reason: `Fewer than three models remain active (${state.normalized.length}), so CodeMind switched to Comparison Mode.`,
					responses: state.normalized.map(response => this._publicNormalized(response)),
				});
				return;
			}
			if (evaluation.thresholdMet) {
				this._emit(state.sessionId, 'consensus_reached', {
					round,
					agreement: evaluation.metrics.overallAgreement,
					threshold: settings.threshold,
					quorum,
				});
				return;
			}
			if (!quorum.valid) {
				this._emit(state.sessionId, 'notice', {
					level: 'warning',
					message: `The fault-tolerance bound n >= 3f+1 is no longer met (${quorum.total} total, ${quorum.faulty} dropped). Finishing with the responses available.`,
				});
				return;
			}
		}
	}

	// ── Finalization (§5.6 Steps 8-10) ──────────────────────────────────────

	private async _finalize(state: SessionState): Promise<PlanResult> {
		if (state.mode === 'comparison') {
			if (state.normalized.length === 0) {
				const message = 'No model returned a usable plan. Check the provider keys and endpoints, then try again.';
				this._emit(state.sessionId, 'error', { message });
				const failed = this._errorResult(state.sessionId, 'comparison', message);
				state.result = failed;
				return failed;
			}
			const result: PlanResult = {
				sessionId: state.sessionId,
				mode: 'comparison',
				finalPlanMarkdown: '',
				comparison: state.normalized,
				roundsCompleted: state.roundsCompleted,
				participatingModels: state.normalized.map(response => response.modelId),
				failedModels: state.failed.map(model => model.id),
			};
			this._emit(state.sessionId, 'comparison_ready', {
				responses: state.normalized.map(response => this._publicNormalized(response)),
				note: 'Comparison Mode: the remaining responses are shown side by side for manual review.',
			});
			state.result = result;
			return result;
		}

		const settings = state.request.settings;
		const quorum = computeQuorum(state.request.models.length, state.normalized.length, state.failed.length, settings);
		const evaluation = state.evaluation
			?? evaluateConsensus(state.normalized, quorum, settings, state.roundsCompleted);
		const decisionMatrix = state.decisionMatrix
			?? buildDecisionMatrix(state.normalized, evaluation, state.roundsCompleted);
		const plan = buildPlanScaffold(
			state.request.prompt,
			state.normalized,
			evaluation,
			decisionMatrix,
			state.roundsCompleted,
		);

		let markdown = renderPlanMarkdown(plan);
		const mainModel = pickMainModel(state.request);
		if (mainModel && state.normalized.length > 0) {
			this._emit(state.sessionId, 'phase', {
				phase: 'synthesis',
				message: `${mainModel.displayName} is writing the final plan from the settled decisions…`,
			});
			try {
				const synthesized = await synthesizePlan(mainModel, plan, state.normalized, state.request.timeoutMs);
				if (synthesized.trim()) { markdown = synthesized; }
			} catch (error: any) {
				this._emit(state.sessionId, 'synthesis_failed', {
					message: `The main model could not write the plan (${String(error?.message ?? error)}); showing the moderator's structured plan instead.`,
				});
			}
		}

		const result: PlanResult = {
			sessionId: state.sessionId,
			mode: 'consensus',
			finalPlanMarkdown: markdown,
			plan,
			roundsCompleted: state.roundsCompleted,
			metrics: evaluation.metrics,
			decisionMatrix,
			participatingModels: state.normalized.map(response => response.modelId),
			failedModels: state.failed.map(model => model.id),
		};
		state.result = result;
		this._emit(state.sessionId, 'plan_ready', {
			mode: 'consensus',
			markdown,
			plan,
			metrics: evaluation.metrics,
			decisionMatrix,
		});
		return result;
	}

	// ── Helpers ─────────────────────────────────────────────────────────────

	private _publicResponse(modelId: string, response: LLMResponse): Record<string, unknown> {
		return {
			modelId,
			displayName: response.displayName,
			answer: response.answer,
			reasoning: response.reasoning,
			confidence: response.confidence,
			error: response.error,
			timedOut: response.timedOut,
		};
	}

	private _publicNormalized(response: NormalizedResponse): Record<string, unknown> {
		return {
			modelId: response.modelId,
			displayName: response.displayName,
			sections: response.sections,
			confidence: response.confidence,
			missingSections: response.missingSections,
		};
	}

	private _errorResult(sessionId: string, mode: PlanSessionMode, message: string): PlanResult {
		return {
			sessionId,
			mode,
			finalPlanMarkdown: '',
			roundsCompleted: 0,
			participatingModels: [],
			failedModels: [],
			error: message,
		};
	}
}