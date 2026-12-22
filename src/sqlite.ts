import {
	BaseCollection,
	parseWhere,
	resolvePath,
	UniqueViolationError
} from '@pacha-cms/core/collections';
import type {
	AnyField,
	CollectionFactory,
	CollectionOptions,
	EntitySchema,
	FieldKind,
	Infer,
	Query,
	Scalar
} from '@pacha-cms/core/collections';

/** The slice of a synchronous SQLite driver we need. `node:sqlite` and `better-sqlite3` both fit. */
export interface SqliteDatabase {
	exec(sql: string): unknown;
	prepare(sql: string): {
		run(...params: any[]): { changes?: number | bigint } | unknown; // eslint-disable-line @typescript-eslint/no-explicit-any
		get(...params: any[]): any; // eslint-disable-line @typescript-eslint/no-explicit-any
		all(...params: any[]): any[]; // eslint-disable-line @typescript-eslint/no-explicit-any
	};
}

const SQL_TYPE: Record<FieldKind, string> = {
	text: 'TEXT',
	integer: 'INTEGER',
	real: 'REAL',
	boolean: 'INTEGER',
	datetime: 'TEXT',
	json: 'TEXT'
};
/** What SQLite stores for a value: a boolean as 0/1, a date as ISO 8601 text (which sorts and compares correctly). */
const toParam = (value: Scalar) =>
	value instanceof Date
		? value.toISOString()
		: typeof value === 'boolean'
			? value
				? 1
				: 0
			: value;
const quote = (name: string) => `"${name}"`; // names are checked to be plain identifiers by the schema

/**
 * A real table: one column per schema field (names as declared), `json` fields in a TEXT column holding JSON.
 * Declared fields missing from an existing table are added (`ALTER TABLE … ADD COLUMN`); nothing is ever dropped or retyped.
 */
export class SqliteCollection<T extends { id: string }> extends BaseCollection<T> {
	readonly #db: SqliteDatabase;
	readonly #table: string;
	readonly #fields: Array<[string, AnyField]>;

	constructor(db: SqliteDatabase, name: string, options: CollectionOptions & { prefix?: string }) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Invalid collection name: ${name}`);
		const table = `${options.prefix ?? 'pacha_'}${name}`;
		super(table, options.schema, undefined, options.key);
		this.#db = db;
		this.#table = table;
		// The columns are the stored schema's fields: the key is called what the host said (`id` unless it chose another name).
		this.#fields = Object.entries(this.schema as Record<string, AnyField>);

		const columns = this.#fields.map(([key, field]) =>
			key === this.keyField
				? `${quote(key)} TEXT PRIMARY KEY`
				: `${quote(key)} ${SQL_TYPE[field.kind]}${field.isOptional || field.isNullable ? '' : ' NOT NULL'}`
		);
		db.exec(`CREATE TABLE IF NOT EXISTS ${this.#table} (${columns.join(', ')})`);
		const existing = new Set(
			(db.prepare(`PRAGMA table_info(${this.#table})`).all() as Array<{ name: string }>).map(
				(column) => column.name
			)
		);
		for (const [key, field] of this.#fields) {
			// SQLite cannot add a NOT NULL column without a default; the schema check on writes still requires the value.
			if (!existing.has(key))
				db.exec(`ALTER TABLE ${this.#table} ADD COLUMN ${quote(key)} ${SQL_TYPE[field.kind]}`);
		}
		// SQL NULLs never clash in a unique index, which is exactly the rule pacha states for unique indexes.
		for (const { fields, unique } of this.storedIndexes(options)) {
			const indexName = `${this.#table}_${fields.join('_').replaceAll('.', '_')}${unique ? '_unique' : ''}`;
			db.exec(
				`CREATE ${unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${indexName} ON ${this.#table} (${fields.map((field) => this.#expr(field)).join(', ')})`
			);
		}
	}

