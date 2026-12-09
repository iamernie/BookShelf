import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { migrationStatus } from '#lib/server/db/index.ts';

export const GET: RequestHandler = async () => {
	return json(migrationStatus);
};
