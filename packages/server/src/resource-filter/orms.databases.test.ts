// The resource filter corpus through every ORM adapter on real databases
// (pontive-spec 60 D13, step 2): Drizzle, TypeORM 1.x and 0.3.x and Prisma
// on Postgres 16 and MySQL 8.4 (and MariaDB, when MARIADB_URL names one),
// and Prisma on SQLite, where a filter needing ancestors is refused. Each
// case must admit the expected rows, with every flag true or false.
//
// It runs only with RESOURCE_FILTERS=1, POSTGRES_URL and MYSQL_URL (the
// resource-filter-orms workflow starts both as services), and Prisma's
// clients generated in test/prisma (`npm ci && npm run generate` there).
// MySQL's id, organization and parent columns are utf8mb4_bin, as the
// README asks: the default collation ignores case and accents.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { and, isNull } from "drizzle-orm";
import { drizzle as drizzleMysql } from "drizzle-orm/mysql2";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import mysql from "mysql2/promise";
import pg from "pg";
import * as typeorm1 from "typeorm";
import * as typeorm03 from "typeorm-0.3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toDrizzle } from "./drizzle";
import { ResourceFilterError } from "./errors";
import { ResourceFilter } from "./filter";
import { toPrisma, type PrismaProvider } from "./prisma";
import { corpus, expected, flagAliases, json, outcome, seedSqlite, type CorpusCase } from "./testdata/corpus";
import { drizzleOptions, mysql as mysqlTables, pg as pgTables } from "./testdata/drizzle-tables";
import { entities, installedVersion, typeOrmOptions, type TypeOrmDataSource, type TypeOrmModule } from "./testdata/typeorm-entities";
import { toTypeOrm } from "./typeorm";

const enabled = process.env.RESOURCE_FILTERS === "1";
const PRISMA_DIR = new URL("../../test/prisma/", import.meta.url);

interface DocClient {
  doc: { findMany(args: { where: object; select: Record<string, boolean> }): Promise<Record<string, unknown>[]> };
  $disconnect(): Promise<void>;
}

interface PrismaClients {
  postgresql(url: string): DocClient;
  mysql(url: string): DocClient;
  sqlite(file: string): DocClient;
}

interface Target {
  name: string;
  url: string;
  dialect: "postgres" | "mysql";
  typeorm: "postgres" | "mysql" | "mariadb";
  prisma: PrismaProvider;
}

const targets: Target[] = [
  { name: "Postgres", url: process.env.POSTGRES_URL ?? "", dialect: "postgres", typeorm: "postgres", prisma: "postgresql" },
  { name: "MySQL", url: process.env.MYSQL_URL ?? "", dialect: "mysql", typeorm: "mysql", prisma: "mysql" },
  { name: "MariaDB", url: process.env.MARIADB_URL ?? "", dialect: "mysql", typeorm: "mariadb", prisma: "mysql" },
];

/** A test database's certificate is its own. */
const TLS = { rejectUnauthorized: false };

/** Creates the case's tables (no primary key: the default-collation check stores ids that differ only by case) and inserts its rows. */
interface Seeder {
  seed(c: CorpusCase, collation?: "binary" | "default"): Promise<void>;
  close(): Promise<void>;
}

async function seeder(t: Target): Promise<Seeder> {
  if (t.dialect === "postgres") {
    const client = new pg.Client({ connectionString: t.url });
    await client.connect();
    return {
      async seed(c) {
        await client.query("DROP TABLE IF EXISTS docs, folders");
        await client.query("CREATE TABLE docs (id text, org_id text, ancestor_ids text[], parent_id text, title text)");
        await client.query("CREATE TABLE folders (id text, parent_id text)");
        for (const r of c.rows) {
          await client.query("INSERT INTO docs (id, org_id, ancestor_ids, parent_id) VALUES ($1, $2, $3, $4)", [r.id, r.organization, r.ancestors, r.parent]);
        }
        for (const f of c.folders ?? []) await client.query("INSERT INTO folders VALUES ($1, $2)", [f.id, f.parent]);
      },
      close: () => client.end(),
    };
  }
  const conn = await mysql.createConnection({ uri: t.url, ssl: TLS });
  return {
    async seed(c, collation = "binary") {
      const id = collation === "binary" ? "VARCHAR(64) COLLATE utf8mb4_bin" : "VARCHAR(64)";
      await conn.query("DROP TABLE IF EXISTS docs, folders");
      await conn.query(`CREATE TABLE docs (id ${id}, org_id ${id}, ancestor_ids JSON, parent_id ${id}, title VARCHAR(64))`);
      await conn.query(`CREATE TABLE folders (id ${id}, parent_id ${id})`);
      for (const r of c.rows) {
        await conn.execute("INSERT INTO docs (id, org_id, ancestor_ids, parent_id) VALUES (?, ?, ?, ?)", [r.id, r.organization, json(r.ancestors), r.parent]);
      }
      for (const f of c.folders ?? []) await conn.execute("INSERT INTO folders VALUES (?, ?)", [f.id, f.parent]);
    },
    close: () => conn.end(),
  };
}

