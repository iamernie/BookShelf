import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { isAdmin } from '#lib/server/services/permissionService.ts';
import { getStatusById, updateStatusName, getBooksByStatus } from '#lib/server/services/statusService.ts';

export const GET: RequestHandler = async ({ params, locals }) => {
	const id = parseInt(params.id);
	if (isNaN(id)) {
		throw error(400, 'Invalid status ID');
	}

	const status = await getStatusById(id, locals.user?.id);
	if (!status) {
		throw error(404, 'Status not found');
	}

	const books = await getBooksByStatus(id, locals.user?.id);

	return json({ status, books });
};

// Only allow updating the name (for localization)
export const PUT: RequestHandler = async ({ params, request, locals }) => {
	if (!locals.user) {
		throw error(401, 'Unauthorized');
	}

	if (!isAdmin(locals.user)) {
		throw error(403, 'Only admins can rename statuses');
	}

	const id = parseInt(params.id);
	if (isNaN(id)) {
		throw error(400, 'Invalid status ID');
	}

	const data = await request.json();

	if (!data.name?.trim()) {
		throw error(400, 'Status name is required');
	}

	const status = await updateStatusName(id, data.name.trim());

	if (!status) {
		throw error(404, 'Status not found');
	}

	return json(status);
};

// Note: No DELETE - statuses are system-defined and cannot be deleted
