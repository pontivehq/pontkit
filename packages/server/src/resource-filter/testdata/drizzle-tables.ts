// The corpus's tables in Drizzle, one set per database (test-only).
import { json as mysqlJson, mysqlTable, varchar } from "drizzle-orm/mysql-core";
import { pgTable, text as pgText } from "drizzle-orm/pg-core";
import { sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core";
import type { ToDrizzleOptions } from "../drizzle";
import type { CorpusOptions } from "./corpus";

export const pg = {
  docs: pgTable("docs", {
    id: pgText("id").primaryKey(),
    orgId: pgText("org_id"),
    ancestorIds: pgText("ancestor_ids").array(),
    parentId: pgText("parent_id"),
    title: pgText("title"),
  }),
  folders: pgTable("folders", { id: pgText("id").primaryKey(), parentId: pgText("parent_id") }),
};

export const mysql = {
  docs: mysqlTable("docs", {
    id: varchar("id", { length: 64 }).primaryKey(),
    orgId: varchar("org_id", { length: 64 }),
    ancestorIds: mysqlJson("ancestor_ids").$type<string[]>(),
    parentId: varchar("parent_id", { length: 64 }),
    title: varchar("title", { length: 64 }),
  }),
  folders: mysqlTable("folders", { id: varchar("id", { length: 64 }).primaryKey(), parentId: varchar("parent_id", { length: 64 }) }),
};

export const sqlite = {
  docs: sqliteTable("docs", {
    id: sqliteText("id").primaryKey(),
    orgId: sqliteText("org_id"),
    ancestorIds: sqliteText("ancestor_ids", { mode: "json" }).$type<string[]>(),
    parentId: sqliteText("parent_id"),
    title: sqliteText("title"),
  }),
  folders: sqliteTable("folders", { id: sqliteText("id").primaryKey(), parentId: sqliteText("parent_id") }),
};

export type Tables = typeof pg | typeof mysql | typeof sqlite;

export const byDialect: Record<string, Tables> = { postgres: pg, mysql, sqlite };

/** The corpus's options in Drizzle's terms: each column key to the docs table's column. */
export function drizzleOptions(t: Tables, o: CorpusOptions): ToDrizzleOptions<string> {
  const all = { id: t.docs.id, organization: t.docs.orgId, ancestors: t.docs.ancestorIds, parent: t.docs.parentId, title: t.docs.title };
  const columns = Object.fromEntries(Object.keys(o.columns).map((k) => [k, all[k as keyof typeof all]]));
  const out: ToDrizzleOptions<string> = { columns };
  if (o.hierarchy) out.hierarchy = { table: t.folders, id: t.folders.id, parent: t.folders.parentId, type: o.hierarchy.type };
  if (o.actions) out.actions = Object.fromEntries(o.actions);
  return out;
}
