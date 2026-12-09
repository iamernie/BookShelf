import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { canManageEntities } from '#lib/server/services/permissionService.ts';
import { getFormatById, updateFormat, deleteFormat, getBooksInFormat } from '#lib/server/services/formatService.ts';

export const GET: RequestHandler = async ({ params, locals }) => {
	const id = parseInt(params.id);
	if (isNaN(id)) {
		throw error(400, 'Invalid format ID');
	}

	const format = await getFormatById(id, locals.user);
	if (!format) {
		throw error(404, 'Format not found');
	}

	const books = await getBooksInFormat(id, locals.user);

	return json({ format, books });
};

export const PUT: RequestHandler = async ({ params, request, locals }) => {
	if (!locals.user) {
		throw error(401, 'Unauthorized');
	}

	if (!canManageEntities(locals.user)) {
		throw error(403, 'You do not have permission to edit formats');
	}

	const id = parseInt(params.id);
	if (isNaN(id)) {
		throw error(400, 'Invalid format ID');
	}

	const data = await request.json();

	if (!data.name?.trim()) {
		throw error(400, 'Format name is required');
	}

	const format = await updateFormat(id, {
		name: data.name.trim(),
		icon: data.icon,
		color: data.color
	});

	if (!format) {
		throw error(404, 'Format not found');
	}

	return json(format);
};

export const DELETE: RequestHandler = async ({ params, request, locals }) => {
	if (!locals.user) {
		throw error(401, 'Unauthorized');
	}

	if (!canManageEntities(locals.user)) {
		throw error(403, 'You do not have permission to delete formats');
	}

	const id = parseInt(params.id);
	if (isNaN(id)) {
		throw error(400, 'Invalid format ID');
	}

	// Check for reassignTo in request body
	let reassignToId: number | null | undefined = undefined;
	try {
		const body = await request.json();
		if (body.reassignTo !== undefined) {
			reassignToId = body.reassignTo === null ? null : parseInt(body.reassignTo);
		}
	} catch {
		// No body or invalid JSON - proceed without reassignment
	}

	try {
		// Convert null to undefined for the service function
		const deleted = await deleteFormat(id, reassignToId ?? undefined);
		if (!deleted) {
			throw error(404, 'Format not found');
		}

		return json({ success: true });
	} catch (err) {
		if (err instanceof Error && err.message.includes('Cannot delete format')) {
			throw error(400, err.message);
		}
		if (err instanceof Error && err.message.includes('Target format')) {
			throw error(400, err.message);
		}
		throw err;
	}
};
