import type { PageServerLoad } from './$types';
import { migrationStatus } from '#lib/server/db/index.ts';

export const load: PageServerLoad = async () => {
	return {
		migrationStatus
	};
};