async function prismaClients(): Promise<PrismaClients> {
  try {
    return (await import(/* @vite-ignore */ new URL("clients.ts", PRISMA_DIR).href)) as PrismaClients;
  } catch (err) {
    throw new Error(`Prisma's clients are not generated: npm ci && npm run generate in ${PRISMA_DIR.pathname} (${String(err)})`);
  }
}

/** Rows read with Prisma, the caller's own condition beside the filter's, and their flags. */
async function prismaRows(client: DocClient, c: CorpusCase, provider: PrismaProvider): Promise<Record<string, unknown>[]> {
  const fields = { id: "id", organization: "orgId", ancestors: "ancestorIds" } as const;
  const columns = Object.fromEntries(Object.keys(c.options.columns).map((k) => [k, fields[k as keyof typeof fields]]));
  const access = toPrisma(ResourceFilter.from(c.answer), {
    provider,
    columns,
    actions: c.options.actions ? Object.fromEntries(c.options.actions) : undefined,
  });
  // Inside an AND, as an app writes it: where Prisma drops `{ OR: [] }`.
  const rows = await client.doc.findMany({
    where: { AND: [{ title: null }, access.where] },
    select: { id: true, orgId: true, ancestorIds: true },
  });
  return rows.map((row) => {
    const flags = access.flags(row);
    for (const value of Object.values(flags)) expect(typeof value).toBe("boolean");
    return { ...row, ...flags };
  });
}

