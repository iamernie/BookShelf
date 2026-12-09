/**
 * Kobo Book Metadata API
 *
 * GET /api/kobo/[token]/v1/library/[bookId]/metadata
 *
 * Returns metadata for a specific book.
 */

import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { validateToken } from '#lib/server/services/koboService.ts';
import { generateBookMetadata } from '#lib/server/services/koboEntitlementService.ts';
import { holdsBook } from '#lib/server/services/libraryShareService.ts';
import { db } from '#lib/server/db/index.ts';
import { books } from '#lib/server/db/schema.ts';
import { eq } from 'drizzle-orm';

export const GET: RequestHandler = async ({ params, url }) => {
	const { token, bookId } = params;

	console.log(`[Kobo Metadata] GET /v1/library/${bookId}/metadata`);

	// Validate token
	const user = await validateToken(token);
	if (!user) {
		throw error(401, 'Invalid or expired token');
	}

	if (!user.syncEnabled) {
		throw error(403, 'Sync is disabled for this account');
	}

	// Check if this is a numeric ID (local book) or UUID (Kobo store book)
	const numericId = parseInt(bookId, 10);
	if (isNaN(numericId)) {
		// Non-numeric ID - this would be a Kobo store book
		// For now, return empty array (proxy to Kobo store would go here)
		return json([]);
	}

	// Verify the book exists
	const book = await db.query.books.findFirst({
		where: eq(books.id, numericId)
	});

	if (!book) {
		console.log(`[Kobo Metadata] Book ${numericId} not found`);
		throw error(404, 'Book not found');
	}

	// Only books in the user's library (2.30.0), as the download
	if (!(await holdsBook(user.userId, numericId))) {
		console.log(`[Kobo Metadata] Book ${numericId} not in user ${user.userId}'s library (owner: ${book.ownerId})`);
		throw error(404, 'Book not found');
	}

	const baseUrl = url.origin;
	const metadata = await generateBookMetadata(user.userId, numericId, baseUrl, token);

	if (!metadata) {
		throw error(404, 'Failed to generate metadata');
	}

	// Return as array (Kobo expects array)
	console.log(`[Kobo Metadata] Returning metadata for "${metadata.Title}" with ${metadata.DownloadUrls.length} download URLs`);
	return json([metadata]);
};
