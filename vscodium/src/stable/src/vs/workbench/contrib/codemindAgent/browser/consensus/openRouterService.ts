/*---------------------------------------------------------------------------------------------
 *  CodeMind — Multi-Agent Planning Mode (MAPM), Section 5
 *  Provider transport for the planning round.
 *
 *  One request is fanned out to every model in the active consensus profile at the same
 *  time (§5.6 Step 2). Each model is asked for the standardized engineering representation
 *  of §5.6 Step 3, which the deterministic moderator then compares.
 *--------------------------------------------------------------------------------------------*/

import { ModelConfig } from './models.js';
import type { NormalizedResponse, UnifiedImplementationPlan } from './consensusEngine.js';

export interface LLMResponse {
	modelId: string;
	displayName: string;
	/** Readable answer text (the JSON `answer`, or the raw content when parsing failed). */
	answer: string;
	reasoning: string;
	confidence: number;
	processingTimeMs: number;
	relevant?: boolean;
	error?: string;
	/** True when the call was aborted by the per-model timeout. */
	timedOut?: boolean;
	/** The parsed JSON object the model returned, when it returned one. */
	structured?: Record<string, unknown>;
}

export type LLMRawResponse = LLMResponse;

export interface PlanCallOptions {
	/** Per-model abort budget. */
	timeoutMs?: number;
	/** Optional grounding document for the relevance gate. */
	projectContext?: string;
	/**
	 * Round ≥ 2: the moderator's focused summary. Only the conflicting decisions are sent,
	 * never the other models' full responses (§5.6 Step 6).
	 */
	focusedSummary?: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;

// ── Transport ────────────────────────────────────────────────────────────────

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		return await fetch(url, { ...init, signal: controller.signal });
	} finally {
		clearTimeout(timer);
	}
}

