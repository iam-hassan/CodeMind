/*---------------------------------------------------------------------------------------------
 *  CodeMind — Multi-Agent Planning Mode (MAPM), Section 5
 *  The deterministic Moderator Agent (not an LLM) and its evaluation model.
 *
 *  This module owns everything the document assigns to the moderator:
 *    - Response normalization into the standardized engineering representation (§5.6 Step 3)
 *    - Comparison, conflict detection, grouping and gap finding        (§5.6 Step 4)
 *    - The multi-metric evaluation                                      (§5.6 Step 5)
 *    - The focused next-round summary                                   (§5.6 Step 6)
 *    - The Unified Implementation Plan and Decision Matrix              (§5.6 Steps 8-9)
 *
 *  It performs no network calls and reads no clock beyond `Date.now()` for timestamps,
 *  so a given set of responses always yields the same evaluation.
 *--------------------------------------------------------------------------------------------*/

import type { LLMResponse } from './openRouterService.js';
import type { ConsensusQuorum, ConsensusSettings } from './models.js';

// ── Standardized representation (§5.6 Step 3) ───────────────────────────────

export type SectionKey =
	| 'architecture'
	| 'techStack'
	| 'folderStructure'
	| 'authentication'
	| 'database'
	| 'api'
	| 'security'
	| 'testing'
	| 'deployment'
	| 'complexity'
	| 'tradeoffs';

export const SECTION_ORDER: readonly SectionKey[] = [
	'architecture', 'techStack', 'folderStructure', 'authentication', 'database',
	'api', 'security', 'testing', 'deployment', 'complexity', 'tradeoffs',
];

export const SECTION_LABELS: Record<SectionKey, string> = {
	architecture: 'Recommended architecture',
	techStack: 'Technology stack with versions',
	folderStructure: 'Folder structure',
	authentication: 'Authentication strategy',
	database: 'Database design',
	api: 'API design',
	security: 'Security approach',
	testing: 'Testing strategy',
	deployment: 'Deployment approach',
	complexity: 'Estimated implementation complexity',
	tradeoffs: 'Advantages, disadvantages and risks',
};

/** The decision axes the moderator settles. `complexity`/`tradeoffs` are informational. */
export const DECISION_SECTIONS: readonly SectionKey[] = [
	'architecture', 'techStack', 'folderStructure', 'authentication',
	'database', 'api', 'security', 'testing', 'deployment',
];

export interface NormalizedResponse {
	modelId: string;
	displayName: string;
	/** Every section rendered to text (arrays joined with '; '). */
	sections: Record<SectionKey, string>;
	technologyStack: string[];
	advantages: string[];
	disadvantages: string[];
	risks: string[];
	reasoning: string;
	confidence: number;
	/** The model's own text, kept for the final synthesis prompt. */
	rawText: string;
	missingSections: SectionKey[];
}

function asString(value: unknown): string {
	if (typeof value === 'string') { return value.trim(); }
	if (Array.isArray(value)) { return value.map(v => asString(v)).filter(Boolean).join('; '); }
	if (value === undefined || value === null) { return ''; }
	return String(value).trim();
}

function asStringArray(value: unknown): string[] {
	if (Array.isArray(value)) { return value.map(v => asString(v)).filter(Boolean); }
	const text = asString(value);
	if (!text) { return []; }
	return text.split(/\r?\n|;\s*/).map(s => s.replace(/^[\s\-*•\d.]+/, '').trim()).filter(Boolean);
}

function first(...values: unknown[]): string {
	for (const value of values) {
		const text = asString(value);
		if (text) { return text; }
	}
	return '';
}

