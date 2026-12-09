import { drizzle } from 'drizzle-orm/better-sqlite3';
import Database from 'better-sqlite3';
import * as schema from './schema';
const env = process.env as Record<string, string | undefined>;

const databasePath = env.DATABASE_PATH || './data/database.sqlite';

// Ensure data directory exists
import { mkdirSync, existsSync, copyFileSync } from 'fs';
import { dirname, basename, join } from 'path';

const dir = dirname(databasePath);
if (!existsSync(dir)) {
	mkdirSync(dir, { recursive: true });
}

// ============================================================================
// PRE-MIGRATION BACKUP - Creates backup before any schema changes
// ============================================================================

function createPreMigrationBackup(): string | null {
	// Only backup if database exists and has content
	if (!existsSync(databasePath)) {
		return null;
	}

	try {
		const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
		const dbName = basename(databasePath, '.sqlite');
		const backupDir = join(dir, 'backups');

		// Ensure backup directory exists
		if (!existsSync(backupDir)) {
			mkdirSync(backupDir, { recursive: true });
		}

		const backupPath = join(backupDir, `${dbName}-pre-migration-${timestamp}.sqlite`);

		// Copy the database file
		copyFileSync(databasePath, backupPath);

		// Also copy WAL file if it exists
		const walPath = databasePath + '-wal';
		if (existsSync(walPath)) {
			copyFileSync(walPath, backupPath + '-wal');
		}

		// Also copy SHM file if it exists
		const shmPath = databasePath + '-shm';
		if (existsSync(shmPath)) {
			copyFileSync(shmPath, backupPath + '-shm');
		}

		console.log(`[db] Created pre-migration backup: ${backupPath}`);
		return backupPath;
	} catch (e) {
		console.error('[db] Failed to create pre-migration backup:', e);
		return null;
	}
}

const sqlite = new Database(databasePath);

// Enable WAL mode for better concurrent performance
sqlite.pragma('journal_mode = WAL');
// NORMAL is safe with WAL and faster than FULL (default)
sqlite.pragma('synchronous = NORMAL');

// ============================================================================
// SCHEMA MIGRATION - Ensures all required tables and columns exist
// ============================================================================

// Migration status for tracking progress
export interface MigrationStatus {
	inProgress: boolean;
	completed: boolean;
	currentStep: string;
	steps: string[];
	completedSteps: string[];
	error: string | null;
	backupPath: string | null;
	startTime: number | null;
	endTime: number | null;
}

export const migrationStatus: MigrationStatus = {
	inProgress: false,
	completed: false,
	currentStep: '',
	steps: [],
	completedSteps: [],
	error: null,
	backupPath: null,
	startTime: null,
	endTime: null
};

// Track if we've made any changes (to know if backup was needed)
let migrationsMade = false;
let backupCreated = false;

function updateStatus(step: string) {
	migrationStatus.currentStep = step;
	console.log(`[db] ${step}`);
}

function completeStep(step: string) {
	if (!migrationStatus.completedSteps.includes(step)) {
		migrationStatus.completedSteps.push(step);
	}
}

function ensureBackup() {
	if (!backupCreated && !migrationsMade) {
		updateStatus('Creating pre-migration backup...');
		const backup = createPreMigrationBackup();
		if (backup) {
			backupCreated = true;
			migrationStatus.backupPath = backup;
			completeStep('Backup created');
		}
	}
}

function tableExists(tableName: string): boolean {
	// SQLite table names are case-insensitive, so check with LOWER()
	const result = sqlite.prepare(
		"SELECT name FROM sqlite_master WHERE type='table' AND LOWER(name)=LOWER(?)"
	).get(tableName);
	return !!result;
}

// Get actual table name (with correct case) from database
function getActualTableName(tableName: string): string | null {
	const result = sqlite.prepare(
		"SELECT name FROM sqlite_master WHERE type='table' AND LOWER(name)=LOWER(?)"
	).get(tableName) as { name: string } | undefined;
	return result?.name || null;
}

function columnExists(tableName: string, columnName: string): boolean {
	try {
		const columns = sqlite.prepare(`PRAGMA table_info(${tableName})`).all() as { name: string }[];
		return columns.some(col => col.name === columnName);
	} catch {
		return false;
	}
}

function safeAddColumn(tableName: string, columnName: string, columnDef: string): boolean {
	if (!columnExists(tableName, columnName)) {
		ensureBackup(); // Create backup before first change
		try {
			sqlite.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef}`);
			console.log(`[db] Added column ${tableName}.${columnName}`);
			migrationsMade = true;
			return true;
		} catch (e) {
			console.error(`[db] Failed to add column ${tableName}.${columnName}:`, e);
			return false;
		}
	}
	return false;
}

function safeCreateTable(tableName: string, createSQL: string): boolean {
	if (!tableExists(tableName)) {
		ensureBackup(); // Create backup before first change
		try {
			sqlite.exec(createSQL);
			console.log(`[db] Created table ${tableName}`);
			migrationsMade = true;
			return true;
		} catch (e) {
			console.error(`[db] Failed to create table ${tableName}:`, e);
			return false;
		}
	}
	return false;
}

function safeDropTable(tableName: string): boolean {
	if (tableExists(tableName)) {
		ensureBackup(); // Create backup before first change
		try {
			sqlite.exec(`DROP TABLE IF EXISTS ${tableName}`);
			console.log(`[db] Dropped table ${tableName}`);
			migrationsMade = true;
			return true;
		} catch (e) {
			console.error(`[db] Failed to drop table ${tableName}:`, e);
			return false;
		}
	}
	return false;
}

// Legacy native audiobook tables, children before parents (drizzle/0003 mirrors this)
const LEGACY_AUDIOBOOK_TABLES = [
	'audiobook_bookmarks',
	'audiobook_chapters',
	'audiobook_progress',
	'user_audiobooks',
	'audiobook_files',
	'audiobooks'
];

// Migrate old settings table schema (id-based) to new schema (key-based)
function migrateSettingsTableSchema(): boolean {
	if (!tableExists('settings')) {
		return false;
	}

	// Check if the table has the old schema (has 'id' column)
	const hasIdColumn = columnExists('settings', 'id');
	const hasKeyAsPrimary = !hasIdColumn || columnExists('settings', 'type');

	if (hasIdColumn && !hasKeyAsPrimary) {
		ensureBackup();
		try {
			console.log('[db] Migrating settings table from old schema to new schema...');

			// Create new table with correct schema
			sqlite.exec(`
				CREATE TABLE settings_new (
					key TEXT PRIMARY KEY,
					value TEXT,
					type TEXT DEFAULT 'string',
					category TEXT DEFAULT 'general',
					label TEXT,
					description TEXT,
					isSystem INTEGER DEFAULT 0,
					createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
					updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
				)
			`);

			// Copy data from old table (only key, value, category exist in old schema)
			sqlite.exec(`
				INSERT OR IGNORE INTO settings_new (key, value, category, createdAt, updatedAt)
				SELECT key, value, category, createdAt, updatedAt FROM settings
			`);

			// Drop old table and rename new one
			sqlite.exec('DROP TABLE settings');
			sqlite.exec('ALTER TABLE settings_new RENAME TO settings');

			console.log('[db] Settings table migrated successfully');
			migrationsMade = true;
			return true;
		} catch (e) {
			console.error('[db] Failed to migrate settings table:', e);
			// Try to clean up
			try {
				sqlite.exec('DROP TABLE IF EXISTS settings_new');
			} catch {}
			return false;
		}
	}
	return false;
}

// Rename table if old name exists and new name doesn't
// Handles case-insensitive SQLite table names properly
function safeRenameTable(oldName: string, newName: string): boolean {
	const actualOldName = getActualTableName(oldName);
	const actualNewName = getActualTableName(newName);

	// If both exist (case variations), they're the same table - nothing to do
	if (actualOldName && actualNewName) {
		// Both names resolve to tables - if they're different tables, we have a conflict
		// If same table (just different case), nothing to do
		if (actualOldName.toLowerCase() === actualNewName.toLowerCase()) {
			return false; // Same table, already exists
		}
		// Different tables with similar names - skip rename to avoid conflict
		console.log(`[db] Skipping rename ${oldName} -> ${newName}: both tables exist`);
		return false;
	}

	// Only rename if old exists and new doesn't
	if (actualOldName && !actualNewName) {
		ensureBackup(); // Create backup before first change
		try {
			sqlite.exec(`ALTER TABLE "${actualOldName}" RENAME TO "${newName}"`);
			console.log(`[db] Renamed table ${actualOldName} to ${newName}`);
			migrationsMade = true;
			return true;
		} catch (e) {
			console.error(`[db] Failed to rename table ${actualOldName} to ${newName}:`, e);
			return false;
		}
	}
	return false;
}

// Run migrations
// ============================================================================
// PERSONAL STATE COPY (2.30.0) - books row -> the owner's user_books row
// ============================================================================

const PERSONAL_ROW_FIELDS = ['statusId', 'rating', 'comments', 'startReadingDate', 'completedDate', 'dnfPage', 'dnfPercent', 'dnfReason', 'dnfDate'] as const;
type PersonalRowField = (typeof PERSONAL_ROW_FIELDS)[number];
type UserBookRow = { id: number; readingProgress: unknown; readingPosition: string | null; lastReadAt: string | null } & Record<PersonalRowField, unknown>;

export interface PersonalCopyReport {
	booksChecked: number;
	rowsInserted: number;
	rowsUpdated: number;
	ownerlessCopied: number;
	ownerlessNoAdminRow: number;
	orphanOwners: number;
	orphanStatuses: number;
	progressRepaired: number;
	duplicatesMerged: number;
	backupPath: string | null;
}

/** A reader position: the JSON object the web reader, KOReader and Kobo write */
function readerPosition(value: unknown): string | null {
	if (typeof value !== 'string' || value.trim() === '') return null;
	try {
		const parsed = JSON.parse(value);
		return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? value : null;
	} catch {
		return null;
	}
}

function positionPercent(position: string | null): number | null {
	if (!position) return null;
	try {
		const pct = Number((JSON.parse(position) as { percentage?: unknown }).percentage);
		return Number.isFinite(pct) ? pct : null;
	} catch {
		return null;
	}
}

/**
 * Personal reading state moves to user_books, one book at a time. Copy only: the books row is
 * left exactly as it is (blanking is a later step). For each book not yet copied
 * (books.personalCopiedAt IS NULL), the owner's row gets every non-null row value for status,
 * rating, notes, reading dates and DNF details (the row wins: it was the live copy), the row's JSON
 * reader position as user_books.readingPosition, and the later lastReadAt. The owner's row is
 * created when missing. Ownerless books copy to the first admin's row only where that row exists;
 * no library rows are created for them. Orphan owners count as ownerless and orphan statuses are
 * copied as NULL, so foreign keys never fail part-way. user_books.readingProgress (a REAL percent)
 * holding JSON from an old backfill is repaired. Duplicate (userId, bookId) rows are merged and a
 * unique index added. A backup is taken directly before the first real change; one transaction
 * per batch of books; a second run changes nothing.
 */
export function copyPersonalStateToUserBooks(): PersonalCopyReport {
	const report: PersonalCopyReport = {
		booksChecked: 0, rowsInserted: 0, rowsUpdated: 0, ownerlessCopied: 0, ownerlessNoAdminRow: 0,
		orphanOwners: 0, orphanStatuses: 0, progressRepaired: 0, duplicatesMerged: 0, backupPath: null
	};
	if (!tableExists('user_books') || !tableExists('books') || !columnExists('books', 'ownerId')) return report;
	safeAddColumn('books', 'personalCopiedAt', 'TEXT');
	if (!columnExists('books', 'personalCopiedAt')) return report;

	const backupOnce = () => {
		if (backupCreated) return;
		updateStatus('Creating pre-migration backup...');
		const backup = createPreMigrationBackup();
		if (backup) {
			backupCreated = true;
			migrationStatus.backupPath = backup;
			report.backupPath = backup;
			completeStep('Backup created');
		}
	};
	const now = new Date().toISOString();
	const has = (col: string) => columnExists('books', col);
	const bookCol = (col: string) => (has(col) ? `b.${col}` : 'NULL');

	// 1. Duplicate (userId, bookId) rows: keep the lowest id, fill its empty fields from the others
	const dupes = sqlite.prepare(
		'SELECT userId, bookId FROM user_books GROUP BY userId, bookId HAVING COUNT(*) > 1'
	).all() as { userId: number; bookId: number }[];
	if (dupes.length > 0) {
		backupOnce();
		const fill = [...PERSONAL_ROW_FIELDS, 'readingPosition', 'lastReadAt'] as const;
		sqlite.transaction(() => {
			for (const d of dupes) {
				const rows = sqlite.prepare(
					'SELECT * FROM user_books WHERE userId = ? AND bookId = ? ORDER BY id'
				).all(d.userId, d.bookId) as (UserBookRow & Record<string, unknown>)[];
				const [keep, ...rest] = rows;
				const set: Record<string, unknown> = {};
				for (const field of fill) {
					if (keep[field] != null && keep[field] !== '') continue;
					const donor = [...rest].reverse().find((r) => r[field] != null && r[field] !== '');
					if (donor) set[field] = donor[field];
				}
				const keys = Object.keys(set);
				if (keys.length > 0) {
					sqlite.prepare(`UPDATE user_books SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
						.run(...keys.map((k) => set[k]), keep.id);
				}
				const del = sqlite.prepare('DELETE FROM user_books WHERE id = ?');
				for (const r of rest) report.duplicatesMerged += del.run(r.id).changes;
			}
		})();
		migrationsMade = true;
	}
	try {
		sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_user_books_user_book ON user_books(userId, bookId)');
	} catch (e) {
		console.error('[db] Failed to add the user_books (userId, bookId) unique index:', e);
	}

	// 2. JSON stored in the REAL progress column: percent back to REAL, the JSON kept as the position
	const jsonProgress = sqlite.prepare(
		"SELECT id, readingProgress, readingPosition FROM user_books WHERE typeof(readingProgress) = 'text'"
	).all() as { id: number; readingProgress: string; readingPosition: string | null }[];
	if (jsonProgress.length > 0) {
		backupOnce();
		const repair = sqlite.prepare('UPDATE user_books SET readingProgress = ?, readingPosition = ? WHERE id = ?');
		sqlite.transaction(() => {
			for (const r of jsonProgress) {
				const asNumber = Number(r.readingProgress);
				const position = readerPosition(r.readingProgress);
				const pct = Number.isFinite(asNumber) && r.readingProgress.trim() !== '' ? asNumber : (positionPercent(position) ?? 0);
				report.progressRepaired += repair.run(pct, r.readingPosition ?? position, r.id).changes;
			}
		})();
		migrationsMade = true;
	}

	// 3. Row -> user_books, books not yet copied
	const pending = sqlite.prepare(`
		SELECT b.id, b.ownerId, ${PERSONAL_ROW_FIELDS.map((f) => `${bookCol(f)} AS ${f}`).join(', ')},
			${bookCol('readingProgress')} AS rowProgress, ${bookCol('readingPosition')} AS rowPosition, ${bookCol('lastReadAt')} AS lastReadAt,
			(SELECT 1 FROM users u WHERE u.id = b.ownerId) AS ownerExists
		FROM books b WHERE b.personalCopiedAt IS NULL ORDER BY b.id
	`).all() as ({ id: number; ownerId: number | null; rowProgress: unknown; rowPosition: unknown; lastReadAt: string | null; ownerExists: number | null } & Record<PersonalRowField, unknown>)[];
	report.booksChecked = pending.length;
	if (pending.length === 0) return report;

	const admin = sqlite.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get() as { id: number } | undefined;
	const statusIds = new Set((sqlite.prepare('SELECT id FROM statuses').all() as { id: number }[]).map((r) => r.id));
	const findRow = sqlite.prepare('SELECT * FROM user_books WHERE userId = ? AND bookId = ? ORDER BY id LIMIT 1');
	const mark = sqlite.prepare('UPDATE books SET personalCopiedAt = ? WHERE id = ?');

	type Plan = { bookId: number; insert?: Record<string, unknown>; update?: { id: number; set: Record<string, unknown> }; ownerless: boolean };
	const plans: Plan[] = [];
	for (const book of pending) {
		const owned = book.ownerId !== null && book.ownerExists === 1;
		if (book.ownerId !== null && !owned) report.orphanOwners++;
		const userId = owned ? book.ownerId : (admin?.id ?? null);
		const values: Record<string, unknown> = {};
		for (const f of PERSONAL_ROW_FIELDS) {
			const v = book[f];
			if (v === null || v === undefined || v === '') continue;
			if (f === 'statusId' && !statusIds.has(Number(v))) { report.orphanStatuses++; continue; }
			values[f] = v;
		}
		const position = readerPosition(book.rowProgress) ?? readerPosition(book.rowPosition);
		if (position) values.readingPosition = position;
		if (book.lastReadAt) values.lastReadAt = book.lastReadAt;
		const plan: Plan = { bookId: book.id, ownerless: !owned };
		plans.push(plan);
		if (userId === null || Object.keys(values).length === 0 && !owned) continue;

		const existing = findRow.get(userId, book.id) as (UserBookRow & Record<string, unknown>) | undefined;
		if (!existing) {
			if (!owned) { report.ownerlessNoAdminRow++; continue; }
			plan.insert = { userId, bookId: book.id, ...values, readingProgress: positionPercent(position) ?? 0 };
			continue;
		}
		const set: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(values)) {
			if (k === 'lastReadAt' && typeof existing.lastReadAt === 'string' && existing.lastReadAt >= String(v)) continue;
			if (existing[k] !== v) set[k] = v;
		}
		if (Object.keys(set).length > 0) plan.update = { id: existing.id, set };
	}

	const changing = plans.filter((p) => p.insert || p.update);
	if (changing.length > 0) backupOnce();

	const BATCH = 200;
	for (let i = 0; i < plans.length; i += BATCH) {
		const batch = plans.slice(i, i + BATCH);
		sqlite.transaction(() => {
			for (const p of batch) {
				if (p.insert) {
					const keys = Object.keys(p.insert);
					sqlite.prepare(`INSERT INTO user_books (${keys.join(', ')}, addedAt, createdAt, updatedAt) VALUES (${keys.map(() => '?').join(', ')}, ?, ?, ?)`)
						.run(...keys.map((k) => p.insert![k]), now, now, now);
					report.rowsInserted++;
				} else if (p.update) {
					const keys = Object.keys(p.update.set);
					sqlite.prepare(`UPDATE user_books SET ${keys.map((k) => `${k} = ?`).join(', ')}, updatedAt = ? WHERE id = ?`)
						.run(...keys.map((k) => p.update!.set[k]), now, p.update.id);
					report.rowsUpdated++;
					if (p.ownerless) report.ownerlessCopied++;
				}
				mark.run(now, p.bookId);
			}
		})();
	}
	if (report.rowsInserted + report.rowsUpdated > 0) migrationsMade = true;
	return report;
}