async function callModel(model: ModelConfig, messages: Array<{ role: string; content: string }>, timeoutMs: number): Promise<any> {
	const root = (model.baseUrl ?? '').replace(/\/+$/, '');
	if (!root || !model.apiKey) {
		throw new Error(`No endpoint/key configured for ${model.displayName}`);
	}
	// Provider base URLs are origins without `/v1` (the engine appends `/v1` itself), so the
	// planning transport must add it too — otherwise the request hits a redirect/404 and the
	// browser reports "Failed to fetch". A base URL that already ends in `/v1` is left alone.
	const baseUrl = /\/v1$/i.test(root) ? root : `${root}/v1`;

	if (model.wire === 'anthropic') {
		let system = '';
		const anthropicMessages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
		for (const message of messages) {
			if (message.role === 'system') {
				system = message.content;
			} else {
				anthropicMessages.push({ role: message.role === 'assistant' ? 'assistant' : 'user', content: message.content });
			}
		}
		const response = await fetchWithTimeout(`${baseUrl}/messages`, {
			method: 'POST',
			headers: {
				'x-api-key': model.apiKey,
				'anthropic-version': '2023-06-01',
				'content-type': 'application/json',
			},
			body: JSON.stringify({
				model: model.openRouterId,
				max_tokens: 4096,
				temperature: 0.4,
				system,
				messages: anthropicMessages,
			}),
		}, timeoutMs);
		if (!response.ok) {
			throw new Error(`Anthropic API error (${response.status}): ${await response.text()}`);
		}
		const data: any = await response.json();
		const content = (data.content ?? [])
			.map((block: any) => (block?.type === 'text' ? block.text : ''))
			.join('');
		return { content };
	}

	const response = await fetchWithTimeout(`${baseUrl}/chat/completions`, {
		method: 'POST',
		headers: {
			'Authorization': `Bearer ${model.apiKey}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({ model: model.openRouterId, messages, temperature: 0.4 }),
	}, timeoutMs);
	if (!response.ok) {
		throw new Error(`Provider API error (${response.status}): ${await response.text()}`);
	}
	const data: any = await response.json();
	return { content: data.choices?.[0]?.message?.content ?? '' };
}

// ── Prompts (§5.6 Steps 1-3) ─────────────────────────────────────────────────

const PLANNING_SCHEMA = `{
  "recommendedArchitecture": "The architecture you recommend, in 2-4 sentences",
  "technologyStack": ["Name vX.Y", "Name vX.Y"],
  "folderStructure": "The top-level folders and what each holds",
  "authenticationStrategy": "How auth is done",
  "databaseDesign": "Schema/engine/model design",
  "apiDesign": "Endpoint style, versioning, resource shape",
  "securityApproach": "Threats and controls",
  "testingStrategy": "Unit/integration/e2e approach",
  "deploymentApproach": "Environments, hosting, release process",
  "complexity": "low | medium | high, with one sentence of justification",
  "advantages": ["..."],
  "disadvantages": ["..."],
  "risks": ["..."],
  "reasoning": "Why this plan, briefly",
  "confidence": 0.85
}`;

function buildSystemPrompt(projectContext?: string): string {
	const scope = projectContext
		? `\n\nPROJECT CONTEXT (ground your plan in this project):\n${projectContext}`
		: '';
	return `You are one participant in a multi-model implementation-planning session.
Produce a concrete, implementable software plan. Do not discuss the other participants.
Respond with ONE JSON object and nothing else, using exactly these fields:
${PLANNING_SCHEMA}${scope}`;
}

function buildUserPrompt(prompt: string, focusedSummary?: string): string {
	if (!focusedSummary) {
		return prompt;
	}
	return `${prompt}

The moderator has identified the following conflicting decisions from the previous round.
Reconsider ONLY these points, keep every other decision as it was, and return the full
updated JSON object:

${focusedSummary}`;
}

// ── Response parsing ─────────────────────────────────────────────────────────

function stripFences(content: string): string {
	const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/i);
	return (fenced ? fenced[1] : content).trim();
}

function parseStructured(content: string): Record<string, unknown> | undefined {
	try {
		const text = stripFences(content);
		const match = text.match(/\{[\s\S]*\}/);
		const parsed = JSON.parse(match ? match[0] : text);
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? parsed as Record<string, unknown>
			: undefined;
	} catch {
		return undefined;
	}
}

function asString(value: unknown): string {
	return typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value));
}

function parseConfidence(value: unknown): number {
	const n = Number(value);
	if (!Number.isFinite(n)) { return 0.7; }
	if (n > 1) { return n <= 100 ? n / 100 : 1; }
	return n < 0 ? 0 : n;
}

// ── One model ────────────────────────────────────────────────────────────────

export async function generatePlanResponse(
	model: ModelConfig,
	prompt: string,
	options: PlanCallOptions = {},
): Promise<LLMResponse> {
	const startTime = Date.now();
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	try {
		const completion = await callModel(model, [
			{ role: 'system', content: buildSystemPrompt(options.projectContext) },
			{ role: 'user', content: buildUserPrompt(prompt, options.focusedSummary) },
		], timeoutMs);
		const content = asString(completion.content);
		const structured = parseStructured(content);
		return {
			modelId: model.id,
			displayName: model.displayName,
			answer: structured ? asString(structured.recommendedArchitecture) || content : content,
			reasoning: structured ? asString(structured.reasoning) : '',
			confidence: structured ? parseConfidence(structured.confidence) : 0.7,
			processingTimeMs: Date.now() - startTime,
			structured,
		};
	} catch (error: any) {
		const timedOut = error?.name === 'AbortError';
		return {
			modelId: model.id,
			displayName: model.displayName,
			answer: '',
			reasoning: '',
			confidence: 0,
			processingTimeMs: Date.now() - startTime,
			error: timedOut ? `Timed out after ${Math.round(timeoutMs / 1000)}s` : String(error?.message ?? error),
			timedOut,
		};
	}
}

/**
 * Distribute the identical request to every model concurrently (§5.6 Step 2). A failed
 * or timed-out model comes back as an error response; the caller removes it from later
 * rounds and keeps the session alive (§5.6 Step 7).
 */
export async function queryPlanningModels(
	models: readonly ModelConfig[],
	prompt: string,
	options: PlanCallOptions = {},
	onProgress?: (modelId: string, response: LLMResponse) => void,
): Promise<LLMResponse[]> {
	const promises = models.map(async (model) => {
		const response = await generatePlanResponse(model, prompt, options);
		try { onProgress?.(model.id, response); } catch { /* observers must never break a round */ }
		return response;
	});
	return Promise.all(promises);
}

// ── Relevance gate (existing safeguard, kept) ───────────────────────────────

export interface RelevanceCheck {
	relevant: boolean;
	reason: string;
}

export async function checkRelevance(
	model: ModelConfig,
	userPrompt: string,
	projectContext: string,
	timeoutMs = 30_000,
): Promise<RelevanceCheck> {
	const systemPrompt = `You decide whether a request is allowed in a planning session strictly scoped to one project.

Project context:
${projectContext}

Rules:
- Allowed ONLY if the request is directly about this project, its domain, its features or work that applies to it.
- Generic programming questions and any topic outside the project's domain are NOT allowed.

Respond ONLY in JSON: { "relevant": true, "reason": "one short sentence" }`;

	try {
		const completion = await callModel(model, [
			{ role: 'system', content: systemPrompt },
			{ role: 'user', content: userPrompt },
		], timeoutMs);
		const parsed = parseStructured(asString(completion.content));
		if (!parsed) { return { relevant: true, reason: '' }; }
		const relevant = String(parsed.relevant).toLowerCase() !== 'false';
		const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : '';
		return { relevant, reason };
	} catch {
		// Never block a session on a failed check.
		return { relevant: true, reason: '' };
	}
}

// ── Final output by the main model (§5.8, §5.9) ─────────────────────────────

/**
 * Ask the main model (Claude) to write the final roadmap from the moderator's
 * deterministic scaffold. The moderator owns the decisions; this call only turns them
 * into prose. If it fails the caller falls back to the scaffold's own markdown.
 */
export async function synthesizePlan(
	mainModel: ModelConfig,
	plan: UnifiedImplementationPlan,
	normalized: readonly NormalizedResponse[],
	timeoutMs = 120_000,
): Promise<string> {
	const decisions = plan.decisionMatrix.entries.map(entry =>
		`- ${entry.decision}: ${entry.finalDecision} (${entry.reason})`
	).join('\n');
	const responses = normalized.map(response =>
		`--- ${response.displayName} (confidence ${Math.round(response.confidence * 100)}%) ---\n${response.rawText.slice(0, 2500)}`
	).join('\n\n');

	const systemPrompt = `You are the main planning model. The deterministic moderator has already
settled every decision below. Write the final Unified Implementation Plan as GitHub-flavoured
Markdown. Do not re-open settled decisions, do not mention the voting or the other models, and do
not invent new technology choices. Keep it practical and ordered.`;
	const userPrompt = `Request:
${plan.prompt}

Settled decisions:
${decisions}

Participant proposals (for detail only):
${responses}`;

	const completion = await callModel(mainModel, [
		{ role: 'system', content: systemPrompt },
		{ role: 'user', content: userPrompt },
	], timeoutMs);
	const content = asString(completion.content).trim();
	if (!content) { throw new Error('Main model returned an empty plan'); }
	// The model may still wrap the answer in a JSON object; prefer the prose inside.
	const structured = parseStructured(content);
	if (structured && typeof (structured as any).plan === 'string') {
		return String((structured as any).plan);
	}
	return content;
}