/** Map markdown headings in a free-text answer onto the standard sections. */
function sectionsFromText(text: string): Partial<Record<SectionKey, string>> {
	const result: Partial<Record<SectionKey, string>> = {};
	const matchers: Array<[SectionKey, RegExp]> = [
		['architecture', /architecture|overview|approach/i],
		['techStack', /tech(nology)?\s*stack|stack|librar/i],
		['folderStructure', /folder|directory|structure/i],
		['authentication', /auth(entication)?|login/i],
		['database', /database|schema|data model/i],
		['api', /\bapi\b|endpoint/i],
		['security', /security|threat/i],
		['testing', /test(ing)?|qa\b/i],
		['deployment', /deploy|hosting|release|ci\/cd/i],
		['complexity', /complexity|effort/i],
		['tradeoffs', /advantage|disadvantage|risk|trade-?off/i],
	];
	const lines = text.split(/\r?\n/);
	let current: SectionKey | undefined;
	let buffer: string[] = [];
	const flush = () => {
		if (current && buffer.length) {
			result[current] = `${result[current] ? result[current] + '\n' : ''}${buffer.join('\n').trim()}`;
		}
		buffer = [];
	};
	for (const line of lines) {
		const heading = /^#{1,6}\s+(.*)$/.exec(line);
		if (heading) {
			flush();
			current = matchers.find(([, re]) => re.test(heading[1]))?.[0];
			continue;
		}
		if (current) { buffer.push(line); }
	}
	flush();
	return result;
}

/**
 * Convert one model response into the standardized engineering representation. A model
 * that returned the requested JSON is read structurally; a model that answered in prose
 * falls back to heading detection, and anything still missing is reported as a gap.
 */
export function normalizeResponse(response: LLMResponse): NormalizedResponse {
	const structured = response.structured as Record<string, unknown> | undefined;
	const textSections = sectionsFromText(response.answer ?? '');

	const technologyStack = asStringArray(
		structured?.technologyStack ?? structured?.techStack ?? structured?.stack
	);
	const advantages = asStringArray(structured?.advantages);
	const disadvantages = asStringArray(structured?.disadvantages);
	const risks = asStringArray(structured?.risks ?? structured?.potentialRisks);

	const sections: Record<SectionKey, string> = {
		architecture: first(structured?.recommendedArchitecture, structured?.architecture, textSections.architecture),
		techStack: technologyStack.join('; '),
		folderStructure: first(structured?.folderStructure, structured?.folder, textSections.folderStructure),
		authentication: first(structured?.authenticationStrategy, structured?.authentication, textSections.authentication),
		database: first(structured?.databaseDesign, structured?.database, textSections.database),
		api: first(structured?.apiDesign, structured?.api, textSections.api),
		security: first(structured?.securityApproach, structured?.security, textSections.security),
		testing: first(structured?.testingStrategy, structured?.testing, textSections.testing),
		deployment: first(structured?.deploymentApproach, structured?.deployment, textSections.deployment),
		complexity: first(structured?.complexity, structured?.estimatedComplexity, textSections.complexity),
		tradeoffs: [
			advantages.length ? `Advantages: ${advantages.join('; ')}` : '',
			disadvantages.length ? `Disadvantages: ${disadvantages.join('; ')}` : '',
			risks.length ? `Risks: ${risks.join('; ')}` : '',
			textSections.tradeoffs ?? '',
		].filter(Boolean).join('\n'),
	};

	const missingSections = SECTION_ORDER.filter(key => !sections[key].trim());

	return {
		modelId: response.modelId,
		displayName: response.displayName,
		sections,
		technologyStack,
		advantages,
		disadvantages,
		risks,
		reasoning: response.reasoning || '',
		confidence: Number.isFinite(response.confidence) ? response.confidence : 0.7,
		rawText: response.structured ? JSON.stringify(response.structured, null, 2) : (response.answer || ''),
		missingSections,
	};
}

// ── Comparison primitives ───────────────────────────────────────────────────

const STOP_WORDS = new Set([
	'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'into', 'is',
	'it', 'of', 'on', 'or', 'that', 'the', 'to', 'use', 'used', 'using', 'with', 'will',
	'we', 'our', 'can', 'should', 'this', 'these', 'those', 'via', 'per', 'each', 'all',
]);