// ============================================================================
// PERSONAL STATE BLANK (2.30.0) - the books row stops holding anyone's reading state
// ============================================================================

/** Every personal field the books row used to hold; dnfPercentComplete is deprecated in place */
const BLANKED_ROW_FIELDS = [...PERSONAL_ROW_FIELDS, 'readingProgress', 'readingPosition', 'lastReadAt', 'purchasePrice'] as const;

export interface PersonalBlankReport {
	booksBlanked: number;
	ownerlessBlanked: number;
	notCopiedSkipped: number;
	backupPath: string | null;
}

/**
 * NULL the personal fields on every books row whose state copyPersonalStateToUserBooks has
 * already moved (personalCopiedAt set), ownerless public books included: user_books is the only
 * home for status, rating, notes, dates, DNF details and positions, and purchasePrice lives on
 * book_media_sources. A row the copy hasn't reached yet is never blanked (it is counted instead).
 * The readingProgress column default (0) on books created later is not state and is left.
 * A backup is taken directly before the first real change, one transaction, and a second run
 * finds nothing to blank.
 */
export function blankPersonalRowFields(): PersonalBlankReport {
	const report: PersonalBlankReport = { booksBlanked: 0, ownerlessBlanked: 0, notCopiedSkipped: 0, backupPath: null };
	if (!tableExists('books') || !columnExists('books', 'personalCopiedAt')) return report;
	const fields = BLANKED_ROW_FIELDS.filter((f) => columnExists('books', f));
	if (fields.length === 0) return report;

	// books.readingProgress defaults to 0 on runtime-created tables, so every new book carries it:
	// that's nobody's state, and counting it would blank (and back up) again on every boot
	const holds = `(${fields.map((f) => (f === 'readingProgress' ? `(${f} IS NOT NULL AND ${f} NOT IN (0, '0'))` : `${f} IS NOT NULL`)).join(' OR ')})`;
	const counts = sqlite.prepare(`
		SELECT
			SUM(CASE WHEN personalCopiedAt IS NOT NULL THEN 1 ELSE 0 END) AS ready,
			SUM(CASE WHEN personalCopiedAt IS NOT NULL AND ownerId IS NULL THEN 1 ELSE 0 END) AS ownerless,
			SUM(CASE WHEN personalCopiedAt IS NULL THEN 1 ELSE 0 END) AS notCopied
		FROM books WHERE ${holds}
	`).get() as { ready: number | null; ownerless: number | null; notCopied: number | null };
	report.notCopiedSkipped = counts.notCopied ?? 0;
	if (!counts.ready) return report;

	if (!backupCreated) {
		updateStatus('Creating pre-migration backup...');
		const backup = createPreMigrationBackup();
		if (backup) {
			backupCreated = true;
			migrationStatus.backupPath = backup;
			report.backupPath = backup;
			completeStep('Backup created');
		}
	}
	sqlite.transaction(() => {
		report.booksBlanked = sqlite.prepare(
			`UPDATE books SET ${fields.map((f) => `${f} = NULL`).join(', ')} WHERE personalCopiedAt IS NOT NULL AND ${holds}`
		).run().changes;
	})();
	report.ownerlessBlanked = counts.ownerless ?? 0;
	if (report.booksBlanked > 0) migrationsMade = true;
	return report;
}

// ============================================================================
// ENTITY NOTES COPY (2.31.0) - shared series/author/narrator comments become one admin's own notes
// ============================================================================

/** Entity table -> per-user notes table and its entity column, as the S3a boot step creates them */
const ENTITY_NOTES_COPY = [
	{ kind: 'series', entity: 'series', table: 'user_series_notes', fk: 'seriesId' },
	{ kind: 'authors', entity: 'authors', table: 'user_author_notes', fk: 'authorId' },
	{ kind: 'narrators', entity: 'narrators', table: 'user_narrator_notes', fk: 'narratorId' }
] as const;

// JS trim() whitespace for the common cases: SQLite's one-argument TRIM strips spaces only
const TRIM_WS = 'char(32, 9, 10, 13)';

/** Whether the one-time copy has run (its marker row exists); the settings table must exist */
function entityNotesCopied(): boolean {
	return !!sqlite.prepare('SELECT 1 FROM settings WHERE key = ?').get(schema.ENTITY_NOTES_COPIED_SETTING);
}

/** The copy's target: user 1 when that user is an admin, otherwise the lowest-id admin, or none */
function entityNotesTargetUser(): { id: number } | undefined {
	return (sqlite.prepare("SELECT id FROM users WHERE id = 1 AND role = 'admin'").get()
		?? sqlite.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get()) as { id: number } | undefined;
}

export interface EntityNotesCopyReport {
	skipped: 'marker' | 'no-admin' | 'no-tables' | null;
	targetUserId: number | null;
	candidates: Record<(typeof ENTITY_NOTES_COPY)[number]['kind'], number>;
	copied: Record<(typeof ENTITY_NOTES_COPY)[number]['kind'], number>;
	backupPath: string | null;
}

/**
 * Copy every non-blank shared `comments` on series, authors and narrators into the per-user notes
 * of user 1 when that user is an admin, otherwise the lowest-id admin: they were the catalog's
 * editor, so the text becomes their own notes and nobody else sees it. An existing per-user note
 * always wins (ON CONFLICT DO NOTHING). The text is copied trimmed, as the /notes route writes it.
 * Copy only: blankEntityComments clears the shared columns afterwards. Runs once, gated by
 * the ENTITY_NOTES_COPIED_SETTING row written in the same transaction, so a note the admin
 * deletes later is never copied back. With no admin nothing is copied and the marker stays unset.
 */
export function copyEntityCommentsToNotes(): EntityNotesCopyReport {
	const report: EntityNotesCopyReport = {
		skipped: null, targetUserId: null,
		candidates: { series: 0, authors: 0, narrators: 0 },
		copied: { series: 0, authors: 0, narrators: 0 },
		backupPath: null
	};
	const usable = (e: (typeof ENTITY_NOTES_COPY)[number]) => tableExists(e.entity) && columnExists(e.entity, 'comments') && tableExists(e.table);
	if (!tableExists('settings') || !tableExists('users') || !ENTITY_NOTES_COPY.every((e) => tableExists(e.table))) {
		report.skipped = 'no-tables';
		return report;
	}
	if (entityNotesCopied()) {
		report.skipped = 'marker';
		return report;
	}
	const admin = entityNotesTargetUser();
	if (!admin) {
		report.skipped = 'no-admin';
		return report;
	}
	report.targetUserId = admin.id;

	const hasText = `TRIM(COALESCE(comments, ''), ${TRIM_WS}) != ''`;
	for (const e of ENTITY_NOTES_COPY) {
		if (!usable(e)) continue;
		report.candidates[e.kind] = (sqlite.prepare(`SELECT COUNT(*) AS n FROM ${e.entity} WHERE ${hasText}`).get() as { n: number }).n;
	}
	if (Object.values(report.candidates).some((n) => n > 0) && !backupCreated) {
		updateStatus('Creating pre-migration backup...');
		const backup = createPreMigrationBackup();
		if (backup) {
			backupCreated = true;
			migrationStatus.backupPath = backup;
			report.backupPath = backup;
			completeStep('Backup created');
		}
	}

	const now = new Date().toISOString();
	sqlite.transaction(() => {
		for (const e of ENTITY_NOTES_COPY) {
			if (!usable(e) || report.candidates[e.kind] === 0) continue;
			// WHERE before ON CONFLICT keeps SQLite from reading the upsert as a join constraint
			report.copied[e.kind] = sqlite.prepare(`
				INSERT INTO ${e.table} (userId, ${e.fk}, notes, createdAt, updatedAt)
				SELECT ?, id, TRIM(comments, ${TRIM_WS}), ?, ? FROM ${e.entity} WHERE ${hasText}
				ON CONFLICT(userId, ${e.fk}) DO NOTHING
			`).run(admin.id, now, now).changes;
		}
		// Every column set: older settings tables have createdAt/updatedAt NOT NULL with no default
		sqlite.prepare(`
			INSERT INTO settings (key, value, type, category, label, description, isSystem, createdAt, updatedAt)
			VALUES (?, ?, 'string', 'migration', 'Entity notes copied', 'Shared series, author and narrator comments copied to per-user notes', 1, ?, ?)
		`).run(schema.ENTITY_NOTES_COPIED_SETTING, now, now, now);
	})();
	if (Object.values(report.copied).some((n) => n > 0)) migrationsMade = true;
	return report;
}

