/*---------------------------------------------------------------------------------------------
 *  Copyright (c) CodeMind. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Decide whether a user message is a request to *reverse* a recorded plan change.
 *
 * The engine forces a confirmation before starting work when a request "reverses a recorded plan
 * change". That check originally fired on plain word overlap between the message and an archived
 * (`archived`/`superseded`) memory. Word overlap is not intent: ordinary questions collide with the
 * archived record all the time. For example, with the archived fact
 * "the project used MongoDB for persistence before migrating to PostgreSQL":
 *
 *   - "What database do we use for persistence?"  -> overlaps on "persistence"
 *   - "What database did we use before the migration?" -> overlaps directly
 *
 * Both are questions about the present/history, not a request to go back, yet both were answered
 * with the spurious "you are reversing the change — reply 1, 2 or 3" prompt.
 *
 * A reversal must be explicit and must not be phrased as a question. This module is deliberately
 * dependency-free so it can be unit-tested without the editor host.
 */

/** Phrases that signal an explicit intent to go back to an earlier direction. */
const REVERSAL_PATTERN = new RegExp(
	[
		'\\b(?:revert(?:ing)?|roll(?:ing)?\\s+back|undo|re-?adopt)\\b',
		'\\b(?:go|going|goes|went|switch|switches|switching|switched|move|moves|moved|moving|migrate|migrates|migrated|migrating|change|changes|changed|changing|bring|brings|bringing|brought)\\b[^.?]*\\bback\\b',
		'\\breturn(?:ing|s)?\\s+to\\b',
		'\\bback\\s+to\\b',
		'\\buse\\s+\\w+\\s+again\\b'
	].join('|'),
	'i'
);

/** Leading words that mark an information-seeking question rather than a command. */
const QUESTION_PREFIX = /^\s*(what|which|when|where|why|who|how|did|do|does|is|are|was|were|can|could|should|would|will|explain|tell|describe|show|list)\b/i;

/**
 * True only when `prompt` explicitly asks to reverse a recorded change. Questions (ending in `?`
 * or led by an interrogative) are never treated as reversals, even if they mention the topic.
 */
export function isExplicitReversalRequest(prompt: string): boolean {
	const text = prompt.trim();
	if (text.length === 0 || text.endsWith('?')) {
		return false;
	}
	if (QUESTION_PREFIX.test(text)) {
		return false;
	}
	return REVERSAL_PATTERN.test(text);
}
