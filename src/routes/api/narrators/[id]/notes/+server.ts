import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { canReachEntity } from '#lib/server/services/libraryShareService.ts';
import { hasPermission, Permission } from '#lib/server/services/permissionService.ts';
import { putEntityNotes } from '#lib/server/services/entityNotesService.ts';

// PUT /api/narrators/[id]/notes - Save the caller's own notes on a narrator ({ notes: string | null }; empty deletes)
export const PUT: RequestHandler = async ({ params, request, locals }) => {
	if (!locals.user) {
		throw error(401, 'Unauthorized');
	}
	if (!hasPermission(locals.user, Permission.EDIT_OWN_BOOKS)) {
		throw error(403, 'You do not have permission to write notes');
	}

	const narratorId = parseInt(params.id);
	// An unreachable narrator 404s the same as a missing one
	if (isNaN(narratorId) || !(await canReachEntity(locals.user, 'narrator', narratorId))) {
		throw error(404, 'Narrator not found');
	}

	const body = await request.json().catch(() => null);
	const notes: unknown = body?.notes;
	if (notes !== null && typeof notes !== 'string') {
		throw error(400, 'notes must be a string or null');
	}

	const saved = await putEntityNotes(locals.user.id, 'narrator', narratorId, notes);
	return json({ notes: saved });
};