export interface AbsSiteConnectionReport {
	skipped: 'no-tables' | 'marker' | 'no-key' | 'no-owner' | 'exists' | null;
	ownerId: number | null;
	removedSetting: boolean;
	inserted: boolean;
	syncListening: boolean;
}

/**
 * The sync owner's listening mirror (2.36.0): before, integration.abs_sync_status mirrored the site
 * key user's ABS progress onto the sync owner's books. That consent becomes the owner's own
 * connection row, keySource 'site', reusing integration.abs_api_key (no ciphertext). absUserId stays
 * NULL (no network at boot); the first sync run resolves it with GET /api/me. Runs whenever a key and
 * a valid owner (an existing admin or librarian) exist, whatever abs_enabled says. One transaction:
 * the INSERT, the DELETE of the retired setting and the marker row; NOT EXISTS plus the unique userId
 * and the single-'site' index make a racing second boot a no-op. Until a key and an owner exist the
 * retired setting is left in place (its consent migrates later). Once the marker is set this never
 * runs again, so a site row the owner disconnects is not re-created.
 */
export function migrateAbsSiteConnection(): AbsSiteConnectionReport {
	const report: AbsSiteConnectionReport = { skipped: null, ownerId: null, inserted: false, syncListening: false, removedSetting: false };
	if (!tableExists('settings') || !tableExists('users') || !tableExists('abs_user_connections')) {
		report.skipped = 'no-tables';
		return report;
	}
	const value = (key: string) =>
		(sqlite.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string | null } | undefined)?.value ?? null;

	if (value(schema.ABS_SITE_CONNECTION_MIGRATED_SETTING) !== null) {
		report.skipped = 'marker';
		return report;
	}
	if (!(value('integration.abs_api_key') ?? '').trim()) {
		report.skipped = 'no-key';
		return report;
	}
	const ownerId = parseInt((value('integration.abs_owner_user_id') ?? '').trim(), 10);
	const owner = Number.isInteger(ownerId) && ownerId > 0
		? sqlite.prepare("SELECT id FROM users WHERE id = ? AND role IN ('admin','librarian')").get(ownerId) as { id: number } | undefined
		: undefined;
	if (!owner) {
		report.skipped = 'no-owner';
		return report;
	}
	report.ownerId = owner.id;
	report.syncListening = value('integration.abs_sync_status') === 'true';

	const now = new Date().toISOString();
	sqlite.transaction(() => {
		report.inserted = sqlite.prepare(`
			INSERT INTO abs_user_connections (userId, absUserId, keySource, keyCiphertext, syncListening, baselineAt, connectedBy, connectedAt, createdAt, updatedAt)
			SELECT ?, NULL, 'site', NULL, ?, NULL, NULL, ?, ?, ?
			WHERE NOT EXISTS (SELECT 1 FROM abs_user_connections WHERE userId = ? OR keySource = 'site')
		`).run(owner.id, report.syncListening ? 1 : 0, now, now, now, owner.id).changes > 0;
		// The setting is retired: its value now lives in the row's syncListening
		report.removedSetting = sqlite.prepare("DELETE FROM settings WHERE key = 'integration.abs_sync_status'").run().changes > 0;
		// Every column set: older settings tables have createdAt/updatedAt NOT NULL with no default
		sqlite.prepare(`
			INSERT OR IGNORE INTO settings (key, value, type, category, label, description, isSystem, createdAt, updatedAt)
			VALUES (?, ?, 'string', 'migration', 'Audiobookshelf owner connection migrated', 'Listening status sync moved to the sync owner''s own connection', 1, ?, ?)
		`).run(schema.ABS_SITE_CONNECTION_MIGRATED_SETTING, now, now, now);
	})();
	if (!report.inserted) report.skipped = 'exists';
	if (report.inserted || report.removedSetting) migrationsMade = true;
	return report;
}

export interface EntityCommentsBlankReport {
	skipped: 'no-marker' | 'no-admin' | 'no-tables' | null;
	targetUserId: number | null;
	blanked: Record<(typeof ENTITY_NOTES_COPY)[number]['kind'], number>;
	kept: Record<(typeof ENTITY_NOTES_COPY)[number]['kind'], number>;
	backupPath: string | null;
}

/**
 * NULL the shared `comments` on series, authors and narrators once copyEntityCommentsToNotes has
 * run (its marker row exists): the text now lives in the copy target's own notes. A row is blanked
 * only when its text is whitespace-only or the target (resolved by the copy's own rule, never
 * guessed: no admin means no blank) has a note on that entity equal to it, both sides trimmed of
 * the same whitespace. Anything else (note deleted or edited since the copy) is a mismatch and
 * keeps its shared text, counted in `kept`. Backup first, one transaction, and a second run finds
 * nothing to blank. Only the three entity `comments` columns are written.
 */
export function blankEntityComments(): EntityCommentsBlankReport {
	const report: EntityCommentsBlankReport = {
		skipped: null, targetUserId: null,
		blanked: { series: 0, authors: 0, narrators: 0 },
		kept: { series: 0, authors: 0, narrators: 0 },
		backupPath: null
	};
	if (!tableExists('settings') || !tableExists('users')) {
		report.skipped = 'no-tables';
		return report;
	}
	if (!entityNotesCopied()) {
		report.skipped = 'no-marker';
		return report;
	}
	const target = entityNotesTargetUser();
	if (!target) {
		report.skipped = 'no-admin';
		return report;
	}
	report.targetUserId = target.id;

	const usable = (e: (typeof ENTITY_NOTES_COPY)[number]) => tableExists(e.entity) && columnExists(e.entity, 'comments') && tableExists(e.table);
	const blankable = (e: (typeof ENTITY_NOTES_COPY)[number]) => `(TRIM(${e.entity}.comments, ${TRIM_WS}) = '' OR EXISTS (
		SELECT 1 FROM ${e.table} n WHERE n.userId = ? AND n.${e.fk} = ${e.entity}.id
			AND TRIM(n.notes, ${TRIM_WS}) = TRIM(${e.entity}.comments, ${TRIM_WS}) COLLATE BINARY))`;
	const ready = { series: 0, authors: 0, narrators: 0 };
	for (const e of ENTITY_NOTES_COPY) {
		if (!usable(e)) continue;
		const c = sqlite.prepare(`
			SELECT SUM(CASE WHEN ${blankable(e)} THEN 1 ELSE 0 END) AS ready, SUM(CASE WHEN ${blankable(e)} THEN 0 ELSE 1 END) AS kept
			FROM ${e.entity} WHERE comments IS NOT NULL
		`).get(target.id, target.id) as { ready: number | null; kept: number | null };
		ready[e.kind] = c.ready ?? 0;
		report.kept[e.kind] = c.kept ?? 0;
	}
	if (!Object.values(ready).some((n) => n > 0)) return report;

	if (!backupCreated) {
		updateStatus('Creating pre-migration backup...');
		const backup = createPreMigrationBackup();
		if (backup) {
			backupCreated = true;
			migrationStatus.backupPath = backup;
			report.backupPath = backup;
			completeStep('Backup created');
		}
	}
	sqlite.transaction(() => {
		for (const e of ENTITY_NOTES_COPY) {
			if (!usable(e) || ready[e.kind] === 0) continue;
			report.blanked[e.kind] = sqlite.prepare(
				`UPDATE ${e.entity} SET comments = NULL WHERE comments IS NOT NULL AND ${blankable(e)}`
			).run(target.id).changes;
		}
	})();
	if (Object.values(report.blanked).some((n) => n > 0)) migrationsMade = true;
	return report;
}

