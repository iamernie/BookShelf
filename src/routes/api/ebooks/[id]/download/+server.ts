/**
 * Ebook Download API
 *
 * GET /api/ebooks/[id]/download - Download the ebook file
 */

import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db/index.ts';
import { books } from '#lib/server/db/schema.ts';
import { eq } from 'drizzle-orm';
import { getEbookStream, getContentType, ebookExists } from '#lib/server/services/ebookService.ts';
import { canReadEbook } from '#lib/server/services/libraryShareService.ts';
import { basename } from 'path';

export const GET: RequestHandler = async ({ params, locals }) => {
	if (!locals.user) {
		throw error(401, 'Unauthorized');
	}

	const bookId = parseInt(params.id);

	if (isNaN(bookId)) {
		throw error(400, 'Invalid book ID');
	}

	const [book] = await db.select().from(books).where(eq(books.id, bookId)).limit(1);

	if (!book) {
		throw error(404, 'Book not found');
	}

	if (!(await canReadEbook(locals.user, bookId))) {
		throw error(403, 'You do not have access to this book');
	}

	if (!book.ebookPath) {
		throw error(404, 'No ebook attached to this book');
	}

	if (!ebookExists(book.ebookPath)) {
		throw error(404, 'Ebook file not found');
	}

	const stream = getEbookStream(book.ebookPath);
	if (!stream) {
		throw error(500, 'Failed to read ebook file');
	}

	const contentType = getContentType(book.ebookFormat || 'epub');
	const filename = basename(book.ebookPath);

	// Sanitize filename for Content-Disposition header
	const safeFilename = filename.replace(/[^\w\-. ]/g, '_');

	// Convert Node.js stream to Web ReadableStream
	const webStream = new ReadableStream({
		start(controller) {
			stream.on('data', (chunk) => {
				controller.enqueue(chunk);
			});
			stream.on('end', () => {
				controller.close();
			});
			stream.on('error', (err) => {
				controller.error(err);
			});
		},
		cancel() {
			stream.destroy();
		}
	});

	return new Response(webStream, {
		headers: {
			'Content-Type': contentType,
			// Use 'attachment' to trigger download instead of 'inline'
			'Content-Disposition': `attachment; filename="${safeFilename}"`,
			'Cache-Control': 'private, max-age=3600'
		}
	});
};
