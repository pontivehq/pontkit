// The corpus's tables as TypeORM entity schemas, for 0.3 and 1.x alike (test-only).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { ToTypeOrmOptions } from "../typeorm";
import type { CorpusOptions } from "./corpus";

type Dialect = "postgres" | "mysql" | "sqlite";

/** The parts of TypeORM's module the tests use, so 0.3's and 1.x's both fit. */
export interface TypeOrmModule {
  EntitySchema: new (options: object) => unknown;
  DataSource: new (options: object) => TypeOrmDataSource;
}

export interface TypeOrmDataSource {
  options: { type: string };
  initialize(): Promise<unknown>;
  destroy(): Promise<void>;
  query(sql: string, parameters?: unknown[]): Promise<unknown>;
  getRepository(target: unknown): { createQueryBuilder(alias: string): TypeOrmQueryBuilder };
  driver: unknown;
}

export interface TypeOrmQueryBuilder {
  select(selection: string, alias?: string): TypeOrmQueryBuilder;
  addSelect(selection: string, alias?: string): TypeOrmQueryBuilder;
  where(where: string, parameters?: Record<string, unknown>): TypeOrmQueryBuilder;
  andWhere(where: string, parameters?: Record<string, unknown>): TypeOrmQueryBuilder;
  getRawMany(): Promise<Record<string, unknown>[]>;
  getQueryAndParameters(): [string, unknown[]];
}

export function entities(T: TypeOrmModule, dialect: Dialect): { Doc: unknown; Folder: unknown } {
  const ancestors =
    dialect === "postgres" ? { type: "text", array: true } : dialect === "mysql" ? { type: "json" } : { type: "simple-json" };
  const Doc = new T.EntitySchema({
    name: "Doc",
    tableName: "docs",
    columns: {
      id: { type: "varchar", primary: true },
      orgId: { type: "varchar", name: "org_id", nullable: true },
      ancestorIds: { ...ancestors, name: "ancestor_ids", nullable: true },
      parentId: { type: "varchar", name: "parent_id", nullable: true },
      title: { type: "varchar", nullable: true },
    },
  });
  const Folder = new T.EntitySchema({
    name: "Folder",
    tableName: "folders",
    columns: { id: { type: "varchar", primary: true }, parentId: { type: "varchar", name: "parent_id", nullable: true } },
  });
  return { Doc, Folder };
}

const PROPERTIES = { id: "id", organization: "orgId", ancestors: "ancestorIds", parent: "parentId", title: "title" } as const;

/** The corpus's options in TypeORM's terms: each column key as the query builder's `d.property`. */
export function typeOrmOptions(dataSource: { options: { type: string } }, o: CorpusOptions): ToTypeOrmOptions<string> {
  const columns = Object.fromEntries(Object.keys(o.columns).map((k) => [k, `d.${PROPERTIES[k as keyof typeof PROPERTIES]}`]));
  const out: ToTypeOrmOptions<string> = { dataSource: dataSource as ToTypeOrmOptions["dataSource"], columns };
  if (o.hierarchy) out.hierarchy = o.hierarchy;
  if (o.actions) out.actions = Object.fromEntries(o.actions);
  return out;
}

/** The installed version of a package whose exports leave out its package.json (typeorm, typeorm-0.3). */
export function installedVersion(name: string): string {
  const require = createRequire(import.meta.url);
  return (JSON.parse(readFileSync(join(dirname(require.resolve(name)), "package.json"), "utf8")) as { version: string }).version;
}