function tokens(text: string): Set<string> {
	const set = new Set<string>();
	for (const raw of text.toLowerCase().split(/[^a-z0-9+#.]+/)) {
		const word = raw.replace(/^\.+|\.+$/g, '');
		if (word.length >= 2 && !STOP_WORDS.has(word)) { set.add(word); }
	}
	return set;
}

export function similarity(a: string, b: string): number {
	const A = tokens(a);
	const B = tokens(b);
	if (A.size === 0 || B.size === 0) { return 0; }
	let intersection = 0;
	for (const word of A) { if (B.has(word)) { intersection++; } }
	const union = A.size + B.size - intersection;
	return union === 0 ? 0 : intersection / union;
}

export interface ValueCluster {
	representative: string;
	modelIds: string[];
	modelNames: string[];
}

/** Greedy deterministic clustering of the values proposed for one section. */
export function clusterValues(values: ReadonlyArray<{ modelId: string; modelName: string; value: string; confidence: number }>): ValueCluster[] {
	const clusters: ValueCluster[] = [];
	for (const entry of values) {
		if (!entry.value.trim()) { continue; }
		let target = clusters.find(cluster => similarity(cluster.representative, entry.value) >= 0.45);
		if (!target) {
			target = { representative: entry.value, modelIds: [], modelNames: [] };
			clusters.push(target);
		}
		target.modelIds.push(entry.modelId);
		target.modelNames.push(entry.modelName);
	}
	// Deterministic order: largest cluster first, then alphabetically by representative.
	clusters.sort((a, b) => b.modelIds.length - a.modelIds.length || a.representative.localeCompare(b.representative));
	return clusters;
}

// ── Evaluation (§5.6 Step 5) ────────────────────────────────────────────────

export interface ConsensusMetrics {
	architectureAgreement: number;
	technologyStackAgreement: number;
	securityCoverage: number;
	scalability: number;
	maintainability: number;
	implementationCompleteness: number;
	confidenceScore: number;
	conflictSeverity: number;
	overallAgreement: number;
}

export interface SectionResult {
	agreement: number;
	/** Values that were actually provided (may be fewer than the participant count). */
	responded: number;
	total: number;
	clusters: ValueCluster[];
}

export interface ConsensusEvaluation {
	round: number;
	quorum: ConsensusQuorum;
	metrics: ConsensusMetrics;
	thresholdMet: boolean;
	details: Record<SectionKey, SectionResult>;
	strongAgreement: SectionKey[];
	needsAnotherRound: SectionKey[];
	developerChoice: SectionKey[];
	gaps: SectionKey[];
}

function round4(value: number): number {
	return Math.round(value * 10000) / 10000;
}

function average(values: readonly number[]): number {
	return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}

export function evaluateConsensus(
	responses: readonly NormalizedResponse[],
	quorum: ConsensusQuorum,
	settings: ConsensusSettings,
	round: number,
): ConsensusEvaluation {
	const total = responses.length;
	const details = {} as Record<SectionKey, SectionResult>;

	for (const section of SECTION_ORDER) {
		const values = responses.map(response => ({
			modelId: response.modelId,
			modelName: response.displayName,
			value: response.sections[section],
			confidence: response.confidence,
		}));
		const responded = values.filter(entry => entry.value.trim()).length;
		const clusters = clusterValues(values);
		// Omission counts against agreement: the participant count is the denominator.
		const topCount = clusters[0]?.modelIds.length ?? 0;
		details[section] = {
			agreement: total ? round4(topCount / total) : 0,
			responded,
			total,
			clusters,
		};
	}

	const agreementOf = (section: SectionKey): number => details[section]?.agreement ?? 0;
	const coverageOf = (section: SectionKey): number => {
		const detail = details[section];
		return detail && detail.total ? detail.responded / detail.total : 0;
	};

	const architectureAgreement = agreementOf('architecture');
	const technologyStackAgreement = agreementOf('techStack');
	const securityCoverage = round4(coverageOf('security') * agreementOf('security'));
	const scalability = round4(average([agreementOf('architecture'), agreementOf('deployment')]));
	const maintainability = round4(average([agreementOf('folderStructure'), agreementOf('testing')]));

	const totalCells = total * SECTION_ORDER.length;
	const filledCells = SECTION_ORDER.reduce((sum, section) => sum + details[section].responded, 0);
	const implementationCompleteness = totalCells ? round4(filledCells / totalCells) : 0;
	const confidenceScore = round4(average(responses.map(response => response.confidence)));

	// Weighted agreement over the decision axes; architecture and stack carry the most
	// weight because they constrain every later decision.
	const weights: Array<[SectionKey, number]> = [
		['architecture', 2], ['techStack', 2], ['authentication', 1.5], ['database', 1.5],
		['api', 1], ['security', 1], ['testing', 0.75], ['deployment', 0.75], ['folderStructure', 0.5],
	];
	const weightTotal = weights.reduce((sum, [, weight]) => sum + weight, 0);
	const overallAgreement = round4(
		weights.reduce((sum, [section, weight]) => sum + agreementOf(section) * weight, 0) / weightTotal
	);
	const conflictSeverity = round4(1 - overallAgreement);

	const strongAgreement: SectionKey[] = [];
	const needsAnotherRound: SectionKey[] = [];
	const developerChoice: SectionKey[] = [];
	const gaps: SectionKey[] = [];

	for (const section of DECISION_SECTIONS) {
		const detail = details[section];
		if (detail.responded === 0) {
			gaps.push(section);
			continue;
		}
		if (detail.agreement >= settings.threshold) {
			strongAgreement.push(section);
			continue;
		}
		if (detail.clusters.length >= 2) {
			const second = detail.clusters[1].modelIds.length;
			const first = detail.clusters[0].modelIds.length;
			// A near-tie is a decision the developer should make, not another round.
			if (detail.total > 0 && (first - second) / detail.total <= 0.2) {
				developerChoice.push(section);
			} else {
				needsAnotherRound.push(section);
			}
		}
	}

	const metrics: ConsensusMetrics = {
		architectureAgreement,
		technologyStackAgreement,
		securityCoverage,
		scalability,
		maintainability,
		implementationCompleteness,
		confidenceScore,
		conflictSeverity,
		overallAgreement,
	};

	// Consensus means the overall agreement clears the threshold *and* no decision axis
	// still needs another round, is a near-tie for the developer, or was left unaddressed.
	const thresholdMet = quorum.valid
		&& overallAgreement >= settings.threshold
		&& needsAnotherRound.length === 0
		&& developerChoice.length === 0
		&& gaps.length === 0;

	return {
		round,
		quorum,
		metrics,
		thresholdMet,
		details,
		strongAgreement,
		needsAnotherRound,
		developerChoice,
		gaps,
	};
}

// ── Decision Matrix (§5.6 Step 9) ───────────────────────────────────────────

export interface DecisionRecommendation {
	modelId: string;
	modelName: string;
	recommendation: string;
	reason: string;
}

export interface RejectedAlternative {
	alternative: string;
	recommendedBy: string[];
	reason: string;
}

export interface DecisionEntry {
	section: SectionKey;
	decision: string;
	recommendations: DecisionRecommendation[];
	finalDecision: string;
	reason: string;
	rejected: RejectedAlternative[];
	agreement: number;
}

export interface DecisionMatrix {
	generatedAt: string;
	round: number;
	entries: DecisionEntry[];
}

export function buildDecisionMatrix(
	responses: readonly NormalizedResponse[],
	evaluation: ConsensusEvaluation,
	round: number,
): DecisionMatrix {
	const entries: DecisionEntry[] = [];
	for (const section of DECISION_SECTIONS) {
		const detail = evaluation.details[section];
		const finalDecision = detail.clusters[0]?.representative ?? 'Not addressed';
		const recommendations: DecisionRecommendation[] = responses.map(response => ({
			modelId: response.modelId,
			modelName: response.displayName,
			recommendation: response.sections[section] || 'Not addressed',
			reason: response.reasoning || '',
		}));
		const rejected: RejectedAlternative[] = detail.clusters.slice(1).map(cluster => ({
			alternative: cluster.representative,
			recommendedBy: cluster.modelNames,
			reason: `Proposed by ${cluster.modelIds.length} of ${responses.length} model(s); the majority chose a different approach.`,
		}));
		const topCount = detail.clusters[0]?.modelIds.length ?? 0;
		entries.push({
			section,
			decision: SECTION_LABELS[section],
			recommendations,
			finalDecision,
			reason: topCount === responses.length && responses.length > 0
				? `Unanimous agreement across all ${responses.length} model(s).`
				: `${topCount} of ${responses.length} model(s) agreed on this decision.`,
			rejected,
			agreement: detail.agreement,
		});
	}
	return { generatedAt: new Date().toISOString(), round, entries };
}

// ── Focused next-round summary (§5.6 Step 6) ───────────────────────────────

function short(text: string, max = 220): string {
	const compact = text.replace(/\s+/g, ' ').trim();
	return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

/**
 * Prepare the next round's prompt. Only the conflicting decisions and unaddressed
 * aspects are included — never the other models' full responses.
 */
export function buildFocusedSummary(evaluation: ConsensusEvaluation, round: number): string {
	const lines: string[] = [];
	const sections = [...evaluation.needsAnotherRound];
	if (sections.length === 0 && evaluation.gaps.length === 0 && evaluation.developerChoice.length > 0) {
		sections.push(...evaluation.developerChoice);
	}

	for (const section of sections) {
		const detail = evaluation.details[section];
		lines.push(`${SECTION_LABELS[section]}:`);
		for (const cluster of detail.clusters) {
			lines.push(`  - ${cluster.modelNames.join(', ')} proposed: ${short(cluster.representative)}`);
		}
	}

	if (evaluation.gaps.length > 0) {
		lines.push('Aspects no participant addressed yet:');
		for (const section of evaluation.gaps) {
			lines.push(`  - ${SECTION_LABELS[section]}`);
		}
	}

	if (lines.length === 0) {
		return '';
	}
	return `Conflicting / missing decisions from round ${round}:\n${lines.join('\n')}\n\nReconsider only these points; keep every other decision unchanged.`;
}

// ── Unified Implementation Plan (§5.6 Step 8) ──────────────────────────────

export interface UnifiedImplementationPlan {
	title: string;
	prompt: string;
	generatedAt: string;
	roundsCompleted: number;
	consensusScore: number;
	metrics: ConsensusMetrics;
	quorum: ConsensusQuorum;
	architecture: string;
	technologyStack: string[];
	folderStructure: string;
	implementationPhases: string[];
	authentication: string;
	database: string;
	api: string;
	security: string;
	testing: string;
	deployment: string;
	risks: string[];
	rejectedAlternatives: Array<{ decision: string; alternative: string; reason: string }>;
	decisionMatrix: DecisionMatrix;
	contributions: Array<{ modelId: string; modelName: string; confidence: number }>;
}

function unique(values: readonly string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const value of values) {
		const key = value.trim().toLowerCase();
		if (!key || seen.has(key)) { continue; }
		seen.add(key);
		result.push(value.trim());
	}
	return result;
}

function buildPhases(plan: Pick<UnifiedImplementationPlan, 'database' | 'authentication' | 'api' | 'testing' | 'security' | 'deployment'>): string[] {
	const phases = ['Set up the repository, folder structure and toolchain'];
	if (plan.database) { phases.push('Implement the database layer'); }
	if (plan.authentication) { phases.push('Implement authentication and authorisation'); }
	if (plan.api) { phases.push('Implement the API surface'); }
	phases.push('Build the primary user-facing features');
	if (plan.testing) { phases.push('Add the automated test suite'); }
	if (plan.security) { phases.push('Harden security and add observability'); }
	if (plan.deployment) { phases.push('Prepare deployment and release'); }
	return phases.map((phase, index) => `${index + 1}. ${phase}`);
}

export function buildPlanScaffold(
	prompt: string,
	responses: readonly NormalizedResponse[],
	evaluation: ConsensusEvaluation,
	decisionMatrix: DecisionMatrix,
	roundsCompleted: number,
): UnifiedImplementationPlan {
	const architecture = decisionMatrix.entries.find(e => e.section === 'architecture')?.finalDecision ?? '';
	const technologyStack = responses.flatMap(response => response.technologyStack).map(item => item.trim()).filter(Boolean);
	const risks = unique(responses.flatMap(response => [
		...response.risks,
		...response.disadvantages,
	])).slice(0, 20);
	const rejectedAlternatives = decisionMatrix.entries.flatMap(entry =>
		entry.rejected.map(rejected => ({
			decision: entry.decision,
			alternative: rejected.alternative,
			reason: rejected.reason,
		}))
	);

	const plan: UnifiedImplementationPlan = {
		title: 'Unified Implementation Plan',
		prompt,
		generatedAt: new Date().toISOString(),
		roundsCompleted,
		consensusScore: evaluation.metrics.overallAgreement,
		metrics: evaluation.metrics,
		quorum: evaluation.quorum,
		architecture,
		technologyStack: unique(technologyStack),
		folderStructure: decisionMatrix.entries.find(e => e.section === 'folderStructure')?.finalDecision ?? '',
		implementationPhases: [],
		authentication: decisionMatrix.entries.find(e => e.section === 'authentication')?.finalDecision ?? '',
		database: decisionMatrix.entries.find(e => e.section === 'database')?.finalDecision ?? '',
		api: decisionMatrix.entries.find(e => e.section === 'api')?.finalDecision ?? '',
		security: decisionMatrix.entries.find(e => e.section === 'security')?.finalDecision ?? '',
		testing: decisionMatrix.entries.find(e => e.section === 'testing')?.finalDecision ?? '',
		deployment: decisionMatrix.entries.find(e => e.section === 'deployment')?.finalDecision ?? '',
		risks,
		rejectedAlternatives,
		decisionMatrix,
		contributions: responses.map(response => ({
			modelId: response.modelId,
			modelName: response.displayName,
			confidence: response.confidence,
		})),
	};
	plan.implementationPhases = buildPhases(plan);
	return plan;
}

function pct(value: number): string {
	return `${Math.round(value * 100)}%`;
}

/** Deterministic fallback rendering, used when the main model cannot write the plan. */
export function renderPlanMarkdown(plan: UnifiedImplementationPlan): string {
	const lines: string[] = [];
	lines.push(`# ${plan.title}`, '');
	lines.push(`**Request:** ${plan.prompt}`, '');
	lines.push(`**Consensus:** ${pct(plan.consensusScore)} after ${plan.roundsCompleted} round(s) · quorum ${plan.quorum.active}/${plan.quorum.total} active (${plan.quorum.faulty} dropped)`, '');

	lines.push('## Architecture', plan.architecture || '_Not addressed_', '');
	lines.push('## Technology stack');
	lines.push(plan.technologyStack.length ? plan.technologyStack.map(item => `- ${item}`).join('\n') : '_Not addressed_', '');
	lines.push('## Folder structure', plan.folderStructure || '_Not addressed_', '');
	lines.push('## Implementation phases');
	lines.push(plan.implementationPhases.map(phase => `- ${phase}`).join('\n'), '');
	lines.push('## Authentication', plan.authentication || '_Not addressed_', '');
	lines.push('## Database', plan.database || '_Not addressed_', '');
	lines.push('## API', plan.api || '_Not addressed_', '');
	lines.push('## Security', plan.security || '_Not addressed_', '');
	lines.push('## Testing', plan.testing || '_Not addressed_', '');
	lines.push('## Deployment', plan.deployment || '_Not addressed_', '');
	lines.push('## Risks and mitigations');
	lines.push(plan.risks.length ? plan.risks.map(risk => `- ${risk}`).join('\n') : '_No risks were reported._', '');
	lines.push('## Alternatives considered and rejected');
	lines.push(plan.rejectedAlternatives.length
		? plan.rejectedAlternatives.map(item => `- **${item.decision}:** ${item.alternative} — ${item.reason}`).join('\n')
		: '_No alternatives were rejected._', '');

	lines.push('## Decision Matrix');
	for (const entry of plan.decisionMatrix.entries) {
		lines.push(`### ${entry.decision}`, entry.finalDecision || '_Not addressed_', '', `_${entry.reason}_`, '');
		for (const recommendation of entry.recommendations) {
			lines.push(`- **${recommendation.modelName}:** ${recommendation.recommendation || '_Not addressed_'}`);
		}
		lines.push('');
	}
	return lines.join('\n');
}