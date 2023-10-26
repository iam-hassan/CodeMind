/*---------------------------------------------------------------------------------------------
 *  Copyright (c) CodeMind. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { computeQuorum, DEFAULT_CONSENSUS_SETTINGS } from '../../browser/consensus/models.js';
import {
	buildDecisionMatrix,
	buildFocusedSummary,
	buildPlanScaffold,
	evaluateConsensus,
	normalizeResponse,
	renderPlanMarkdown,
} from '../../browser/consensus/consensusEngine.js';
import type { LLMResponse } from '../../browser/consensus/openRouterService.js';

function structuredResponse(modelId: string, displayName: string, overrides: Record<string, unknown> = {}): LLMResponse {
	const structured: Record<string, unknown> = {
		recommendedArchitecture: 'Modular monolith with a React frontend and a Node API.',
		technologyStack: ['Node v22.0.0', 'React v19.0.0', 'PostgreSQL v16.0.0'],
		folderStructure: 'apps/web, apps/api, packages/shared',
		authenticationStrategy: 'JWT with refresh tokens',
		databaseDesign: 'PostgreSQL with one schema per bounded context',
		apiDesign: 'REST under /api/v1',
		securityApproach: 'OWASP ASVS, CSP, rate limiting',
		testingStrategy: 'Vitest unit tests and Playwright e2e',
		deploymentApproach: 'Docker images on a managed platform',
		complexity: 'medium — one team for roughly three months',
		advantages: ['Simple operations'],
		disadvantages: ['Single deployable'],
		risks: ['JWT revocation needs a deny list'],
		reasoning: 'Matches the team size and the existing stack.',
		confidence: 0.85,
		...overrides,
	};
	return {
		modelId,
		displayName,
		answer: String(structured.recommendedArchitecture),
		reasoning: String(structured.reasoning),
		confidence: Number(structured.confidence),
		processingTimeMs: 10,
		structured,
	};
}

suite('Feature 3 — Multi-Agent Planning Mode', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('quorum follows n >= 3f+1 and the configurable two-thirds threshold', () => {
		const seven = computeQuorum(7, 7, 0, DEFAULT_CONSENSUS_SETTINGS);
		assert.strictEqual(seven.valid, true);
		assert.strictEqual(seven.requiredAgreementCount, 5, '5 of 7 is the document example');

		const twoFaults = computeQuorum(7, 5, 2, DEFAULT_CONSENSUS_SETTINGS);
		assert.strictEqual(twoFaults.valid, true, '7 >= 3*2+1');
		assert.strictEqual(twoFaults.requiredAgreementCount, 4, 'ceil(5 * 2/3)');

		const threeFaults = computeQuorum(7, 4, 3, DEFAULT_CONSENSUS_SETTINGS);
		assert.strictEqual(threeFaults.valid, false, '7 < 3*3+1');
	});

	test('normalization fills the standardized engineering representation', () => {
		const normalized = normalizeResponse(structuredResponse('a', 'Alpha'));
		assert.strictEqual(normalized.sections.architecture.length > 0, true);
		assert.strictEqual(normalized.technologyStack.length, 3);
		assert.deepStrictEqual(normalized.missingSections, []);
	});

	test('identical responses reach consensus; divergent architecture does not', () => {
		const agreed = ['a', 'b', 'c'].map((id, index) => normalizeResponse(structuredResponse(id, `Model ${index}`)));
		const quorum = computeQuorum(3, 3, 0, DEFAULT_CONSENSUS_SETTINGS);
		const agreedEvaluation = evaluateConsensus(agreed, quorum, DEFAULT_CONSENSUS_SETTINGS, 1);
		assert.strictEqual(agreedEvaluation.thresholdMet, true);
		assert.strictEqual(agreedEvaluation.metrics.overallAgreement, 1);

		const divergent = [
			normalizeResponse(structuredResponse('a', 'Alpha', { recommendedArchitecture: 'Modular monolith with a shared database.' })),
			normalizeResponse(structuredResponse('b', 'Beta', { recommendedArchitecture: 'Event-driven microservices on Kafka.' })),
			normalizeResponse(structuredResponse('c', 'Gamma', { recommendedArchitecture: 'Serverless functions with a managed graph database.' })),
		];
		const divergentEvaluation = evaluateConsensus(divergent, quorum, DEFAULT_CONSENSUS_SETTINGS, 1);
		assert.strictEqual(divergentEvaluation.thresholdMet, false);
		assert.ok(divergentEvaluation.needsAnotherRound.includes('architecture') || divergentEvaluation.developerChoice.includes('architecture'));
	});

	test('focused summary carries only the conflicting decisions', () => {
		// Four models: a clear PostgreSQL majority (2) but two different dissenters, so the
		// database axis is below two thirds and a further round is warranted.
		const responses = [
			normalizeResponse(structuredResponse('a', 'Alpha')),
			normalizeResponse(structuredResponse('b', 'Beta')),
			normalizeResponse(structuredResponse('c', 'Gamma', { databaseDesign: 'MongoDB collections' })),
			normalizeResponse(structuredResponse('d', 'Delta', { databaseDesign: 'MySQL with a single schema' })),
		];
		const evaluation = evaluateConsensus(responses, computeQuorum(4, 4, 0, DEFAULT_CONSENSUS_SETTINGS), DEFAULT_CONSENSUS_SETTINGS, 1);
		const summary = buildFocusedSummary(evaluation, 1);
		assert.ok(summary.includes('Database design'), summary);
	});

	test('decision matrix records recommendations, final decisions and rejected alternatives', () => {
		const responses = [
			normalizeResponse(structuredResponse('a', 'Alpha')),
			normalizeResponse(structuredResponse('b', 'Beta')),
			normalizeResponse(structuredResponse('c', 'Gamma', { databaseDesign: 'MongoDB collections' })),
		];
		const evaluation = evaluateConsensus(responses, computeQuorum(3, 3, 0, DEFAULT_CONSENSUS_SETTINGS), DEFAULT_CONSENSUS_SETTINGS, 1);
		const matrix = buildDecisionMatrix(responses, evaluation, 1);
		const database = matrix.entries.find(entry => entry.section === 'database');
		assert.ok(database);
		assert.strictEqual(database.recommendations.length, 3);
		assert.ok(database.finalDecision.includes('PostgreSQL'));
		assert.strictEqual(database.rejected.length, 1);
	});

	test('plan scaffold exposes phases, risks and a rendered roadmap', () => {
		const responses = ['a', 'b', 'c'].map((id, index) => normalizeResponse(structuredResponse(id, `Model ${index}`)));
		const evaluation = evaluateConsensus(responses, computeQuorum(3, 3, 0, DEFAULT_CONSENSUS_SETTINGS), DEFAULT_CONSENSUS_SETTINGS, 1);
		const matrix = buildDecisionMatrix(responses, evaluation, 1);
		const plan = buildPlanScaffold('Build a SaaS auth system', responses, evaluation, matrix, 1);
		assert.ok(plan.implementationPhases.length >= 4);
		assert.ok(plan.risks.length > 0);
		const markdown = renderPlanMarkdown(plan);
		assert.ok(markdown.includes('# Unified Implementation Plan'));
		assert.ok(markdown.includes('## Decision Matrix'));
	});
});