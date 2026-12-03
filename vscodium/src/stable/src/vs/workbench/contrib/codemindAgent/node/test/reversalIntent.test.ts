import * as assert from 'assert';
import { isExplicitReversalRequest } from '../orchestration/reversalIntent.js';

suite('orchestration - reversalIntent', () => {
	// The bug this guards: questions about the current state or the history share words with an
	// archived memory and used to force the "you are reversing the change" confirmation.
	test('information-seeking questions are never reversals', () => {
		assert.strictEqual(isExplicitReversalRequest('What database do we use for persistence?'), false);
		assert.strictEqual(isExplicitReversalRequest('What database did we use before the migration?'), false);
		assert.strictEqual(isExplicitReversalRequest('What is the limit on active enrolments per student per term?'), false);
		assert.strictEqual(isExplicitReversalRequest('Which authentication provider did we choose?'), false);
		assert.strictEqual(isExplicitReversalRequest('How do we handle background work?'), false);
		assert.strictEqual(isExplicitReversalRequest('Did we switch back to MongoDB?'), false);
		assert.strictEqual(isExplicitReversalRequest('Can we go back to MongoDB?'), false);
	});

	test('imperative work that is not a reversal is not flagged', () => {
		assert.strictEqual(isExplicitReversalRequest('Add a MongoDB adapter'), false);
		assert.strictEqual(isExplicitReversalRequest('Build the quizzes module'), false);
		assert.strictEqual(isExplicitReversalRequest('Write tests for the enrolments module'), false);
		assert.strictEqual(isExplicitReversalRequest('Explain the deployment setup'), false);
	});

	test('explicit reversal requests are flagged', () => {
		assert.strictEqual(isExplicitReversalRequest('Go back to MongoDB'), true);
		assert.strictEqual(isExplicitReversalRequest('switch back to Express'), true);
		assert.strictEqual(isExplicitReversalRequest('revert to the previous database'), true);
		assert.strictEqual(isExplicitReversalRequest('change the database back to MongoDB'), true);
		assert.strictEqual(isExplicitReversalRequest("let's use MongoDB again"), true);
		assert.strictEqual(isExplicitReversalRequest('migrate back to the Next.js frontend'), true);
		assert.strictEqual(isExplicitReversalRequest('return to the old storage approach'), true);
	});

	test('empty and whitespace input is not a reversal', () => {
		assert.strictEqual(isExplicitReversalRequest(''), false);
		assert.strictEqual(isExplicitReversalRequest('   '), false);
	});
});
