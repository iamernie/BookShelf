/**
 * Kobo Debug Endpoint
 *
 * GET /api/kobo/[token]/debug
 *
 * Returns debug info about the Kobo sync state for troubleshooting.
 * This endpoint should be removed in production.
 */

import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { validateToken, getKoboTagId, getKoboTaggedBooks, getUnsyncedBooks, getUnsyncedReadingStates } from '#lib/server/services/koboService.ts';
import { generateNewEntitlement, generateChangedReadingState } from '#lib/server/services/koboEntitlementService.ts';
import { db } from '#lib/server/db/index.ts';
import { books, bookTags, tags, koboSyncState, koboReadingState } from '#lib/server/db/schema.ts';
import { eq, and } from 'drizzle-orm';

export const GET: RequestHandler = async ({ params }) => {
	const { token } = params;

	// Validate token
	const user = await validateToken(token);
	if (!user) {
		throw error(401, 'Invalid or expired token');
	}

	// Get kobo tag info
	const koboTagId = await getKoboTagId();

	// Get all books with kobo tag (raw, no user filter) - including ebook info
	let allKoboTaggedBooks: { bookId: number; bookTitle: string; ownerId: number | null; ebookPath: string | null; ebookFormat: string | null }[] = [];
	if (koboTagId) {
		allKoboTaggedBooks = await db
			.select({
				bookId: bookTags.bookId,
				bookTitle: books.title,
				ownerId: books.ownerId,
				ebookPath: books.ebookPath,
				ebookFormat: books.ebookFormat
			})
			.from(bookTags)
			.innerJoin(books, eq(bookTags.bookId, books.id))
			.where(eq(bookTags.tagId, koboTagId));
	}

	// Get tagged books for this user (using the filter)
	const userTaggedBooks = await getKoboTaggedBooks(user.userId);

	// Get unsynced books
	const unsyncedBooks = await getUnsyncedBooks(user.userId, 100);

	// Get sync state for this user
	const syncStates = await db
		.select()
		.from(koboSyncState)
		.where(eq(koboSyncState.userId, user.userId));

	// Get all tags to verify "kobo" tag exists
	const allTags = await db.select({ id: tags.id, name: tags.name }).from(tags);

	// Test entitlement generation for first unsynced book
	let testEntitlement = null;
	let testEntitlementError = null;
	if (unsyncedBooks.length > 0) {
		try {
			const baseUrl = `https://bookshelf.ernieverse.net`;
			testEntitlement = await generateNewEntitlement(user.userId, unsyncedBooks[0], baseUrl, token);
		} catch (e) {
			testEntitlementError = e instanceof Error ? e.message : String(e);
		}
	}

	// Get all reading states for this user
	const allReadingStates = await db
		.select()
		.from(koboReadingState)
		.where(eq(koboReadingState.userId, user.userId));

	// Get unsynced reading states (web reader -> device)
	const unsyncedReadingStates = await getUnsyncedReadingStates(user.userId, 100);

	// Test ChangedReadingState generation for first unsynced reading state
	let testChangedReadingState = null;
	if (unsyncedReadingStates.length > 0) {
		const state = unsyncedReadingStates[0];
		testChangedReadingState = generateChangedReadingState(
			state.entitlementId,
			state.progressPercent,
			state.status,
			state.locationValue,
			state.lastModified
		);
	}

	return json({
		userId: user.userId,
		syncEnabled: user.syncEnabled,
		koboTagId,
		allTags: allTags.slice(0, 20), // First 20 tags
		allKoboTaggedBooks,
		userTaggedBooks,
		unsyncedBooks,
		syncStates,
		testEntitlement: testEntitlement ? 'Generated successfully' : null,
		testEntitlementError,
		testEntitlementData: testEntitlement,
		// Reading state debug info
		readingStates: {
			all: allReadingStates,
			unsynced: unsyncedReadingStates,
			unsyncedCount: unsyncedReadingStates.length
		},
		testChangedReadingState
	});
};

/**
 * POST /api/kobo/[token]/debug
 *
 * Reset sync state for testing. Pass bookId in body to reset specific book,
 * or omit to reset all sync state for the user.
 */
export const POST: RequestHandler = async ({ params, request }) => {
	const { token } = params;

	// Validate token
	const user = await validateToken(token);
	if (!user) {
		throw error(401, 'Invalid or expired token');
	}

	const body = await request.json().catch(() => ({}));
	const bookId = body.bookId as number | undefined;

	const now = new Date().toISOString();

	if (bookId) {
		// Reset specific book
		await db
			.update(koboSyncState)
			.set({
				synced: false,
				removed: false,
				lastSyncedAt: null,
				updatedAt: now
			})
			.where(and(eq(koboSyncState.userId, user.userId), eq(koboSyncState.bookId, bookId)));

		return json({ message: `Reset sync state for book ${bookId}` });
	} else {
		// Reset all sync state for user
		await db
			.update(koboSyncState)
			.set({
				synced: false,
				removed: false,
				lastSyncedAt: null,
				updatedAt: now
			})
			.where(eq(koboSyncState.userId, user.userId));

		return json({ message: 'Reset all sync state for user' });
	}
};
