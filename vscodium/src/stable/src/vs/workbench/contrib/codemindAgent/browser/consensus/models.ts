/*---------------------------------------------------------------------------------------------
 *  CodeMind — Multi-Agent Planning Mode (MAPM), Section 5
 *  Model configuration and the fault-tolerance quorum rule.
 *
 *  The planning window consumes the same providers the CodeMind Agent uses
 *  (codemind.providers + codemind.pickerModels + secret-storage keys), and the developer
 *  selects the participating models directly.
 *--------------------------------------------------------------------------------------------*/

/** The model family a model belongs to, inferred from provider + model slug. */
export type ProviderFamily =
	| 'anthropic'
	| 'openai'
	| 'google'
	| 'deepseek'
	| 'qwen'
	| 'moonshot'
	| 'other';

export interface ModelConfig {
	id: string;
	displayName: string;
	openRouterId: string;
	specialty: string;
	baseReputationScore: number;
	/**
	 * Set only for models curated in the GUI (`codemind.providers` / `codemind.pickerModels`).
	 * When present the call routes to this provider's endpoint with its own key. These fields
	 * never cross to a webview — see `CodeMindConsensusPanel._buildGuiModels`.
	 */
	baseUrl?: string;
	apiKey?: string;
	/** Request/response shape of the provider: Anthropic Messages vs OpenAI Chat Completions. */
	wire?: 'anthropic' | 'openai';
	/** Provider identity, kept for labels. */
	providerId?: string;
	providerName?: string;
	/** Inferred family, used for the model label in the window. */
	family?: ProviderFamily;
}

/**
 * The subset of a model that is safe to hand to the planning webview: identity and
 * labels only, never `apiKey`/`baseUrl`.
 */
export interface PublicModelInfo {
	id: string;
	displayName: string;
	specialty: string;
	family: ProviderFamily;
}

export function toPublicModelInfo(model: ModelConfig): PublicModelInfo {
	return {
		id: model.id,
		displayName: model.displayName,
		specialty: model.specialty,
		family: model.family ?? inferFamily(model.providerId, model.openRouterId),
	};
}

/**
 * Infer the model family from the provider id/name and the model slug. Deliberately
 * permissive: an unknown provider is `other`, never mis-labelled as a competitor.
 */
export function inferFamily(providerHint: string | undefined, modelSlug: string): ProviderFamily {
	const haystack = `${providerHint ?? ''} ${modelSlug}`.toLowerCase();
	if (/anthropic|claude/.test(haystack)) { return 'anthropic'; }
	if (/deepseek/.test(haystack)) { return 'deepseek'; }
	if (/qwen|alibaba|tongyi/.test(haystack)) { return 'qwen'; }
	if (/moonshot|kimi/.test(haystack)) { return 'moonshot'; }
	if (/google|gemini|gemma/.test(haystack)) { return 'google'; }
	if (/openai|gpt|o1|o3|o4/.test(haystack)) { return 'openai'; }
	return 'other';
}

// ── Consensus settings + quorum (§5.5, §5.6 Step 6) ──────────────────────────

export interface ConsensusSettings {
	/** Agreement fraction required to stop iterating; default 2/3 (66.67%). */
	threshold: number;
	/** Hard cap on planning rounds. */
	maxRounds: number;
}

export const DEFAULT_CONSENSUS_SETTINGS: ConsensusSettings = {
	threshold: 2 / 3,
	maxRounds: 5,
};

export interface ConsensusQuorum {
	/** Models selected when the session began. */
	total: number;
	/** Models with a usable response in the current round. */
	active: number;
	/** Models removed because they failed, timed out or were flagged. */
	faulty: number;
	/** `total >= 3f + 1` — the Byzantine validity bound. */
	valid: boolean;
	/** Fraction required to declare consensus (the configured threshold). */
	requiredFraction: number;
	/** Whole-model count that must agree: `ceil(active * threshold)`. */
	requiredAgreementCount: number;
}

/**
 * The document's fault-tolerance rule: `n >= 3f + 1` and at least ~66.67% agreement
 * (5 of 7 in its worked example). `f` is the count of failed/faulty models; the required
 * agreement fraction is configurable and defaults to two thirds.
 */
export function computeQuorum(total: number, active: number, faulty: number, settings: ConsensusSettings): ConsensusQuorum {
	const threshold = clampFraction(settings.threshold);
	return {
		total,
		active,
		faulty,
		valid: total >= 3 * faulty + 1,
		requiredFraction: threshold,
		requiredAgreementCount: Math.max(1, Math.ceil(active * threshold)),
	};
}

export function clampFraction(value: number): number {
	if (!Number.isFinite(value)) { return 2 / 3; }
	return Math.min(1, Math.max(0.5, value));
}

// ── Catalogue (secondary source) ─────────────────────────────────────────────
//
// The developer's connected providers are the primary source. This small catalogue keeps
// the window usable before any provider is configured; entries are OpenRouter slugs and
// only work when an OpenRouter key is supplied. No key is committed to the repository.

export const LLM_MODELS: ModelConfig[] = [];

export const OPENROUTER_CONFIG = {
	baseUrl: 'https://openrouter.ai/api/v1',
	siteUrl: 'http://localhost:3000',
	siteName: 'CodeMind Planning',
};

/**
 * The catalogue is empty by default: the planning window uses the models the developer
 * connected. Kept as a function so the panel can ask without special-casing an absent network.
 */
export async function fetchFreeModels(): Promise<ModelConfig[]> {
	return LLM_MODELS;
}