function refused(attempt: () => unknown, code: string): void {
  let error: unknown;
  try {
    attempt();
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(ResourceFilterError);
  expect((error as ResourceFilterError).code).toBe(code);
}

const TYPEORMS: [string, TypeOrmModule][] = [
  [`TypeORM ${installedVersion("typeorm")}`, typeorm1 as unknown as TypeOrmModule],
  [`TypeORM ${installedVersion("typeorm-0.3")}`, typeorm03 as unknown as TypeOrmModule],
];

describe.skipIf(!enabled)("resource filter ORM adapters on real databases", { timeout: 30_000 }, () => {
  if (enabled && (!process.env.POSTGRES_URL || !process.env.MYSQL_URL)) {
    throw new Error("RESOURCE_FILTERS=1 needs POSTGRES_URL and MYSQL_URL");
  }

  for (const t of targets.filter((x) => x.url !== "")) {
    describe(t.name, () => {
      let db: Seeder;
      let pool: pg.Pool | mysql.Pool;
      let prisma: DocClient;
      const sources: TypeOrmDataSource[] = [];
      const tables = t.dialect === "postgres" ? pgTables : mysqlTables;

      beforeAll(async () => {
        db = await seeder(t);
        pool = t.dialect === "postgres" ? new pg.Pool({ connectionString: t.url }) : mysql.createPool({ uri: t.url, ssl: TLS });
        const clients = await prismaClients();
        prisma = t.prisma === "postgresql" ? clients.postgresql(t.url) : clients.mysql(t.url);
        for (const [, T] of TYPEORMS) {
          const { Doc, Folder } = entities(T, t.dialect);
          const options = t.dialect === "postgres" ? { url: t.url } : { url: t.url, ssl: TLS };
          const ds = new T.DataSource({ type: t.typeorm, ...options, entities: [Doc, Folder], synchronize: false });
          await ds.initialize();
          sources.push(ds);
        }
      });

      afterAll(async () => {
        for (const ds of sources) await ds.destroy();
        await prisma?.$disconnect();
        await pool?.end();
        await db?.close();
      });

      for (const c of corpus.cases) {
        describe(c.name, () => {
          beforeAll(async () => {
            await db.seed(c);
          });

          it("Drizzle", async () => {
            const orm = t.dialect === "postgres" ? drizzlePg(pool as pg.Pool) : drizzleMysql(pool as mysql.Pool);
            const access = toDrizzle(ResourceFilter.from(c.answer), drizzleOptions(tables, c.options));
            const docs = tables.docs as typeof pgTables.docs;
            const rows = (await (orm as ReturnType<typeof drizzlePg>)
              .select({ id: docs.id, ...access.select })
              .from(docs)
              .where(and(isNull(docs.title), access.where))) as Record<string, unknown>[];
            for (const row of rows) for (const f of flagAliases(c)) expect(typeof row[f], `${String(row.id)}'s ${f}`).toBe("boolean");
            expect(outcome(rows, flagAliases(c))).toEqual(expected(c));
          });

          TYPEORMS.forEach(([label], i) => {
            it(label, async () => {
              const ds = sources[i];
              const access = toTypeOrm(ResourceFilter.from(c.answer), typeOrmOptions(ds, c.options));
              const qb = ds
                .getRepository("Doc")
                .createQueryBuilder("d")
                .select("d.id", "id")
                .where("d.title IS NULL")
                .andWhere(access.where, access.parameters);
              for (const [alias, expression] of Object.entries(access.select)) qb.addSelect(expression, alias);
              expect(outcome(await qb.getRawMany(), flagAliases(c))).toEqual(expected(c));
            });
          });

          it("Prisma", async () => {
            if (c.options.hierarchy) {
              refused(() => toPrisma(ResourceFilter.from(c.answer), { provider: t.prisma, columns: { id: "id" }, hierarchy: c.options.hierarchy } as never), "invalid_option");
              return;
            }
            expect(outcome(await prismaRows(prisma, c, t.prisma), flagAliases(c))).toEqual(expected(c));
          });
        });
      }

      if (t.dialect === "mysql") {
        it("over-admits on the default collation, which is why the README asks for utf8mb4_bin", async () => {
          const c = corpus.cases.find((x) => x.name === "ids are compared as stored")!;
          await db.seed(c, "default");
          const orm = drizzleMysql(pool as mysql.Pool);
          const access = toDrizzle(ResourceFilter.from(c.answer), drizzleOptions(mysqlTables, c.options));
          const rows = await orm.select({ id: mysqlTables.docs.id }).from(mysqlTables.docs).where(access.where);
          const admitted = rows.map((r) => r.id).sort();
          expect(admitted).not.toEqual(c.expect.admitted);
          expect(admitted).toEqual(expect.arrayContaining(c.expect.admitted));
        });
      }
    });
  }

  describe("SQLite (Prisma)", () => {
    const dir = mkdtempSync(join(tmpdir(), "pontive-prisma-sqlite-"));
    const file = join(dir, "corpus.db");
    let prisma: DocClient;

    beforeAll(async () => {
      const conn = new Database(file);
      seedSqlite(conn, corpus.cases[0]);
      conn.close();
      prisma = (await prismaClients()).sqlite(file);
    });

    afterAll(async () => {
      await prisma?.$disconnect();
      rmSync(dir, { recursive: true, force: true });
    });

    for (const c of corpus.cases) {
      it(c.name, async () => {
        const filter = ResourceFilter.from(c.answer);
        if (c.options.hierarchy) {
          refused(() => toPrisma(filter, { provider: "sqlite", columns: { id: "id" }, hierarchy: c.options.hierarchy } as never), "invalid_option");
          return;
        }
        if (filter.kind === "conditional" && filter.conditions.subtrees.length > 0) {
          refused(() => toPrisma(filter, { provider: "sqlite", columns: { id: "id", organization: "orgId", ancestors: "ancestorIds" } }), "invalid_option");
          return;
        }
        const conn = new Database(file);
        try {
          seedSqlite(conn, c);
        } finally {
          conn.close();
        }
        expect(outcome(await prismaRows(prisma, c, "sqlite"), flagAliases(c))).toEqual(expected(c));
      });
    }
  });
});
