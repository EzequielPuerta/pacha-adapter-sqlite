import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
	boolean,
	datetime,
	defineSchema,
	integer,
	json,
	real,
	StorageError,
	text
} from '@pacha-cms/core/collections';
import { collectionConformance } from '@pacha-cms/core/testing';
import { SqliteCollection, sqliteCollections } from '../src/sqlite.js';

collectionConformance('sqlite', (options) => ({
	store: new SqliteCollection(new DatabaseSync(':memory:'), 'items', options)
}));

const schema = defineSchema({
	id: text(),
	n: real({ optional: true }),
	done: boolean({ optional: true }),
	owner: text({ optional: true })
});
type Row = { id: string; n?: number; done?: boolean; owner?: string };

const tableInfo = (db: DatabaseSync, table: string) =>
	db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{
		name: string;
		type: string;
		notnull: number;
		pk: number;
	}>;
const indexesOf = (db: DatabaseSync, table: string) =>
	db.prepare(`PRAGMA index_list(${table})`).all() as unknown as Array<{
		name: string;
		unique: number;
		origin: string;
	}>;

describe('SqliteCollection specifics', () => {
	it('stores a datetime as ISO 8601 text, which sorts and compares correctly, and hands back a Date', async () => {
		const db = new DatabaseSync(':memory:');
		const c = new SqliteCollection<{ id: string; at: Date }>(db, 'events', {
			schema: defineSchema({ id: text(), at: datetime() })
		});
		await c.put({ id: 'a', at: new Date('2026-12-05T10:00:00.123Z') });
		expect(db.prepare('SELECT at FROM pacha_events').get()).toEqual({
			at: '2026-12-05T10:00:00.123Z'
		});
		expect((await c.get('a'))!.at).toEqual(new Date('2026-12-05T10:00:00.123Z'));
		expect(tableInfo(db, 'pacha_events').find((column) => column.name === 'at')?.type).toBe('TEXT');
	});

	it('reports a failing engine as a StorageError with the driver error as cause', async () => {
		const db = new DatabaseSync(':memory:');
		const c = new SqliteCollection<Row>(db, 'items', { schema });
		db.close();
		const error = await c.get('a').catch((e) => e);
		expect(error).toBeInstanceOf(StorageError);
		expect(error.collection).toBe('pacha_items');
		expect(error.cause).toBeInstanceOf(Error);
	});

	it('rejects collection names that could be an injection', () => {
		expect(
			() => new SqliteCollection(new DatabaseSync(':memory:'), 'x; DROP TABLE y', { schema })
		).toThrow(/Invalid collection name/);
	});

	it('builds a real table: one typed column per field, NOT NULL for required ones, id as primary key', () => {
		const db = new DatabaseSync(':memory:');
		new SqliteCollection(db, 'posts', {
			schema: defineSchema({
				id: text(),
				title: text(),
				views: integer(),
				rating: real({ optional: true }),
				published: boolean(),
				createdAt: datetime(),
				config: json<{ a: number }>({ optional: true }),
				note: text({ nullable: true })
			})
		});
		const columns = Object.fromEntries(tableInfo(db, 'pacha_posts').map((c) => [c.name, c]));
		expect(Object.keys(columns)).toEqual([
			'id',
			'title',
			'views',
			'rating',
			'published',
			'createdAt',
			'config',
			'note'
		]);
		expect([
			columns.title.type,
			columns.views.type,
			columns.rating.type,
			columns.published.type,
			columns.createdAt.type,
			columns.config.type
		]).toEqual(['TEXT', 'INTEGER', 'REAL', 'INTEGER', 'TEXT', 'TEXT']);
		expect(columns.id.pk).toBe(1);
		expect([
			columns.title.notnull,
			columns.views.notnull,
			columns.rating.notnull,
			columns.config.notnull,
			columns.note.notnull
		]).toEqual([1, 1, 0, 0, 0]);
	});

	it('stores plain values in plain columns, so any SQL tool reads them', async () => {
		const db = new DatabaseSync(':memory:');
		const posts = new SqliteCollection<{
			id: string;
			title: string;
			views: number;
			published: boolean;
			tags: string[];
		}>(db, 'posts', {
			schema: defineSchema({
				id: text(),
				title: text(),
				views: integer(),
				published: boolean(),
				tags: json<string[]>()
			})
		});
		await posts.put({ id: 'a', title: 'Hello', views: 7, published: true, tags: ['x', 'y'] });
		expect(db.prepare('SELECT * FROM pacha_posts').all()).toEqual([
			{ id: 'a', title: 'Hello', views: 7, published: 1, tags: '["x","y"]' }
		]);
	});

	it('keeps different collections apart, and uses the prefix for the table name', async () => {
		const db = new DatabaseSync(':memory:');
		const a = new SqliteCollection<Row>(db, 'a', { schema, prefix: 'cms_' });
		const b = new SqliteCollection<Row>(db, 'b', { schema, prefix: 'cms_' });
		await a.put({ id: '1' });
		expect(await b.get('1')).toBeNull();
		const tables = db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
			.all() as Array<{ name: string }>;
		expect(tables.map((t) => t.name).sort()).toEqual(['cms_a', 'cms_b']);
	});

	it('creates real database indexes: unique ones are unique, plain ones are not', () => {
		const db = new DatabaseSync(':memory:');
		new SqliteCollection<Row>(db, 'items', {
			schema,
			indexes: [{ fields: ['owner'], unique: true }, { fields: ['n'] }, { fields: ['owner', 'n'] }]
		});
		const created = indexesOf(db, 'pacha_items').filter((i) => i.origin === 'c');
		expect(created.map((i) => [i.name, i.unique]).sort()).toEqual([
			['pacha_items_n', 0],
			['pacha_items_owner_n', 0],
			['pacha_items_owner_unique', 1]
		]);
	});

	it('creating the same collection twice is harmless (table and indexes already exist)', () => {
		const db = new DatabaseSync(':memory:');
		const options = { schema, indexes: [{ fields: ['owner'], unique: true }] };
		expect(() => {
			new SqliteCollection<Row>(db, 'items', options);
			new SqliteCollection<Row>(db, 'items', options);
		}).not.toThrow();
	});

	it('adds fields declared later to an existing table, keeping the rows; never drops or retypes', async () => {
		const db = new DatabaseSync(':memory:');
		const v1 = new SqliteCollection<{ id: string; title: string }>(db, 'posts', {
			schema: defineSchema({ id: text(), title: text() })
		});
		await v1.put({ id: 'a', title: 'old' });
		const v2 = new SqliteCollection<{ id: string; title: string; views?: number }>(db, 'posts', {
			schema: defineSchema({ id: text(), title: text(), views: integer({ optional: true }) })
		});
		expect(await v2.get('a')).toEqual({ id: 'a', title: 'old' });
		await v2.put({ id: 'a', title: 'old', views: 3 });
		expect(await v2.get('a')).toEqual({ id: 'a', title: 'old', views: 3 });
		expect(tableInfo(db, 'pacha_posts').map((c) => c.name)).toEqual(['id', 'title', 'views']);
		// a schema that no longer lists a field leaves the column alone
		const v3 = new SqliteCollection<{ id: string; title: string }>(db, 'posts', {
			schema: defineSchema({ id: text(), title: text() })
		});
		expect(await v3.get('a')).toEqual({ id: 'a', title: 'old' });
		expect(tableInfo(db, 'pacha_posts').map((c) => c.name)).toEqual(['id', 'title', 'views']);
	});

	it('put on an existing id keeps the row and never deletes a different one (no INSERT OR REPLACE)', async () => {
		const c = new SqliteCollection<Row>(new DatabaseSync(':memory:'), 'items', {
			schema,
			indexes: [{ fields: ['owner'], unique: true }]
		});
		await c.put({ id: 'a', owner: 'u1' });
		await c.put({ id: 'b', owner: 'u2' });
		await expect(c.put({ id: 'b', owner: 'u1' })).rejects.toThrow(/Unique constraint/);
		expect(await c.count()).toBe(2);
		expect(await c.get('a')).toEqual({ id: 'a', owner: 'u1' });
	});

	it('findNative runs plain SQL over the real columns, with parameters, and returns entities', async () => {
		const c = new SqliteCollection<Row>(new DatabaseSync(':memory:'), 'items', { schema });
		for (const n of [1, 5, 9]) await c.put({ id: String(n), n, done: n > 3 });
		const found = await c.findNative('n > ? AND done = 1', [3], { orderBy: 'n DESC', limit: 1 });
		expect(found).toEqual([{ id: '9', n: 9, done: true }]);
	});

	it('native exposes the driver and the table, whose columns are the schema fields', async () => {
		const db = new DatabaseSync(':memory:');
		const c = new SqliteCollection<Row>(db, 'items', { schema });
		await c.put({ id: 'a', n: 2 });
		expect(c.native.db).toBe(db);
		expect(c.native.table).toBe('pacha_items');
		const total = c.native.db.prepare(`SELECT SUM(n) AS total FROM ${c.native.table}`).get() as {
			total: number;
		};
		expect(total.total).toBe(2);
	});

	it('the factory merges the per-collection options with the factory ones', async () => {
		const db = new DatabaseSync(':memory:');
		const collections = sqliteCollections(db, { prefix: 'x_' });
		const c = collections('items', { schema, indexes: [{ fields: ['owner'], unique: true }] });
		await c.put({ id: 'a', owner: 'u' });
		await expect(c.put({ id: 'b', owner: 'u' })).rejects.toThrow(/Unique constraint/);
		expect(indexesOf(db, 'x_items').some((i) => i.unique === 1)).toBe(true);
	});

	it('data and indexes survive reopening a file database', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'pacha-adapter-sqlite-'));
		const file = join(dir, 'db.sqlite');
		const options = { schema, indexes: [{ fields: ['owner'], unique: true }] };
		const first = new DatabaseSync(file);
		await new SqliteCollection<Row>(first, 'items', options).put({ id: 'a', owner: 'u' });
		first.close();
		const second = new DatabaseSync(file);
		const again = new SqliteCollection<Row>(second, 'items', options);
		expect(await again.get('a')).toEqual({ id: 'a', owner: 'u' });
		await expect(again.put({ id: 'b', owner: 'u' })).rejects.toThrow(/Unique constraint/);
		second.close();
		await rm(dir, { recursive: true, force: true });
	});
});