function runMigrations() {
	migrationStatus.inProgress = true;
	migrationStatus.startTime = Date.now();
	migrationStatus.steps = [
		'Checking database schema',
		'Migrating table names',
		'Creating core tables',
		'Adding new columns',
		'Creating V2 tables',
		'Creating indexes',
		'Setting up per-user libraries',
		'Removing legacy audiobook tables',
		'Creating media sources tables',
		'Creating API tokens table',
		'Creating widget instances table',
		'Creating Audiobookshelf sync tables',
		'Creating Audible series suggestion tables',
		'Creating per-user entity notes tables',
		'Finalizing'
	];

	try {
		updateStatus('Checking database schema...');
		completeStep('Checking database schema');

		// ========== V1 to V2 table name migrations ==========
		updateStatus('Migrating table names...');
		// V1 used PascalCase for some junction tables, V2 uses lowercase
		safeRenameTable('BookAuthors', 'bookauthors');
		safeRenameTable('BookSeries', 'bookseries');
		safeRenameTable('BookTags', 'booktags');
		safeRenameTable('SeriesTags', 'seriestags');
		completeStep('Migrating table names');

		// ========== Core V1 tables (needed for fresh installs or V1 migration) ==========
		updateStatus('Creating core tables...');

		// Users table
	safeCreateTable('users', `
		CREATE TABLE users (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			username TEXT NOT NULL UNIQUE,
			email TEXT NOT NULL UNIQUE,
			password TEXT NOT NULL,
			role TEXT DEFAULT 'member',
			firstName TEXT,
			lastName TEXT,
			failedLoginAttempts INTEGER DEFAULT 0,
			lockoutUntil TEXT,
			resetToken TEXT,
			resetTokenExpires TEXT,
			emailVerified INTEGER DEFAULT 0,
			emailVerificationToken TEXT,
			emailVerificationExpires TEXT,
			approvalStatus TEXT DEFAULT 'approved',
			approvedBy INTEGER,
			approvedAt TEXT,
			inviteCodeUsed TEXT,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Genres table
	safeCreateTable('genres', `
		CREATE TABLE genres (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL,
			description TEXT,
			color TEXT,
			icon TEXT,
			slug TEXT UNIQUE,
			displayOrder INTEGER DEFAULT 0,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Statuses table
	safeCreateTable('statuses', `
		CREATE TABLE statuses (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL,
			key TEXT,
			isSystem INTEGER DEFAULT 0,
			sortOrder INTEGER DEFAULT 0,
			color TEXT,
			icon TEXT,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Series statuses table
	safeCreateTable('seriesstatuses', `
		CREATE TABLE seriesstatuses (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL,
			key TEXT,
			isSystem INTEGER DEFAULT 0,
			color TEXT DEFAULT '#6c757d',
			icon TEXT DEFAULT 'fas fa-bookmark',
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Authors table
	safeCreateTable('authors', `
		CREATE TABLE authors (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL,
			bio TEXT,
			birthDate TEXT,
			deathDate TEXT,
			birthPlace TEXT,
			photoUrl TEXT,
			website TEXT,
			wikipediaUrl TEXT,
			comments TEXT,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Series table
	safeCreateTable('series', `
		CREATE TABLE series (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			title TEXT NOT NULL,
			description TEXT,
			numBooks INTEGER,
			comments TEXT,
			statusId INTEGER REFERENCES seriesstatuses(id),
			genreId INTEGER REFERENCES genres(id),
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Tags table
	safeCreateTable('tags', `
		CREATE TABLE tags (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL UNIQUE,
			color TEXT DEFAULT '#6c757d',
			icon TEXT,
			isSystem INTEGER DEFAULT 0,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Formats table (V2 addition - may be missing from V1)
	safeCreateTable('formats', `
		CREATE TABLE formats (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL UNIQUE,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Narrators table (V2 addition - may be missing from V1)
	safeCreateTable('narrators', `
		CREATE TABLE narrators (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL,
			bio TEXT,
			photoUrl TEXT,
			website TEXT,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Books table
	safeCreateTable('books', `
		CREATE TABLE books (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			title TEXT NOT NULL,
			subtitle TEXT,
			description TEXT,
			coverImageUrl TEXT,
			originalCoverUrl TEXT,
			isbn10 TEXT,
			isbn13 TEXT,
			asin TEXT,
			goodreadsId TEXT,
			googleBooksId TEXT,
			pageCount INTEGER,
			publisher TEXT,
			publishYear INTEGER,
			language TEXT DEFAULT 'English',
			edition TEXT,
			purchasePrice REAL,
			bookNum REAL,
			bookNumEnd INTEGER,
			rating REAL,
			statusId INTEGER REFERENCES statuses(id),
			genreId INTEGER REFERENCES genres(id),
			formatId INTEGER REFERENCES formats(id),
			narratorId INTEGER REFERENCES narrators(id),
			startReadingDate TEXT,
			completedDate TEXT,
			comments TEXT,
			ebookPath TEXT,
			ebookFormat TEXT,
			readingProgress REAL DEFAULT 0,
			lastReadAt TEXT,
			readingPosition TEXT,
			dnfPage INTEGER,
			dnfPercent INTEGER,
			dnfReason TEXT,
			dnfDate TEXT,
			dnfPercentComplete INTEGER,
			libraryType TEXT DEFAULT 'personal',
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Junction tables
	safeCreateTable('bookauthors', `
		CREATE TABLE bookauthors (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			bookId INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
			authorId INTEGER NOT NULL REFERENCES authors(id) ON DELETE CASCADE,
			authorOrder INTEGER DEFAULT 0,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
			UNIQUE(bookId, authorId)
		)
	`);

	safeCreateTable('bookseries', `
		CREATE TABLE bookseries (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			bookId INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
			seriesId INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
			seriesOrder REAL,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
			UNIQUE(bookId, seriesId)
		)
	`);

	safeCreateTable('booktags', `
		CREATE TABLE booktags (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			bookId INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
			tagId INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
			UNIQUE(bookId, tagId)
		)
	`);

	safeCreateTable('booknarrators', `
		CREATE TABLE booknarrators (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			bookId INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
			narratorId INTEGER NOT NULL REFERENCES narrators(id) ON DELETE CASCADE,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
			UNIQUE(bookId, narratorId)
		)
	`);

	// Create indexes for junction tables
	try {
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_bookauthors_book ON bookauthors(bookId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_bookauthors_author ON bookauthors(authorId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_bookseries_book ON bookseries(bookId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_bookseries_series ON bookseries(seriesId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_booktags_book ON booktags(bookId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_booktags_tag ON booktags(tagId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_booknarrators_book ON booknarrators(bookId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_booknarrators_narrator ON booknarrators(narratorId)');
	} catch {
		// Indexes may already exist
	}

	// ========== V2-specific tables ==========

	// Magic Shelves table
	safeCreateTable('magicshelves', `
		CREATE TABLE magicshelves (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL,
			description TEXT,
			icon TEXT DEFAULT 'bookmark',
			iconColor TEXT DEFAULT '#6c757d',
			filterJson TEXT NOT NULL DEFAULT '{"logic":"AND","rules":[]}',
			sortField TEXT DEFAULT 'title',
			sortOrder TEXT DEFAULT 'asc',
			isPublic INTEGER DEFAULT 0,
			userId INTEGER REFERENCES users(id),
			displayOrder INTEGER DEFAULT 0,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Reading Goals table
	safeCreateTable('readinggoals', `
		CREATE TABLE readinggoals (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			year INTEGER NOT NULL,
			targetBooks INTEGER DEFAULT 12,
			booksRead INTEGER DEFAULT 0,
			isActive INTEGER DEFAULT 1,
			challengeType TEXT,
			name TEXT,
			targetGenres INTEGER,
			targetAuthors INTEGER,
			targetFormats INTEGER,
			targetPages INTEGER,
			targetMonthly INTEGER,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Settings table - first migrate old schema if needed
	migrateSettingsTableSchema();

	// Create settings table if it doesn't exist (fresh install)
	safeCreateTable('settings', `
		CREATE TABLE settings (
			key TEXT PRIMARY KEY,
			value TEXT,
			type TEXT DEFAULT 'string',
			category TEXT DEFAULT 'general',
			label TEXT,
			description TEXT,
			isSystem INTEGER DEFAULT 0,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Add missing columns to settings table (for databases that were migrated but may still lack columns)
	if (tableExists('settings')) {
		safeAddColumn('settings', 'type', "TEXT DEFAULT 'string'");
		safeAddColumn('settings', 'label', 'TEXT');
		safeAddColumn('settings', 'description', 'TEXT');
		safeAddColumn('settings', 'isSystem', 'INTEGER DEFAULT 0');
	}
	completeStep('Creating core tables');

	// ========== Books table columns ==========
	updateStatus('Adding new columns...');
	if (tableExists('books')) {
		// Handle description -> summary rename (V1 used description, V2 uses summary)
		if (columnExists('books', 'description') && !columnExists('books', 'summary')) {
			try {
				ensureBackup();
				// Add summary column
				sqlite.exec('ALTER TABLE books ADD COLUMN summary TEXT');
				// Copy data from description to summary
				sqlite.exec('UPDATE books SET summary = description WHERE description IS NOT NULL');
				console.log('[db] Migrated books.description to books.summary');
				migrationsMade = true;
			} catch (e) {
				console.error('[db] Failed to migrate description to summary:', e);
			}
		} else if (!columnExists('books', 'summary')) {
			safeAddColumn('books', 'summary', 'TEXT');
		}

		// V2 additions - format and narrator references
		safeAddColumn('books', 'formatId', 'INTEGER REFERENCES formats(id)');
		safeAddColumn('books', 'narratorId', 'INTEGER REFERENCES narrators(id)');

		// Ebook-related columns
		safeAddColumn('books', 'ebookPath', 'VARCHAR(255)');
		safeAddColumn('books', 'ebookFormat', 'VARCHAR(50)');
		safeAddColumn('books', 'ebookMd5', 'TEXT');
		safeAddColumn('books', 'readingProgress', 'REAL DEFAULT 0');
		safeAddColumn('books', 'lastReadAt', 'DATETIME');
		safeAddColumn('books', 'readingPosition', 'TEXT');

		// Book metadata columns (may be missing from older V1 databases)
		safeAddColumn('books', 'isbn10', 'VARCHAR(10)');
		safeAddColumn('books', 'isbn13', 'VARCHAR(13)');
		safeAddColumn('books', 'asin', 'VARCHAR(10)');
		safeAddColumn('books', 'absItemId', 'TEXT');
		safeAddColumn('books', 'absWritebackItemId', 'TEXT');
		safeAddColumn('books', 'absLinkStaleAt', 'TEXT');
		safeAddColumn('books', 'goodreadsId', 'VARCHAR(50)');
		safeAddColumn('books', 'googleBooksId', 'VARCHAR(50)');
		safeAddColumn('books', 'originalCoverUrl', 'VARCHAR(255)');
		safeAddColumn('books', 'pageCount', 'INTEGER');
		safeAddColumn('books', 'publisher', 'VARCHAR(255)');
		safeAddColumn('books', 'publishYear', 'INTEGER');
		safeAddColumn('books', 'language', "VARCHAR(50) DEFAULT 'English'");
		safeAddColumn('books', 'edition', 'VARCHAR(100)');
		safeAddColumn('books', 'purchasePrice', 'DECIMAL(10,2)');
		safeAddColumn('books', 'bookNumEnd', 'INTEGER');
		safeAddColumn('books', 'releaseDate', 'TEXT');
		safeAddColumn('books', 'subtitle', 'TEXT');

		// DNF tracking columns
		safeAddColumn('books', 'dnfPage', 'INTEGER');
		safeAddColumn('books', 'dnfPercent', 'INTEGER');
		safeAddColumn('books', 'dnfReason', 'VARCHAR(255)');
		safeAddColumn('books', 'dnfDate', 'DATETIME');
		safeAddColumn('books', 'dnfPercentComplete', 'INTEGER');

		// Provider ratings (separate from user rating)
		safeAddColumn('books', 'providerRating', 'REAL');
		safeAddColumn('books', 'providerRatingSource', 'TEXT');
		safeAddColumn('books', 'providerRatingCount', 'INTEGER');

		// Omnibus/collection support
		safeAddColumn('books', 'booksContained', 'INTEGER DEFAULT 1');

		// Legacy single author/series columns: still in the drizzle schema, so every
		// books insert/returning names them; the fresh-install DDL above lacks them
		safeAddColumn('books', 'authorId', 'INTEGER REFERENCES authors(id)');
		safeAddColumn('books', 'seriesId', 'INTEGER REFERENCES series(id)');
	}

	// ========== Junction table columns (fresh installs only had authorOrder / seriesOrder) ==========
	if (tableExists('bookauthors')) {
		safeAddColumn('bookauthors', 'role', "TEXT DEFAULT 'Author'");
		safeAddColumn('bookauthors', 'isPrimary', 'INTEGER DEFAULT 0');
		safeAddColumn('bookauthors', 'displayOrder', 'INTEGER DEFAULT 0');
	}
	if (tableExists('bookseries')) {
		safeAddColumn('bookseries', 'bookNum', 'REAL');
		safeAddColumn('bookseries', 'bookNumEnd', 'INTEGER');
		safeAddColumn('bookseries', 'isPrimary', 'INTEGER DEFAULT 0');
		safeAddColumn('bookseries', 'displayOrder', 'INTEGER DEFAULT 0');
	}

	// ========== Users table columns ==========
	if (tableExists('users')) {
		safeAddColumn('users', 'firstName', 'VARCHAR(100)');
		safeAddColumn('users', 'lastName', 'VARCHAR(100)');
		safeAddColumn('users', 'role', "VARCHAR(50) DEFAULT 'user'");
		safeAddColumn('users', 'failedLoginAttempts', 'INTEGER DEFAULT 0');
		safeAddColumn('users', 'lockoutUntil', 'DATETIME');
		safeAddColumn('users', 'passwordResetToken', 'VARCHAR(255)');
		safeAddColumn('users', 'passwordResetExpires', 'DATETIME');
	}

	// ========== Sessions table ==========
	safeCreateTable('sessions', `
		CREATE TABLE sessions (
			sid TEXT PRIMARY KEY,
			expires TEXT,
			data TEXT,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// ========== Authors table columns ==========
	if (tableExists('authors')) {
		safeAddColumn('authors', 'bio', 'TEXT');
		safeAddColumn('authors', 'website', 'VARCHAR(255)');
		safeAddColumn('authors', 'photoUrl', 'VARCHAR(255)');
		safeAddColumn('authors', 'birthDate', 'DATE');
		safeAddColumn('authors', 'deathDate', 'DATE');
		safeAddColumn('authors', 'nationality', 'VARCHAR(100)');
		safeAddColumn('authors', 'wikipediaUrl', 'VARCHAR(255)');
		safeAddColumn('authors', 'goodreadsUrl', 'VARCHAR(255)');
	}

	// ========== Series table columns ==========
	if (tableExists('series')) {
		safeAddColumn('series', 'status', "VARCHAR(50) DEFAULT 'ongoing'");
		safeAddColumn('series', 'color', 'VARCHAR(20)');
		safeAddColumn('series', 'icon', 'VARCHAR(50)');
	}

	// ========== Genres table columns ==========
	if (tableExists('genres')) {
		safeAddColumn('genres', 'color', 'VARCHAR(20)');
		safeAddColumn('genres', 'icon', 'VARCHAR(50)');
		safeAddColumn('genres', 'description', 'TEXT');
		safeAddColumn('genres', 'displayOrder', 'INTEGER DEFAULT 0');
	}

	// ========== Formats table columns ==========
	if (tableExists('formats')) {
		safeAddColumn('formats', 'icon', "TEXT DEFAULT 'book'");
		safeAddColumn('formats', 'color', "TEXT DEFAULT '#6c757d'");
	}

	// ========== Statuses table columns ==========
	if (tableExists('statuses')) {
		safeAddColumn('statuses', 'key', 'VARCHAR(50)');
		safeAddColumn('statuses', 'isSystem', 'INTEGER DEFAULT 0');
		safeAddColumn('statuses', 'sortOrder', 'INTEGER DEFAULT 0');
		safeAddColumn('statuses', 'color', 'VARCHAR(20)');
		safeAddColumn('statuses', 'icon', 'VARCHAR(50)');
	}

	// ========== Reading Goals table ==========
	safeCreateTable('readinggoals', `
		CREATE TABLE readinggoals (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			year INTEGER NOT NULL,
			targetBooks INTEGER DEFAULT 12,
			booksRead INTEGER DEFAULT 0,
			isActive INTEGER DEFAULT 1,
			challengeType TEXT,
			name TEXT,
			targetGenres INTEGER,
			targetAuthors INTEGER,
			targetFormats INTEGER,
			targetPages INTEGER,
			targetMonthly INTEGER,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Reading Goals columns (may be missing from older databases)
	if (tableExists('readinggoals')) {
		safeAddColumn('readinggoals', 'challengeType', 'TEXT');
		safeAddColumn('readinggoals', 'name', 'TEXT');
		safeAddColumn('readinggoals', 'icon', 'TEXT');
		safeAddColumn('readinggoals', 'targetGenres', 'INTEGER');
		safeAddColumn('readinggoals', 'targetAuthors', 'INTEGER');
		safeAddColumn('readinggoals', 'targetFormats', 'INTEGER');
		safeAddColumn('readinggoals', 'targetPages', 'INTEGER');
		safeAddColumn('readinggoals', 'targetMonthly', 'INTEGER');
	}
	completeStep('Adding new columns');

	// ========== V2 Tables ==========
	updateStatus('Creating V2 tables...');

	// ========== BookDrop Queue table ==========
	safeCreateTable('bookdrop_queue', `
		CREATE TABLE bookdrop_queue (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			userId INTEGER REFERENCES users(id),
			filename TEXT NOT NULL,
			filePath TEXT NOT NULL,
			fileSize INTEGER,
			fileHash TEXT,
			source TEXT DEFAULT 'upload',
			status TEXT DEFAULT 'pending',
			bookId INTEGER REFERENCES books(id),
			metadata TEXT,
			coverData TEXT,
			errorMessage TEXT,
			processedAt TEXT,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// ========== BookDrop Settings table ==========
	safeCreateTable('bookdrop_settings', `
		CREATE TABLE bookdrop_settings (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			userId INTEGER REFERENCES users(id),
			folderPath TEXT,
			enabled INTEGER DEFAULT 1,
			autoImport INTEGER DEFAULT 0,
			afterImport TEXT DEFAULT 'move',
			processedFolder TEXT,
			afterSkip TEXT DEFAULT 'keep',
			skippedFolder TEXT,
			defaultStatusId INTEGER REFERENCES statuses(id),
			defaultFormatId INTEGER REFERENCES formats(id),
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// ========== Series Tags junction table ==========
	safeCreateTable('seriestags', `
		CREATE TABLE seriestags (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			seriesId INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
			tagId INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
			createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// ========== Author Tags junction table ==========
	safeCreateTable('authortags', `
		CREATE TABLE authortags (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			authorId INTEGER NOT NULL REFERENCES authors(id) ON DELETE CASCADE,
			tagId INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
			createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Create indexes for seriestags and authortags
	try {
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_seriestags_series ON seriestags(seriesId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_seriestags_tag ON seriestags(tagId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_authortags_author ON authortags(authorId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_authortags_tag ON authortags(tagId)');
	} catch {
		// Indexes may already exist
	}

	// ========== Narrator Tags Feature ==========

	// Narrator tags junction table (like authortags)
	safeCreateTable('narratortags', `
		CREATE TABLE narratortags (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			narratorId INTEGER NOT NULL REFERENCES narrators(id) ON DELETE CASCADE,
			tagId INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
			createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Create indexes for narratortags
	try {
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_narratortags_narrator ON narratortags(narratorId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_narratortags_tag ON narratortags(tagId)');
	} catch {
		// Indexes may already exist
	}

	// Add additional biographical fields to narrators (matching authors)
	if (tableExists('narrators')) {
		// Base V2 columns that might be missing from V1 databases
		safeAddColumn('narrators', 'bio', 'TEXT');
		safeAddColumn('narrators', 'photoUrl', 'TEXT');
		safeAddColumn('narrators', 'website', 'TEXT');
		// Extended biographical fields
		safeAddColumn('narrators', 'birthDate', 'TEXT');
		safeAddColumn('narrators', 'deathDate', 'TEXT');
		safeAddColumn('narrators', 'birthPlace', 'TEXT');
		safeAddColumn('narrators', 'wikipediaUrl', 'TEXT');
		safeAddColumn('narrators', 'comments', 'TEXT');
	}

	// ========== Public Library Feature ==========

	// Add libraryType column to books (personal vs public)
	if (tableExists('books')) {
		safeAddColumn('books', 'libraryType', "TEXT DEFAULT 'personal'");
	}

	// User-specific book data table (for personal reading data)
	safeCreateTable('user_books', `
		CREATE TABLE user_books (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			bookId INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
			-- Reading status
			statusId INTEGER REFERENCES statuses(id),
			rating REAL,
			-- Reading dates
			startReadingDate TEXT,
			completedDate TEXT,
			-- Personal notes
			comments TEXT,
			-- Reading progress
			readingProgress REAL DEFAULT 0,
			readingPosition TEXT,
			lastReadAt TEXT,
			-- DNF tracking
			dnfPage INTEGER,
			dnfPercent INTEGER,
			dnfReason TEXT,
			dnfDate TEXT,
			-- Timestamps
			addedAt TEXT DEFAULT CURRENT_TIMESTAMP,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
			UNIQUE(userId, bookId)
		)
	`);

	// Create index for user_books queries
	try {
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_user_books_user ON user_books(userId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_user_books_book ON user_books(bookId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_user_books_status ON user_books(statusId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_books_libraryType ON books(libraryType)');
	} catch {
		// Indexes may already exist
	}

	// User-specific tags (personal tags on books)
	safeCreateTable('user_book_tags', `
		CREATE TABLE user_book_tags (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			bookId INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
			tagId INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			UNIQUE(userId, bookId, tagId)
		)
	`);

	// Create index for user_book_tags queries
	try {
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_user_book_tags_user_book ON user_book_tags(userId, bookId)');
	} catch {
		// Index may already exist
	}

	// Metadata edit suggestions queue
	safeCreateTable('metadata_suggestions', `
		CREATE TABLE metadata_suggestions (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			bookId INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
			userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			field TEXT NOT NULL,
			oldValue TEXT,
			newValue TEXT,
			status TEXT DEFAULT 'pending',
			reviewedBy INTEGER REFERENCES users(id),
			reviewedAt TEXT,
			reviewNotes TEXT,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Create index for metadata_suggestions queries
	try {
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_metadata_suggestions_status ON metadata_suggestions(status)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_metadata_suggestions_book ON metadata_suggestions(bookId)');
	} catch {
		// Index may already exist
	}

	// ========== Reading Sessions table (for heatmap) ==========
	safeCreateTable('reading_sessions', `
		CREATE TABLE reading_sessions (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			bookId INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
			userId INTEGER REFERENCES users(id) ON DELETE CASCADE,
			startedAt TEXT NOT NULL,
			endedAt TEXT,
			durationMinutes INTEGER,
			pagesRead INTEGER,
			startProgress REAL,
			endProgress REAL,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Create indexes for reading_sessions queries
	try {
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_reading_sessions_book ON reading_sessions(bookId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_reading_sessions_user ON reading_sessions(userId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_reading_sessions_started ON reading_sessions(startedAt)');
	} catch {
		// Indexes may already exist
	}

	// ========== User role column for permissions ==========
	if (tableExists('users')) {
		// Ensure role column exists with proper values
		// Roles: admin, librarian, member, viewer, guest
		// (role column already exists but may need values updated)
		safeAddColumn('users', 'username', 'TEXT');
		safeAddColumn('users', 'password', 'TEXT');
		safeAddColumn('users', 'resetToken', 'TEXT');
		safeAddColumn('users', 'resetTokenExpires', 'TEXT');
		// Email verification columns
		safeAddColumn('users', 'emailVerified', 'INTEGER DEFAULT 0');
		safeAddColumn('users', 'emailVerificationToken', 'TEXT');
		safeAddColumn('users', 'emailVerificationExpires', 'TEXT');

		// Account approval columns
		safeAddColumn('users', 'approvalStatus', "TEXT DEFAULT 'approved'");
		safeAddColumn('users', 'approvedBy', 'INTEGER');
		safeAddColumn('users', 'approvedAt', 'TEXT');
		safeAddColumn('users', 'inviteCodeUsed', 'TEXT');

		// Migrate passwordHash to password column for V1 databases
		if (columnExists('users', 'passwordHash') && columnExists('users', 'password')) {
			try {
				const result = sqlite.prepare(`
					UPDATE users
					SET password = passwordHash
					WHERE password IS NULL OR password = ''
					  AND passwordHash IS NOT NULL AND passwordHash != ''
				`).run();
				if (result.changes > 0) {
					console.log(`[db] Migrated passwordHash to password for ${result.changes} users`);
					migrationsMade = true;
				}
			} catch (e) {
				console.error('[db] Failed to migrate passwordHash to password:', e);
			}
		}
	}

	// ========== Invite Codes table ==========
	safeCreateTable('invitecodes', `
		CREATE TABLE invitecodes (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			code TEXT NOT NULL UNIQUE,
			label TEXT,
			maxUses INTEGER,
			usedCount INTEGER DEFAULT 0,
			expiresAt TEXT,
			isActive INTEGER DEFAULT 1,
			createdBy INTEGER REFERENCES users(id),
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// ========== User Preferences table ==========
	safeCreateTable('user_preferences', `
		CREATE TABLE user_preferences (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			userId INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
			-- Display preferences
			theme TEXT DEFAULT 'system',
			accentColor TEXT DEFAULT '#3b82f6',
			-- Dashboard preferences (JSON)
			dashboardWidgets TEXT,
			-- Default view preferences
			defaultBooksView TEXT DEFAULT 'grid',
			defaultBooksSort TEXT DEFAULT 'title',
			defaultBooksSortOrder TEXT DEFAULT 'asc',
			booksPerPage INTEGER DEFAULT 24,
			-- Reader preferences
			readerFontFamily TEXT DEFAULT 'system',
			readerFontSize INTEGER DEFAULT 16,
			readerLineHeight REAL DEFAULT 1.6,
			readerTheme TEXT DEFAULT 'auto',
			-- Notification preferences
			emailNotifications INTEGER DEFAULT 0,
			goalReminders INTEGER DEFAULT 1,
			-- Sidebar state
			sidebarCollapsed INTEGER DEFAULT 0,
			-- Timestamps
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Add dashboardConfig column to user_preferences (if missing)
	if (tableExists('user_preferences')) {
		safeAddColumn('user_preferences', 'dashboardConfig', 'TEXT');
	}

	// Create index for user_preferences queries
	try {
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_user_preferences_user ON user_preferences(userId)');
	} catch {
		// Index may already exist
	}

	// ========== OIDC Providers table ==========
	safeCreateTable('oidc_providers', `
		CREATE TABLE oidc_providers (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL,
			slug TEXT NOT NULL UNIQUE,
			issuerUrl TEXT NOT NULL,
			clientId TEXT NOT NULL,
			clientSecret TEXT NOT NULL,
			scopes TEXT DEFAULT '["openid", "profile", "email"]',
			enabled INTEGER DEFAULT 1,
			autoCreateUsers INTEGER DEFAULT 0,
			defaultRole TEXT DEFAULT 'member',
			iconUrl TEXT,
			buttonColor TEXT,
			displayOrder INTEGER DEFAULT 0,
			groupsClaim TEXT DEFAULT 'groups',
			requiredGroup TEXT DEFAULT '',
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);
	// 2.33.0 group gate columns for aged DBs; ADD COLUMN backfills the defaults, so an existing
	// provider reads groupsClaim='groups', requiredGroup='' and stays ungated
	safeAddColumn('oidc_providers', 'groupsClaim', "TEXT DEFAULT 'groups'");
	safeAddColumn('oidc_providers', 'requiredGroup', "TEXT DEFAULT ''");

	// ========== User OIDC Links table ==========
	safeCreateTable('user_oidc_links', `
		CREATE TABLE user_oidc_links (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			providerId INTEGER NOT NULL REFERENCES oidc_providers(id) ON DELETE CASCADE,
			oidcSubject TEXT NOT NULL,
			oidcEmail TEXT,
			oidcName TEXT,
			linkedAt TEXT DEFAULT CURRENT_TIMESTAMP,
			lastLoginAt TEXT,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
			UNIQUE(providerId, oidcSubject)
		)
	`);
	completeStep('Creating V2 tables');

	// Create indexes for OIDC tables
	updateStatus('Creating indexes...');
	try {
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_user_oidc_links_user ON user_oidc_links(userId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_user_oidc_links_provider ON user_oidc_links(providerId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_user_oidc_links_subject ON user_oidc_links(providerId, oidcSubject)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_oidc_providers_slug ON oidc_providers(slug)');
	} catch {
		// Indexes may already exist
	}
	completeStep('Creating indexes');

	// ========== Per-User Libraries Feature ==========
	updateStatus('Setting up per-user libraries...');

	// Add ownerId column to books table for book ownership
	if (tableExists('books')) {
		safeAddColumn('books', 'ownerId', 'INTEGER REFERENCES users(id)');

		// Ownerless personal books go to the first admin (or first user), so nothing personal stays
		// open to everyone. Public books keep whatever owner they have: a promoted book keeps its
		// owner (2.30.0; only admins see it). A book some other user has in their library is left
		// alone: it isn't the admin's, and giving it to them would put it in the admin's private
		// library and attribute it to them. Un-promote assigns the acting admin itself.
		try {
			const adminUser = sqlite.prepare(`
				SELECT id FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1
			`).get() as { id: number } | undefined;

			const fallbackUser = sqlite.prepare(`
				SELECT id FROM users ORDER BY id ASC LIMIT 1
			`).get() as { id: number } | undefined;

			const ownerId = adminUser?.id || fallbackUser?.id || 1;
			const unowned = `FROM books WHERE ownerId IS NULL
				AND (libraryType IS NULL OR libraryType = 'personal')
				AND NOT EXISTS (SELECT 1 FROM user_books ub WHERE ub.bookId = books.id AND ub.userId != ?)`;
			const holdersTable = tableExists('user_books');

			// Check if we have any personal books without an owner
			const unownedBooks = (holdersTable
				? sqlite.prepare(`SELECT COUNT(*) as count ${unowned}`).get(ownerId)
				: sqlite.prepare(`SELECT COUNT(*) as count FROM books WHERE ownerId IS NULL AND (libraryType IS NULL OR libraryType = 'personal')`).get()
			) as { count: number };

			if (unownedBooks.count > 0) {
				ensureBackup();
				const result = holdersTable
					? sqlite.prepare(`UPDATE books SET ownerId = ? WHERE id IN (SELECT id ${unowned})`).run(ownerId, ownerId)
					: sqlite.prepare(`UPDATE books SET ownerId = ? WHERE ownerId IS NULL AND (libraryType IS NULL OR libraryType = 'personal')`).run(ownerId);

				if (result.changes > 0) {
					console.log(`[db] Assigned ${result.changes} existing personal books to user ${ownerId}`);
					migrationsMade = true;
				}
			}
		} catch (e) {
			console.error('[db] Failed to migrate book ownership:', e);
		}

		// Create index for ownerId queries
		try {
			sqlite.exec('CREATE INDEX IF NOT EXISTS idx_books_owner ON books(ownerId)');
		} catch {
			// Index may already exist
		}
	}

	// Library Shares table - allows users to share their library with others
	safeCreateTable('library_shares', `
		CREATE TABLE library_shares (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			ownerId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			sharedWithId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			permission TEXT NOT NULL DEFAULT 'read',
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
			UNIQUE(ownerId, sharedWithId)
		)
	`);

	// Create indexes for library_shares queries
	try {
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_library_shares_owner ON library_shares(ownerId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_library_shares_shared_with ON library_shares(sharedWithId)');
	} catch {
		// Indexes may already exist
	}

	// ========== Remove legacy native audiobook tables (2.12.0) ==========
	// The native audiobook subsystem was replaced by the Audiobookshelf integration
	// (books.absItemId). Children are dropped before parents so foreign keys never
	// block the drop. Narrators, books.narratorId and audio format rows are kept.
	updateStatus('Removing legacy audiobook tables...');
	for (const table of LEGACY_AUDIOBOOK_TABLES) {
		safeDropTable(table);
	}
	completeStep('Removing legacy audiobook tables');

	// ========== Media Sources Tables ==========
	updateStatus('Creating media sources tables...');

	// Media sources table (Audible, Kindle, Physical, etc.)
	safeCreateTable('media_sources', `
		CREATE TABLE media_sources (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL UNIQUE,
			icon TEXT DEFAULT 'shopping-bag',
			color TEXT DEFAULT '#6c757d',
			url TEXT,
			isSystem INTEGER DEFAULT 0,
			displayOrder INTEGER DEFAULT 0,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Book-media source junction table
	safeCreateTable('book_media_sources', `
		CREATE TABLE book_media_sources (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			bookId INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
			mediaSourceId INTEGER NOT NULL REFERENCES media_sources(id) ON DELETE CASCADE,
			purchaseDate TEXT,
			purchasePrice REAL,
			externalUrl TEXT,
			externalId TEXT,
			notes TEXT,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Create indexes for media sources tables
	try {
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_book_media_sources_book ON book_media_sources(bookId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_book_media_sources_source ON book_media_sources(mediaSourceId)');
	} catch {
		// Indexes may already exist
	}

	// Add userId column for per-user private sources (null = system-wide, userId = private to that user)
	safeAddColumn('media_sources', 'userId', 'INTEGER REFERENCES users(id) ON DELETE CASCADE');

	// Seed default media sources if table is empty
	try {
		const sourceCount = sqlite.prepare('SELECT COUNT(*) as count FROM media_sources').get() as { count: number };
		if (sourceCount.count === 0) {
			ensureBackup();
			const defaultSources = [
				{ name: 'Audible', icon: 'headphones', color: '#f7971e', url: 'https://audible.com', displayOrder: 1 },
				{ name: 'Kindle', icon: 'tablet', color: '#ff9900', url: 'https://amazon.com/kindle-dbs', displayOrder: 2 },
				{ name: 'Physical', icon: 'book', color: '#8b4513', url: null, displayOrder: 3 },
				{ name: 'Kobo', icon: 'book-open', color: '#bf0811', url: 'https://kobo.com', displayOrder: 4 },
				{ name: 'Apple Books', icon: 'apple', color: '#000000', url: 'https://books.apple.com', displayOrder: 5 },
				{ name: 'Google Play Books', icon: 'play', color: '#4285f4', url: 'https://play.google.com/books', displayOrder: 6 },
				{ name: 'Library', icon: 'library', color: '#2e7d32', url: null, displayOrder: 7 },
				{ name: 'Libby', icon: 'smartphone', color: '#f5a623', url: 'https://libbyapp.com', displayOrder: 8 }
			];

			const insertStmt = sqlite.prepare(`
				INSERT INTO media_sources (name, icon, color, url, isSystem, displayOrder, createdAt, updatedAt)
				VALUES (?, ?, ?, ?, 1, ?, datetime('now'), datetime('now'))
			`);

			for (const source of defaultSources) {
				insertStmt.run(source.name, source.icon, source.color, source.url, source.displayOrder);
			}
			console.log('[db] Seeded default media sources');
			migrationsMade = true;
		}
	} catch (e) {
		console.error('[db] Failed to seed media sources:', e);
	}

	completeStep('Creating media sources tables');

	// ========== Ignored Duplicates table ==========
	updateStatus('Creating ignored duplicates table...');
	safeCreateTable('ignored_duplicates', `
		CREATE TABLE ignored_duplicates (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			entityType TEXT NOT NULL,
			entityId1 INTEGER NOT NULL,
			entityId2 INTEGER NOT NULL,
			createdAt TEXT NOT NULL,
			createdBy INTEGER REFERENCES users(id) ON DELETE SET NULL
		)
	`);

	// Create index for ignored_duplicates queries
	try {
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_ignored_duplicates_type ON ignored_duplicates(entityType)');
		sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_ignored_duplicates_pair ON ignored_duplicates(entityType, entityId1, entityId2)');
	} catch {
		// Indexes may already exist
	}

	// ========== Add ntfy notification columns to user_preferences ==========
	if (tableExists('user_preferences')) {
		if (!columnExists('user_preferences', 'ntfyTopic')) {
			safeAddColumn('user_preferences', 'ntfyTopic', 'TEXT');
		}
		if (!columnExists('user_preferences', 'ntfyEnabled')) {
			safeAddColumn('user_preferences', 'ntfyEnabled', 'INTEGER DEFAULT 0');
		}
		if (!columnExists('user_preferences', 'notifyBookAdded')) {
			safeAddColumn('user_preferences', 'notifyBookAdded', 'INTEGER DEFAULT 1');
		}
		if (!columnExists('user_preferences', 'notifyBookCompleted')) {
			safeAddColumn('user_preferences', 'notifyBookCompleted', 'INTEGER DEFAULT 1');
		}
		if (!columnExists('user_preferences', 'notifyGoalReached')) {
			safeAddColumn('user_preferences', 'notifyGoalReached', 'INTEGER DEFAULT 1');
		}
		if (!columnExists('user_preferences', 'notifySeriesCompleted')) {
			safeAddColumn('user_preferences', 'notifySeriesCompleted', 'INTEGER DEFAULT 1');
		}
	}

	// ========== KOReader Sync Tables ==========
	updateStatus('Creating KOReader sync tables...');

	safeCreateTable('koreader_users', `
		CREATE TABLE koreader_users (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			userId INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
			username TEXT NOT NULL UNIQUE,
			password TEXT NOT NULL,
			passwordMd5 TEXT NOT NULL,
			syncEnabled INTEGER DEFAULT 1,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	safeCreateTable('koreader_progress', `
		CREATE TABLE koreader_progress (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			bookId INTEGER REFERENCES books(id) ON DELETE SET NULL,
			documentHash TEXT NOT NULL,
			progress TEXT,
			percentage REAL,
			device TEXT,
			deviceId TEXT,
			timestamp INTEGER,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Create indexes for KOReader tables
	try {
		sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_koreader_progress_user_doc ON koreader_progress(userId, documentHash)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_koreader_progress_hash ON koreader_progress(documentHash)');
	} catch {
		// Indexes may already exist
	}

	const ebookHashesCreated = safeCreateTable('book_ebook_hashes', `
		CREATE TABLE book_ebook_hashes (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			bookId INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
			hash TEXT NOT NULL,
			source TEXT NOT NULL,
			createdAt TEXT NOT NULL
		)
	`);

	try {
		sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_book_ebook_hashes_book_hash ON book_ebook_hashes(bookId, hash)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_book_ebook_hashes_hash ON book_ebook_hashes(hash)');
	} catch {
		// Indexes may already exist
	}

	// Backfill once, with the table: a later boot would bring back hashes an unlink removed.
	// A failure drops the table so the next boot retries, or old device hashes would stay lost.
	if (ebookHashesCreated) {
		try {
			const now = new Date().toISOString();
			sqlite.transaction(() => {
				sqlite.prepare(`
					INSERT OR IGNORE INTO book_ebook_hashes (bookId, hash, source, createdAt)
					SELECT id, ebookMd5, 'legacy', ? FROM books
					WHERE ebookPath IS NOT NULL AND ebookMd5 IS NOT NULL AND ebookMd5 != ''
				`).run(now);
				sqlite.prepare(`
					INSERT OR IGNORE INTO book_ebook_hashes (bookId, hash, source, createdAt)
					SELECT DISTINCT bookId, documentHash, 'legacy', ? FROM koreader_progress
					WHERE bookId IN (SELECT id FROM books) AND documentHash != ''
				`).run(now);
			})();
		} catch (e) {
			console.error('[db] Failed to backfill book_ebook_hashes:', e);
			sqlite.exec('DROP TABLE IF EXISTS book_ebook_hashes');
		}
	}

	completeStep('Creating KOReader sync tables');

	// ========== Kobo Sync Tables ==========
	updateStatus('Creating Kobo sync tables...');

	safeCreateTable('kobo_users', `
		CREATE TABLE kobo_users (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			userId INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
			token TEXT NOT NULL UNIQUE,
			syncEnabled INTEGER DEFAULT 1,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	safeCreateTable('kobo_devices', `
		CREATE TABLE kobo_devices (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			deviceId TEXT NOT NULL,
			deviceModel TEXT,
			accessToken TEXT,
			refreshToken TEXT,
			lastSyncAt TEXT,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	safeCreateTable('kobo_sync_state', `
		CREATE TABLE kobo_sync_state (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			bookId INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
			entitlementId TEXT NOT NULL,
			synced INTEGER DEFAULT 0,
			removed INTEGER DEFAULT 0,
			lastSyncedAt TEXT,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
			UNIQUE(userId, bookId)
		)
	`);

	safeCreateTable('kobo_reading_state', `
		CREATE TABLE kobo_reading_state (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			bookId INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
			entitlementId TEXT NOT NULL,
			progressPercent REAL,
			status TEXT,
			locationValue TEXT,
			locationType TEXT,
			locationSource TEXT,
			spentReadingMinutes INTEGER,
			lastModified TEXT,
			lastSyncedToDevice TEXT,
			deviceData TEXT,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
			UNIQUE(userId, bookId)
		)
	`);

	// Add lastSyncedToDevice column to kobo_reading_state if missing
	if (tableExists('kobo_reading_state')) {
		safeAddColumn('kobo_reading_state', 'lastSyncedToDevice', 'TEXT');
	}

	// Create indexes for Kobo tables
	try {
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_kobo_users_token ON kobo_users(token)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_kobo_sync_state_user ON kobo_sync_state(userId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_kobo_sync_state_entitlement ON kobo_sync_state(entitlementId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_kobo_reading_state_entitlement ON kobo_reading_state(entitlementId)');
	} catch {
		// Indexes may already exist
	}

	completeStep('Creating Kobo sync tables');

	// ========== API Tokens Table ==========
	updateStatus('Creating API tokens table...');

	safeCreateTable('api_tokens', `
		CREATE TABLE api_tokens (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			name TEXT NOT NULL,
			token TEXT NOT NULL UNIQUE,
			tokenPrefix TEXT NOT NULL,
			permissions TEXT,
			lastUsedAt TEXT,
			expiresAt TEXT,
			revokedAt TEXT,
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Create index for API tokens
	try {
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(userId)');
	} catch {
		// Index may already exist
	}

	completeStep('Creating API tokens table');

	// ========== Widget Instances Table ==========
	updateStatus('Creating widget instances table...');

	safeCreateTable('widget_instances', `
		CREATE TABLE widget_instances (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			name TEXT,
			type TEXT NOT NULL,
			theme TEXT NOT NULL DEFAULT 'light',
			itemLimit INTEGER NOT NULL DEFAULT 5,
			keyHash TEXT NOT NULL UNIQUE,
			keyPrefix TEXT NOT NULL,
			lastFetchedAt TEXT,
			rotatedAt TEXT,
			disabledAt TEXT,
			disabledBy INTEGER REFERENCES users(id),
			createdAt TEXT DEFAULT CURRENT_TIMESTAMP,
			updatedAt TEXT DEFAULT CURRENT_TIMESTAMP
		)
	`);

	// Create index for widget instances
	try {
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_widget_instances_user ON widget_instances(userId)');
	} catch {
		// Index may already exist
	}

	completeStep('Creating widget instances table');

	// ========== Audiobookshelf sync (2.23.0) ==========
	updateStatus('Creating Audiobookshelf sync tables...');

	safeCreateTable('abs_sync_runs', `
		CREATE TABLE abs_sync_runs (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			triggerType TEXT NOT NULL CHECK (triggerType IN ('manual','scheduled')),
			mode TEXT NOT NULL CHECK (mode IN ('apply','preview')),
			status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','partial','failed','abandoned')),
			triggeredBy INTEGER REFERENCES users(id) ON DELETE SET NULL,
			startedAt TEXT NOT NULL,
			finishedAt TEXT,
			durationMs INTEGER,
			libraryId TEXT,
			itemsScanned INTEGER NOT NULL DEFAULT 0,
			scanComplete INTEGER NOT NULL DEFAULT 0,
			linked INTEGER NOT NULL DEFAULT 0,
			created INTEGER NOT NULL DEFAULT 0,
			pushed INTEGER NOT NULL DEFAULT 0,
			skipped INTEGER NOT NULL DEFAULT 0,
			failed INTEGER NOT NULL DEFAULT 0,
			queued INTEGER NOT NULL DEFAULT 0,
			staleFound INTEGER NOT NULL DEFAULT 0,
			staleCleared INTEGER NOT NULL DEFAULT 0,
			statusFlips INTEGER NOT NULL DEFAULT 0,
			details TEXT,
			error TEXT,
			alertedAt TEXT
		)
	`);

	safeCreateTable('abs_sync_attention', `
		CREATE TABLE abs_sync_attention (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			absItemId TEXT NOT NULL,
			kind TEXT NOT NULL CHECK (kind IN ('ambiguous_match','duplicate_link','deleted_book')),
			status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','ignored')),
			itemTitle TEXT,
			itemAuthor TEXT,
			itemNarrator TEXT,
			itemAsin TEXT,
			itemIsbn TEXT,
			tier TEXT,
			candidates TEXT NOT NULL,
			resolution TEXT CHECK (resolution IN ('linked','created','ignored','kept','auto')),
			resolvedBookId INTEGER REFERENCES books(id) ON DELETE SET NULL,
			resolvedBy INTEGER REFERENCES users(id) ON DELETE SET NULL,
			firstSeenRunId INTEGER REFERENCES abs_sync_runs(id) ON DELETE SET NULL,
			lastSeenRunId INTEGER REFERENCES abs_sync_runs(id) ON DELETE SET NULL,
			createdAt TEXT NOT NULL,
			updatedAt TEXT NOT NULL,
			resolvedAt TEXT
		)
	`);

	// Separate statements: safeCreateTable skips its whole SQL once the table exists
	try {
		// The cross-request / cross-restart lock: at most one running row
		sqlite.exec("CREATE UNIQUE INDEX IF NOT EXISTS abs_sync_runs_single_running ON abs_sync_runs(status) WHERE status = 'running'");
		sqlite.exec('CREATE INDEX IF NOT EXISTS abs_sync_runs_started ON abs_sync_runs(startedAt)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS abs_sync_runs_trigger_mode_started ON abs_sync_runs(triggerType, mode, startedAt)');
		sqlite.exec("CREATE UNIQUE INDEX IF NOT EXISTS abs_sync_attention_open_item ON abs_sync_attention(absItemId) WHERE status = 'open'");
		sqlite.exec('CREATE INDEX IF NOT EXISTS abs_sync_attention_item ON abs_sync_attention(absItemId, status)');
	} catch (e) {
		console.error('[db] Failed to create Audiobookshelf sync indexes:', e);
	}

	// One ABS item <-> one book. Fails while duplicate links exist; every sync run retries it
	// and opens a duplicate_link attention row per duplicated item.
	try {
		sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS books_absItemId_unique ON books(absItemId) WHERE absItemId IS NOT NULL');
	} catch {
		console.warn('[db] books.absItemId has duplicate links; unique index deferred until they are resolved');
	}

	// Settings: hours interval -> minutes, old last-sync time -> schedule anchor, write-back and last-result removed
	try {
		const getSettingValue = (key: string) =>
			(sqlite.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string | null } | undefined)?.value ?? null;
		const putSetting = (key: string, value: string, type: string) =>
			sqlite.prepare(
				`INSERT INTO settings (key, value, type, category, createdAt, updatedAt) VALUES (?, ?, ?, 'integrations', datetime('now'), datetime('now'))
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE settings.value IS NULL OR settings.value = ''`
			).run(key, value, type);

		const oldHours = getSettingValue('integration.abs_sync_interval_hours');
		if (oldHours !== null && getSettingValue('integration.abs_sync_interval_minutes') === null) {
			const hours = parseInt(oldHours, 10);
			const minutes = Number.isFinite(hours) ? hours * 60 : 360;
			// Nearest allowed value; ties go to the more frequent one
			const snapped = [15, 30, 60, 360, 720, 1440].reduce((best, v) =>
				Math.abs(v - minutes) < Math.abs(best - minutes) ? v : best
			);
			putSetting('integration.abs_sync_interval_minutes', String(snapped), 'number');
			console.log(`[db] Audiobookshelf sync interval ${oldHours} h -> ${snapped} min`);
		}

		const lastSync = getSettingValue('integration.abs_last_sync');
		if (lastSync) putSetting('integration.abs_sync_anchor_at', lastSync, 'string');

		// Owner of sync-created books: the first admin, which is who owned them before 2.23.0
		const ownerSet = (getSettingValue('integration.abs_owner_user_id') ?? '').trim() !== '';
		if (!ownerSet && getSettingValue('integration.abs_enabled') === 'true') {
			const admin = sqlite.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get() as { id: number } | undefined;
			if (admin) putSetting('integration.abs_owner_user_id', String(admin.id), 'number');
		}

		const removed = sqlite.prepare(
			"DELETE FROM settings WHERE key IN ('integration.abs_sync_interval_hours','integration.abs_sync_writeback','integration.abs_last_sync','integration.abs_last_result')"
		).run();
		if (removed.changes > 0) {
			console.log(`[db] Removed ${removed.changes} retired Audiobookshelf settings`);
			migrationsMade = true;
		}
	} catch (e) {
		console.error('[db] Failed to migrate Audiobookshelf settings:', e);
	}

	// Seed where sync-created audiobooks go (2.35.0), every column set: aged settings tables have
	// createdAt/updatedAt NOT NULL with no default. Never overwrites an existing row.
	try {
		const seeded = sqlite.prepare(
			`INSERT INTO settings (key, value, type, category, label, description, isSystem, createdAt, updatedAt)
			 SELECT 'integration.abs_create_mode', 'personal', 'string', 'integrations', ?, ?, 0, datetime('now'), datetime('now')
			 WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = 'integration.abs_create_mode')`
		).run(
			'New audiobooks from ABS sync join',
			// Same text as DEFAULT_SETTINGS in settingsService (this module can't import it)
			'My library: books the sync creates belong to the sync owner. The public library: they join the public library with no owner, and anyone can add them to their own library'
		);
		if (seeded.changes > 0) migrationsMade = true;
	} catch (e) {
		console.error('[db] Failed to seed the Audiobookshelf create mode setting:', e);
	}

	// ========== Audiobookshelf per-member listening sync (2.36.0) ==========
	// Same tables, CHECKs, FK actions and index names as drizzle/0011_abs_member_sync.sql
	safeCreateTable('abs_user_connections', `
		CREATE TABLE abs_user_connections (
			id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
			userId integer NOT NULL,
			absUserId text,
			absUsername text,
			keySource text NOT NULL,
			keyCiphertext text,
			keyFingerprint text,
			syncListening integer DEFAULT 0 NOT NULL,
			baselineAt integer,
			connectedBy integer,
			connectedAt text NOT NULL,
			lastSyncAt text,
			lastError text,
			lastErrorAt text,
			createdAt text NOT NULL,
			updatedAt text NOT NULL,
			FOREIGN KEY (userId) REFERENCES users(id) ON UPDATE no action ON DELETE cascade,
			FOREIGN KEY (connectedBy) REFERENCES users(id) ON UPDATE no action ON DELETE set null,
			CONSTRAINT abs_user_connections_key_source CHECK(keySource IN ('own','site')),
			CONSTRAINT abs_user_connections_ciphertext CHECK((keySource = 'site') = (keyCiphertext IS NULL)),
			CONSTRAINT abs_user_connections_abs_user_set CHECK(keySource = 'site' OR absUserId IS NOT NULL),
			CONSTRAINT abs_user_connections_sync_listening CHECK(syncListening IN (0,1))
		)
	`);

	safeCreateTable('abs_member_item_state', `
		CREATE TABLE abs_member_item_state (
			userId integer NOT NULL,
			absItemId text NOT NULL,
			lastActedUpdate integer NOT NULL,
			lastActedFinished integer DEFAULT 0 NOT NULL,
			bookId integer,
			updatedAt text NOT NULL,
			PRIMARY KEY(userId, absItemId),
			FOREIGN KEY (userId) REFERENCES users(id) ON UPDATE no action ON DELETE cascade,
			FOREIGN KEY (bookId) REFERENCES books(id) ON UPDATE no action ON DELETE set null
		)
	`);

	safeCreateTable('abs_sync_member_runs', `
		CREATE TABLE abs_sync_member_runs (
			id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
			runId integer NOT NULL,
			userId integer NOT NULL,
			status text NOT NULL,
			progressSeen integer DEFAULT 0 NOT NULL,
			statusFlips integer DEFAULT 0 NOT NULL,
			autoAdded integer DEFAULT 0 NOT NULL,
			notReachable integer DEFAULT 0 NOT NULL,
			unlinked integer DEFAULT 0 NOT NULL,
			error text,
			details text,
			FOREIGN KEY (runId) REFERENCES abs_sync_runs(id) ON UPDATE no action ON DELETE cascade,
			FOREIGN KEY (userId) REFERENCES users(id) ON UPDATE no action ON DELETE cascade,
			CONSTRAINT abs_sync_member_runs_status CHECK(status IN ('succeeded','partial','failed','skipped'))
		)
	`);

	// Separate statements: safeCreateTable skips its whole SQL once the table exists
	try {
		sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS abs_user_connections_userId_unique ON abs_user_connections(userId)');
		// One BookShelf user per ABS user (NULLs, i.e. a pending 'site' row, don't collide)
		sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS abs_user_connections_abs_user ON abs_user_connections(absUserId)');
		sqlite.exec("CREATE UNIQUE INDEX IF NOT EXISTS abs_user_connections_single_site ON abs_user_connections(keySource) WHERE keySource = 'site'");
		sqlite.exec('CREATE INDEX IF NOT EXISTS abs_sync_member_runs_run ON abs_sync_member_runs(runId)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS abs_sync_member_runs_user ON abs_sync_member_runs(userId)');
	} catch (e) {
		console.error('[db] Failed to create Audiobookshelf member sync indexes:', e);
	}

	if (tableExists('user_preferences') && !columnExists('user_preferences', 'notifyAbsConnection')) {
		safeAddColumn('user_preferences', 'notifyAbsConnection', 'INTEGER DEFAULT 1');
	}

	// The sync owner's status-sync consent becomes their 'site' connection
	try {
		const r = migrateAbsSiteConnection();
		if (r.inserted) console.log(`[db] Audiobookshelf: sync owner ${r.ownerId} connected with the site key (sync listening ${r.syncListening ? 'on' : 'off'})`);
		if (r.removedSetting) console.log('[db] Audiobookshelf: retired integration.abs_sync_status (now the owner connection\'s Sync my listening)');
	} catch (e) {
		console.error('[db] Failed to migrate the Audiobookshelf sync owner connection:', e);
	}

	completeStep('Creating Audiobookshelf sync tables');

	// ========== Audible series suggestions (2.27.0) ==========
	updateStatus('Creating Audible series suggestion tables...');

	if (tableExists('series')) {
		safeAddColumn('series', 'audibleAsin', 'TEXT');
		safeAddColumn('series', 'audibleSeriesTitle', 'TEXT');
		safeAddColumn('series', 'audibleStatus', 'TEXT');
		safeAddColumn('series', 'audibleCheckedAt', 'TEXT');
		safeAddColumn('series', 'audibleRefreshedAt', 'TEXT');
		safeAddColumn('series', 'audibleRefreshError', 'TEXT');
	}

	safeCreateTable('audible_series_books', `
		CREATE TABLE audible_series_books (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			seriesId INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
			asin TEXT NOT NULL,
			sequence REAL,
			sequenceRaw TEXT,
			title TEXT NOT NULL,
			subtitle TEXT,
			authors TEXT NOT NULL,
			narrators TEXT NOT NULL,
			runtimeMin INTEGER,
			coverUrl TEXT,
			releaseDate TEXT,
			fetchedAt TEXT NOT NULL
		)
	`);

	safeCreateTable('audible_refresh_runs', `
		CREATE TABLE audible_refresh_runs (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			triggerType TEXT NOT NULL CHECK (triggerType IN ('manual','scheduled')),
			status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','partial','failed','abandoned')),
			triggeredBy INTEGER REFERENCES users(id) ON DELETE SET NULL,
			scopeSeriesId INTEGER,
			startedAt TEXT NOT NULL,
			finishedAt TEXT,
			durationMs INTEGER,
			seriesChecked INTEGER NOT NULL DEFAULT 0,
			seriesMatched INTEGER NOT NULL DEFAULT 0,
			seriesNoMatch INTEGER NOT NULL DEFAULT 0,
			seriesFailed INTEGER NOT NULL DEFAULT 0,
			productsCached INTEGER NOT NULL DEFAULT 0,
			requests INTEGER NOT NULL DEFAULT 0,
			details TEXT,
			error TEXT
		)
	`);

	// Separate statements: safeCreateTable skips its whole SQL once the table exists
	try {
		sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_audible_series_books_series_asin ON audible_series_books(seriesId, asin)');
		sqlite.exec('CREATE INDEX IF NOT EXISTS idx_audible_series_books_asin ON audible_series_books(asin)');
		// The cross-request / cross-restart lock: at most one running row
		sqlite.exec("CREATE UNIQUE INDEX IF NOT EXISTS audible_refresh_runs_single_running ON audible_refresh_runs(status) WHERE status = 'running'");
		sqlite.exec('CREATE INDEX IF NOT EXISTS audible_refresh_runs_started ON audible_refresh_runs(startedAt)');
	} catch (e) {
		console.error('[db] Failed to create Audible series suggestion indexes:', e);
	}

	// Number of Books follows the saved Audible list (2.27.1). Every boot, only series whose count
	// differs; series with an ASIN but no saved rows keep their own number
	try {
		const where = `audibleAsin IS NOT NULL
			AND EXISTS (SELECT 1 FROM audible_series_books a WHERE a.seriesId = series.id)
			AND numBooks IS NOT (SELECT COUNT(*) FROM audible_series_books a WHERE a.seriesId = series.id)`;
		const stale = sqlite.prepare(`SELECT COUNT(*) as count FROM series WHERE ${where}`).get() as { count: number };
		if (stale.count > 0) {
			ensureBackup();
			const result = sqlite.prepare(
				`UPDATE series SET numBooks = (SELECT COUNT(*) FROM audible_series_books a WHERE a.seriesId = series.id) WHERE ${where}`
			).run();
			if (result.changes > 0) {
				console.log(`[db] Backfilled Number of Books from Audible on ${result.changes} series`);
				migrationsMade = true;
			}
		}
	} catch (e) {
		console.error('[db] Failed to backfill series numBooks from Audible:', e);
	}

	// Seed the system series statuses with every column set. seriesstatuses was created but never
	// seeded, so fresh installs had nothing to save or sync; rows matching by key or name are kept
	try {
		const seedSeriesStatus = sqlite.prepare(
			`INSERT INTO seriesstatuses (name, key, isSystem, color, icon, createdAt, updatedAt)
			 SELECT ?, ?, 1, ?, ?, datetime('now'), datetime('now')
			 WHERE NOT EXISTS (SELECT 1 FROM seriesstatuses
			   WHERE UPPER(COALESCE(key, '')) = UPPER(?) OR LOWER(TRIM(name)) = LOWER(?))`
		);
		let seededStatuses = 0;
		for (const [name, key, color, icon] of [
			['Ongoing', 'ONGOING', '#0d6efd', 'fas fa-pen-fancy'],
			['Finished', 'FINISHED', '#198754', 'fas fa-check-circle'],
			['Parked', 'PARKED', '#ffc107', 'fas fa-pause-circle'],
			['DNF', 'DNF', '#dc3545', 'fas fa-ban']
		]) {
			seededStatuses += seedSeriesStatus.run(name, key, color, icon, key, name).changes;
		}
		if (seededStatuses > 0) {
			console.log(`[db] Seeded ${seededStatuses} series statuses`);
			migrationsMade = true;
		}
	} catch (e) {
		console.error('[db] Failed to seed series statuses:', e);
	}

	// Personal reading state lives in user_books (2.30.0); copied before the series sync reads it
	try {
		const r = copyPersonalStateToUserBooks();
		console.log(`[db] Personal state copy: ${r.booksChecked} books checked, ${r.rowsInserted} user_books rows created, ${r.rowsUpdated} updated (${r.ownerlessCopied} ownerless to the first admin, ${r.ownerlessNoAdminRow} ownerless left with no admin row), ${r.orphanOwners} orphan owners, ${r.orphanStatuses} orphan statuses dropped, ${r.progressRepaired} JSON progress values repaired, ${r.duplicatesMerged} duplicate rows merged`);
	} catch (e) {
		console.error('[db] Failed to copy personal state to user_books:', e);
	}

	// Then the books row is blanked: only books the copy has reached, so nothing is lost
	try {
		const r = blankPersonalRowFields();
		console.log(`[db] Personal state blank: ${r.booksBlanked} books rows blanked (${r.ownerlessBlanked} ownerless), ${r.notCopiedSkipped} not yet copied left as they are`);
	} catch (e) {
		console.error('[db] Failed to blank personal state on the books row:', e);
	}

	// Series status follows its books (2.27.3), as recomputeSeriesStatuses in statusService: owned
	// (personal) books all Done/DNF in the owner's user_books -> Finished, any other -> Ongoing; no owned books, Parked or DNF
	// stay as they are. Every boot, only series whose status differs
	try {
		const seriesStatusId = (word: string) => (sqlite.prepare(
			'SELECT id FROM seriesstatuses WHERE UPPER(key) = UPPER(?) OR LOWER(TRIM(name)) = ? ORDER BY id LIMIT 1'
		).get(word, word) as { id: number } | undefined)?.id ?? null;
		const finishedId = seriesStatusId('finished');
		const ongoingId = seriesStatusId('ongoing');
		const parkedId = seriesStatusId('parked');
		const dnfId = seriesStatusId('dnf');
		const keptIds = [parkedId, dnfId].filter((id): id is number => id !== null);
		let synced = 0;
		if (finishedId !== null && ongoingId !== null) {
			// Each owned book's status is its owner's own (user_books) since 2.30.0
			const owned = `SELECT COUNT(*) FROM bookseries bs JOIN books b ON b.id = bs.bookId
				LEFT JOIN user_books ub ON ub.bookId = b.id AND ub.userId = b.ownerId
				WHERE bs.seriesId = series.id AND b.libraryType = 'personal'`;
			const unsettled = `${owned} AND (ub.statusId IS NULL OR ub.statusId NOT IN (SELECT id FROM statuses WHERE key IN ('READ', 'DNF')))`;
			const target = `CASE WHEN (${unsettled}) > 0 THEN ${ongoingId} ELSE ${finishedId} END`;
			// NULL statusId must still sync, and NULL NOT IN (...) is never true
			const notKept = keptIds.length === 0 ? '' : `AND (statusId IS NULL OR statusId NOT IN (${keptIds.join(', ')}))`;
			const where = `(${owned}) > 0 ${notKept} AND statusId IS NOT (${target})`;
			const stale = sqlite.prepare(`SELECT COUNT(*) as count FROM series WHERE ${where}`).get() as { count: number };
			if (stale.count > 0) {
				ensureBackup();
				synced = sqlite.prepare(`UPDATE series SET statusId = ${target} WHERE ${where}`).run().changes;
				if (synced > 0) migrationsMade = true;
			}
		}
		console.log(`[db] Synced series status on ${synced} series`);
	} catch (e) {
		console.error('[db] Failed to sync series status from its books:', e);
	}

	// Seed the interval with every column set: setSetting omits createdAt, which an aged
	// settings table (createdAt NOT NULL, no default) rejects on the first save of a new key
	try {
		const seeded = sqlite.prepare(
			`INSERT OR IGNORE INTO settings (key, value, type, category, label, description, isSystem, createdAt, updatedAt)
			 VALUES ('integration.audible_suggest_interval_minutes', '0', 'number', 'integrations', ?, ?, 0, datetime('now'), datetime('now'))`
		).run(
			'Audible Series Check Interval',
			// Same text as DEFAULT_SETTINGS in settingsService (this module can't import it)
			'Minutes between scheduled Audible series checks: 0 (off, Refresh Now only), 360, 720, 1440 or 10080. Uses audible.com only'
		);
		if (seeded.changes > 0) migrationsMade = true;
	} catch (e) {
		console.error('[db] Failed to seed the Audible series check interval:', e);
	}

	completeStep('Creating Audible series suggestion tables');

	// ========== Owned books are in their owner's library ==========
	// An owned book with no user_books row for its owner gets a bare one. Personal state is never
	// copied here: copyPersonalStateToUserBooks moved it once, and the row no longer holds it live.
	if (tableExists('user_books') && tableExists('books') && columnExists('books', 'ownerId')) {
		try {
			const missing = `FROM books b WHERE b.ownerId IS NOT NULL
				AND EXISTS (SELECT 1 FROM users u WHERE u.id = b.ownerId)
				AND NOT EXISTS (SELECT 1 FROM user_books ub WHERE ub.userId = b.ownerId AND ub.bookId = b.id)`;
			const missingEntries = sqlite.prepare(`SELECT COUNT(*) as count ${missing}`).get() as { count: number };
			if (missingEntries.count > 0) {
				ensureBackup();
				const result = sqlite.prepare(`
					INSERT INTO user_books (userId, bookId, readingProgress, addedAt, createdAt, updatedAt)
					SELECT b.ownerId, b.id, 0, COALESCE(b.createdAt, CURRENT_TIMESTAMP), COALESCE(b.createdAt, CURRENT_TIMESTAMP), CURRENT_TIMESTAMP
					${missing}
				`).run();
				if (result.changes > 0) {
					console.log(`[db] Added ${result.changes} owned books to their owners' libraries`);
					migrationsMade = true;
				}
			}
		} catch (e) {
			console.error('[db] Failed to add owned books to user_books:', e);
		}
	}

	completeStep('Setting up per-user libraries');

	// ========== Per-user entity notes (2.31.0) ==========
	// Same tables, FK actions and index names as drizzle/0009_user_entity_notes.sql
	for (const [table, fk, entity, uniqueName, fkIndexName] of [
		['user_series_notes', 'seriesId', 'series', 'idx_user_series_notes_user_series', 'idx_user_series_notes_series'],
		['user_author_notes', 'authorId', 'authors', 'idx_user_author_notes_user_author', 'idx_user_author_notes_author'],
		['user_narrator_notes', 'narratorId', 'narrators', 'idx_user_narrator_notes_user_narrator', 'idx_user_narrator_notes_narrator']
	]) {
		safeCreateTable(table, `
			CREATE TABLE ${table} (
				id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
				userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
				${fk} INTEGER NOT NULL REFERENCES ${entity}(id) ON DELETE CASCADE,
				notes TEXT NOT NULL,
				createdAt TEXT NOT NULL,
				updatedAt TEXT NOT NULL
			)
		`);
		// Separate statements: safeCreateTable skips its whole SQL once the table exists
		try {
			sqlite.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${uniqueName} ON ${table}(userId, ${fk})`);
			sqlite.exec(`CREATE INDEX IF NOT EXISTS ${fkIndexName} ON ${table}(${fk})`);
		} catch (e) {
			console.error(`[db] Failed to create ${table} indexes:`, e);
		}
	}

	completeStep('Creating per-user entity notes tables');

	// Then the shared comments become the admin's own notes, once
	try {
		const r = copyEntityCommentsToNotes();
		if (r.skipped === 'no-admin') {
			console.warn('[db] Entity notes copy: no admin user, shared comments left uncopied until one exists');
		} else if (r.skipped === null) {
			const part = (k: keyof EntityNotesCopyReport['copied']) => `${r.copied[k]}/${r.candidates[k]} ${k}`;
			console.log(`[db] Entity notes copy to user ${r.targetUserId}${r.targetUserId === 1 ? '' : ' (lowest-id admin)'}: ${part('series')}, ${part('authors')}, ${part('narrators')} copied (the rest kept an existing note)`);
		}
	} catch (e) {
		console.error('[db] Failed to copy shared entity comments to per-user notes:', e);
	}

	// Once copied, the shared columns are blanked wherever the target's note still holds the text
	try {
		const r = blankEntityComments();
		if (r.skipped === 'no-admin') {
			console.warn('[db] Shared entity comments blank: no admin user, shared comments left in place');
		} else if (Object.values(r.blanked).some((n) => n > 0)) {
			const { blanked: b, kept: k } = r;
			console.log(`[db] blanked shared entity comments: series=${b.series}, authors=${b.authors}, narrators=${b.narrators} (kept as mismatch: ${k.series} series, ${k.authors} authors, ${k.narrators} narrators)`);
		}
	} catch (e) {
		console.error('[db] Failed to blank shared entity comments:', e);
	}

	// ========== Data migrations for V1 compatibility ==========
	updateStatus('Migrating V1 user data...');

	// Mark existing V1 users as email verified (they were created before verification was required)
	// Only update users who have emailVerified=0 and no verification token
	try {
		const result = sqlite.prepare(`
			UPDATE users
			SET emailVerified = 1
			WHERE emailVerified = 0
			  AND (emailVerificationToken IS NULL OR emailVerificationToken = '')
		`).run();
		if (result.changes > 0) {
			console.log(`[db] Marked ${result.changes} existing V1 users as email verified`);
			migrationsMade = true;
		}
	} catch (e) {
		console.error('[db] Failed to update V1 user email verification:', e);
	}

	// Rename "Read" status to "Done" (to avoid confusion with "Read" ebook button)
	// Only updates if the status with key 'READ' still has the old name 'Read'
	try {
		const result = sqlite.prepare(`
			UPDATE statuses
			SET name = 'Done', icon = 'circle-check', updatedAt = datetime('now')
			WHERE key = 'READ' AND name = 'Read'
		`).run();
		if (result.changes > 0) {
			console.log(`[db] Renamed 'Read' status to 'Done'`);
			migrationsMade = true;
		}
	} catch (e) {
		console.error('[db] Failed to rename Read status:', e);
	}

	// Finalize
	updateStatus('Finalizing...');
	completeStep('Finalizing');

	if (migrationsMade) {
		console.log('[db] Schema migrations complete');
	} else {
		console.log('[db] Schema up to date');
	}

	} catch (e) {
		migrationStatus.error = e instanceof Error ? e.message : String(e);
		console.error('[db] Migration failed:', e);
		throw e;
	} finally {
		migrationStatus.inProgress = false;
		migrationStatus.completed = true;
		migrationStatus.endTime = Date.now();
	}
}

// Run migrations on module load
runMigrations();

export const db = drizzle(sqlite, { schema });

// Re-export schema for convenience
export * from './schema';
