// Prisma clients for the resource filter adapters' database suite
// (src/resource-filter/orms.databases.test.ts), which imports this file
// only when it runs, so the ordinary test run needs no Prisma. Its imports
// resolve here, from this directory's own node_modules.
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient as MysqlClient } from "./generated/mysql/client";
import { PrismaClient as PostgresqlClient } from "./generated/postgresql/client";
import { PrismaClient as SqliteClient } from "./generated/sqlite/client";

/** The part of a generated client the suite uses. */
export interface DocClient {
  doc: { findMany(args: { where: object; select: Record<string, boolean> }): Promise<Record<string, unknown>[]> };
  $disconnect(): Promise<void>;
}

export function postgresql(url: string): DocClient {
  return new PostgresqlClient({ adapter: new PrismaPg({ connectionString: url }) }) as unknown as DocClient;
}

/** MySQL or MariaDB, through Prisma's MariaDB driver adapter. */
export function mysql(url: string): DocClient {
  const u = new URL(url);
  const adapter = new PrismaMariaDb({
    host: u.hostname,
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: u.pathname.slice(1),
    // MySQL 8.4's caching_sha2_password over a connection without TLS.
    allowPublicKeyRetrieval: true,
  });
  return new MysqlClient({ adapter }) as unknown as DocClient;
}

export function sqlite(file: string): DocClient {
  return new SqliteClient({ adapter: new PrismaBetterSqlite3({ url: `file:${file}` }) }) as unknown as DocClient;
}