describe('a key the database calls something else', () => {
	const legacy = defineSchema({ id: text(), title: text() });

	it('builds the table with the primary key under that name, and no `id` column', async () => {
		const db = new DatabaseSync(':memory:');
		const c = new SqliteCollection<{ id: string; title: string }>(db, 'notes', {
			schema: legacy,
			key: 'codigo'
		});
		await c.put({ id: 'a', title: 'A' });
		const info = tableInfo(db, 'pacha_notes');
		expect(info.map((column) => column.name)).toEqual(['codigo', 'title']);
		expect(info.find((column) => column.name === 'codigo')?.pk).toBe(1);
		expect(db.prepare('SELECT codigo, title FROM pacha_notes').get()).toEqual({
			codigo: 'a',
			title: 'A'
		});
	});

	it('opens a table somebody else made, whose key already has that name', async () => {
		const db = new DatabaseSync(':memory:');
		db.exec(
			"CREATE TABLE pacha_notes (codigo TEXT PRIMARY KEY, title TEXT NOT NULL); INSERT INTO pacha_notes VALUES ('x1', 'viejo')"
		);
		const c = new SqliteCollection<{ id: string; title: string }>(db, 'notes', {
			schema: legacy,
			key: 'codigo'
		});
		expect(await c.get('x1')).toEqual({ id: 'x1', title: 'viejo' });
		await c.put({ id: 'x1', title: 'nuevo' });
		expect(db.prepare('SELECT * FROM pacha_notes').all()).toEqual([
			{ codigo: 'x1', title: 'nuevo' }
		]);
	});

	it('hands entities back with `id` from its escape hatch too', async () => {
		const c = new SqliteCollection<{ id: string; title: string }>(
			new DatabaseSync(':memory:'),
			'notes',
			{ schema: legacy, key: 'codigo' }
		);
		await c.put({ id: 'a', title: 'A' });
		expect(await c.findNative('title = ?', ['A'])).toEqual([{ id: 'a', title: 'A' }]);
	});

	it('is chosen by the host through the factory options of createPacha, never by the plugin', async () => {
		const { renameCollections } = await import('@pacha-cms/core');
		const db = new DatabaseSync(':memory:');
		const collections = renameCollections(sqliteCollections(db), undefined, { notes: 'codigo' });
		const notes = collections('notes', { schema: legacy });
		await notes.put({ id: 'a', title: 'A' });
		expect(db.prepare('SELECT codigo FROM pacha_notes').get()).toEqual({ codigo: 'a' });
	});
});