	/** Escape hatch: the driver and the table, to run SQL pacha does not model. The columns are the schema's fields (the key's column is called what the host chose, `id` by default). */
	get native() {
		return { db: this.#db, table: this.#table };
	}

	/**
	 * Escape hatch: entities selected by your own SQL condition over the table's columns, e.g.
	 * `findNative("views > ? AND published = 1", [1000], { orderBy: 'views DESC', limit: 10 })`.
	 * Always pass values as `params`; never build `condition` from user input.
	 */
	async findNative(
		condition: string,
		params: unknown[] = [],
		options: { orderBy?: string; limit?: number } = {}
	) {
		let statement = `SELECT * FROM ${this.#table} WHERE ${condition}`;
		if (options.orderBy) statement += ` ORDER BY ${options.orderBy}`;
		if (options.limit !== undefined)
			statement += ` LIMIT ${Math.max(0, Math.floor(options.limit))}`;
		return this.#db
			.prepare(statement)
			.all(...params)
			.map((row) => this.fromStored(this.#toEntity(row)));
	}

	protected async doGet(id: string) {
		const row = this.#db
			.prepare(`SELECT * FROM ${this.#table} WHERE ${quote(this.keyField)} = ?`)
			.get(id);
		return row ? this.#toEntity(row) : null;
	}
	protected async doPut(entity: T) {
		const keys = this.#fields.map(([key]) => key).filter((key) => key !== this.keyField);
		const update = keys.map((key) => `${quote(key)} = excluded.${quote(key)}`).join(', ');
		// An upsert on the id, not INSERT OR REPLACE: that one would silently delete a different row holding the same unique value.
		this.#write(
			`INSERT INTO ${this.#table} (${this.#columnList()}) VALUES (${this.#fields.map(() => '?').join(', ')})${update ? ` ON CONFLICT(${quote(this.keyField)}) DO UPDATE SET ${update}` : ` ON CONFLICT(${quote(this.keyField)}) DO NOTHING`}`,
			entity
		);
	}
	protected async doInsert(entity: T) {
		this.#write(
			`INSERT INTO ${this.#table} (${this.#columnList()}) VALUES (${this.#fields.map(() => '?').join(', ')})`,
			entity
		);
	}
	protected async doRemove(id: string) {
		const result = this.#db
			.prepare(`DELETE FROM ${this.#table} WHERE ${quote(this.keyField)} = ?`)
			.run(id) as { changes?: number | bigint };
		return Number(result.changes ?? 0) > 0;
	}
	protected async doFind(query: Query) {
		const { sql, params } = this.#where(query.where);
		let statement = `SELECT * FROM ${this.#table}${sql}`;
		if (query.orderBy)
			statement += ` ORDER BY ${this.#expr(query.orderBy.field)} ${query.orderBy.direction === 'desc' ? 'DESC' : 'ASC'}`;
		if (query.limit !== undefined) statement += ` LIMIT ${Math.max(0, Math.floor(query.limit))}`;
		return this.#db
			.prepare(statement)
			.all(...params)
			.map((row) => this.#toEntity(row));
	}
	protected async doCount(where?: Query['where']) {
		const { sql, params } = this.#where(where);
		return Number(
			this.#db.prepare(`SELECT COUNT(*) AS n FROM ${this.#table}${sql}`).get(...params).n
		);
	}

	#columnList() {
		return this.#fields.map(([key]) => quote(key)).join(', ');
	}
	/** A schema-checked SQL expression for a field path: the column, or `json_extract` into a json column. */
	#expr(path: string) {
		const { root, inside } = resolvePath(this.schema, path, this.name);
		return inside.length ? `json_extract(${quote(root)}, '$.${inside.join('.')}')` : quote(root);
	}
	#where(where: Query['where']) {
		const parts: string[] = [];
		const params: unknown[] = [];
		for (const clause of parseWhere(this.schema, where, this.name)) {
			const expr = this.#expr(clause.path);
			if ('equals' in clause) {
				if (clause.equals === null) parts.push(`${expr} IS NULL`);
				else {
					parts.push(`${expr} = ?`);
					params.push(toParam(clause.equals));
				}
				continue;
			}
			const { lt, lte, gt, gte, in: list } = clause.range;
			for (const [operand, symbol] of [
				[lt, '<'],
				[lte, '<='],
				[gt, '>'],
				[gte, '>=']
			] as const) {
				if (operand === undefined) continue;
				parts.push(`${expr} ${symbol} ?`);
				params.push(toParam(operand));
				// Inside a json field the stored type is not declared, and SQLite orders numbers before text: compare like with like.
				if (clause.ref.inside.length)
					parts.push(
						typeof operand === 'number'
							? `typeof(${expr}) IN ('integer', 'real')`
							: `typeof(${expr}) = 'text'`
					);
			}
			if (list !== undefined) {
				parts.push(list.length ? `${expr} IN (${list.map(() => '?').join(', ')})` : '0');
				params.push(...list.map(toParam));
			}
		}
		return { sql: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', params };
	}
	#write(sql: string, entity: T) {
		const record = entity as Record<string, unknown>;
		const params = this.#fields.map(([key, field]) => {
			const value = record[key];
			if (value === undefined || value === null) return null;
			if (field.kind === 'boolean') return value ? 1 : 0;
			if (field.kind === 'datetime') return (value as Date).toISOString();
			if (field.kind === 'json') return JSON.stringify(value);
			return value;
		});
		try {
			this.#db.prepare(sql).run(...params);
		} catch (error) {
			if (
				/UNIQUE constraint failed|PRIMARY KEY/i.test(String((error as Error)?.message)) ||
				String((error as { code?: string }).code).startsWith('SQLITE_CONSTRAINT')
			) {
				throw new UniqueViolationError(this.#table);
			}
			throw error;
		}
	}
	#toEntity(row: Record<string, unknown>): T {
		const entity: Record<string, unknown> = {};
		for (const [key, field] of this.#fields) {
			const raw = row[key];
			if (raw === null || raw === undefined) {
				if (field.isNullable) entity[key] = null;
				continue;
			}
			entity[key] =
				field.kind === 'boolean'
					? Boolean(raw)
					: field.kind === 'json'
						? JSON.parse(String(raw))
						: field.kind === 'datetime'
							? new Date(String(raw))
							: field.kind === 'integer' || field.kind === 'real'
								? Number(raw)
								: raw;
		}
		return entity as T;
	}
}

export function sqliteCollections(
	db: SqliteDatabase,
	options: { prefix?: string } = {}
): CollectionFactory {
	return <S extends EntitySchema>(name: string, collectionOptions: CollectionOptions<S>) =>
		new SqliteCollection<Infer<S>>(db, name, { ...options, ...collectionOptions });
}
