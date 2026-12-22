# @pacha-cms/adapter-sqlite

[![npm](https://img.shields.io/npm/v/@pacha-cms/adapter-sqlite?label=npm&logo=npm&logoColor=white)](https://www.npmjs.com/package/@pacha-cms/adapter-sqlite)
[![GitHub release (latest by date)](https://img.shields.io/github/v/release/EzequielPuerta/pacha-adapter-sqlite?label=Latest%20Release&display_name=tag&logo=github&logoColor=white)](https://github.com/EzequielPuerta/pacha-adapter-sqlite/releases/latest)
![GitHub License](https://img.shields.io/github/license/EzequielPuerta/pacha-adapter-sqlite?label=License&logo=github&logoColor=white)
[![CI](https://img.shields.io/github/actions/workflow/status/EzequielPuerta/pacha-adapter-sqlite/ci.yml?branch=main&label=CI&logo=githubactions&logoColor=white)](https://github.com/EzequielPuerta/pacha-adapter-sqlite/actions/workflows/ci.yml)
[![CodeQL](https://img.shields.io/github/actions/workflow/status/EzequielPuerta/pacha-adapter-sqlite/codeql.yml?branch=main&label=CodeQL&logo=github&logoColor=white)](https://github.com/EzequielPuerta/pacha-adapter-sqlite/actions/workflows/codeql.yml)

SQLite storage for [pacha](https://github.com/EzequielPuerta/pacha): every collection is a **real table**, with one typed column per field of its schema, real indexes and unique constraints. It works with `node:sqlite` (Node 22+) or `better-sqlite3`, and it does not depend on either: you pass the driver in.

## Install

```bash
pnpm add @pacha-cms/core @pacha-cms/adapter-sqlite
```

## Usage

```ts
import { DatabaseSync } from 'node:sqlite';
import { sqliteCollections } from '@pacha-cms/adapter-sqlite';

const db = new DatabaseSync('./data.db');
const collections = sqliteCollections(db);            // optional: { prefix: 'cms_' } (default 'pacha_')

createPacha({ plugins: [khipu, harawi], collections, blobs });   // each plugin asks it for the collections it needs
```

A plugin's collection `posts` becomes the table `pacha_posts`. Its schema decides the columns:

| Schema field | SQL column |
|---|---|
| `text()` | `TEXT` |
| `datetime()` | `TEXT`, ISO 8601 (it sorts and compares correctly); you get a `Date` back |
| `integer()`, `boolean()` | `INTEGER` (booleans are 0 and 1) |
| `real()` | `REAL` |
| `json<T>()` | `TEXT`, holding JSON |

Required fields are `NOT NULL`; `id` is the primary key. Indexes and unique constraints the plugin declares become real `CREATE [UNIQUE] INDEX`.

- **Evolving a schema:** a field declared later is added with `ALTER TABLE … ADD COLUMN`, keeping the rows. Columns are never dropped or retyped: that is a migration you write by hand.
- **Atomic uniqueness:** a duplicate `insert` or `put` throws `UniqueViolationError`, so "one account per email" holds under concurrency.

## A primary key called something else

Entities call the key `id`; if the table you want to use already has it as `codigo` (or anything else), the host says so with `keys` in `createPacha({ keys: { notes: 'codigo' } })`, and the table is created, or opened, with that column as its primary key. Nothing else changes: see [storage](https://github.com/EzequielPuerta/pacha/blob/main/docs/storage.md#choosing-what-the-key-is-called). In `native` and in your own SQL the column has the name you chose.

## Your own SQL

The collection exposes the engine, for what pacha does not model. These are not portable by design:

```ts
import { SqliteCollection } from '@pacha-cms/adapter-sqlite';

const posts = new SqliteCollection<Post>(db, 'posts', { schema: postSchema });

// entities back, from a condition over the real columns
const popular = await posts.findNative('views > ?', [1000], { orderBy: 'views DESC', limit: 10 });

// the driver and the table, for anything else
const { db: driver, table } = posts.native;
driver.prepare(`SELECT author, SUM(views) AS total FROM ${table} GROUP BY author`).all();
```

Always pass values as parameters; never build the condition from user input. See pacha's [storage guide](https://github.com/EzequielPuerta/pacha/blob/main/docs/storage.md#when-you-need-the-engine-itself) for the comparison between `native` and `findNative`.

## Tests

The adapter passes pacha's conformance suite (`@pacha-cms/core/testing`) and then tests what is specific to SQLite: the real columns and indexes it creates, schema evolution, `findNative` and persistence across reopening a file.

```bash
pnpm test
```

## License

MIT © Ezequiel Puerta
