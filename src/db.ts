import "./env.js";
import { readFileSync } from "node:fs";
import pg from "pg";
import { PGlite } from "@electric-sql/pglite";

// Postgres (e.g. Neon) when DATABASE_URL is set, in-memory PGlite otherwise.
export type QueryFn = <T = any>(sql: string, args?: unknown[]) => Promise<T[]>;
const isPg = Boolean(process.env.DATABASE_URL);
const client: any = isPg ? new pg.Pool({ connectionString: process.env.DATABASE_URL }) : new PGlite();
export const q: QueryFn = async <T = any>(sql: string, args: unknown[] = []): Promise<T[]> => (await client.query(sql, args)).rows;

export async function tx<T>(fn: (run: QueryFn) => Promise<T>): Promise<T> {
  if (!isPg) {
    return client.transaction(async (t: any) =>
      fn(async <R = any>(sql: string, args: unknown[] = []): Promise<R[]> => (await t.query(sql, args)).rows)
    );
  }
  const conn = await client.connect();
  try {
    await conn.query("begin");
    const out = await fn(async <R = any>(sql: string, args: unknown[] = []): Promise<R[]> => (await conn.query(sql, args)).rows);
    await conn.query("commit");
    return out;
  } catch (e) {
    await conn.query("rollback").catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

const MIGRATIONS: Array<{ version: number; sql: string[] }> = [
  {
    version: 1,
    sql: [
      `alter table users add column if not exists email text`,
      `alter table users add column if not exists password_hash text`,
      `alter table users add column if not exists address text not null default ''`,
      `create unique index if not exists users_email_idx on users (lower(email)) where email is not null`,
      `create table if not exists sessions(id uuid primary key, user_id uuid not null references users(id), token_hash text unique not null, csrf_token text not null, expires_at float8 not null, created_at float8 not null)`,
      `create table if not exists mcp_tokens(id uuid primary key, user_id uuid not null references users(id), token_hash text unique not null, label text not null default 'default', created_at float8 not null, revoked_at float8)`,
      `insert into mcp_tokens(id, user_id, token_hash, label, created_at)
       select gen_random_uuid(), id, token_hash, 'eval', extract(epoch from now()) * 1000
       from users where token_hash is not null
       on conflict (token_hash) do nothing`,
    ],
  },
  {
    version: 2,
    sql: [
      `alter table previews add column if not exists exclude_allergens text[] not null default '{}'`,
      `create table if not exists cart_exclusions(user_id uuid primary key references users(id), allergens text[] not null default '{}')`,
    ],
  },
  {
    version: 3,
    sql: [
      `create table if not exists conversations(
        id uuid primary key,
        user_id uuid not null references users(id),
        constraints jsonb not null default '{}'::jsonb,
        pending_preview jsonb,
        created_at float8 not null,
        updated_at float8 not null
      )`,
      `create table if not exists messages(
        id uuid primary key,
        conversation_id uuid not null references conversations(id),
        role text not null,
        content text not null,
        trace jsonb,
        created_at float8 not null
      )`,
    ],
  },
  {
    version: 4,
    sql: [
      `alter table messages add column if not exists seq bigserial`,
    ],
  },
];

export async function migrate() {
  await q(`create table if not exists schema_migrations(version int primary key, applied_at float8 not null)`);
  const applied = new Set((await q<{ version: number }>("select version from schema_migrations")).map((r) => r.version));
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    await tx(async (run) => {
      for (const stmt of m.sql) await run(stmt);
      await run("insert into schema_migrations(version, applied_at) values($1, $2)", [m.version, Date.now()]);
    });
  }
}

export async function init() {
  for (const t of [
    `restaurants(id text primary key, name text, city text, cuisine text, lat float8, lng float8, rating float8, open_hours text, is_open boolean)`,
    `dishes(id text primary key, restaurant_id text references restaurants, name text, veg_type text, jain_friendly boolean, spice_level int, allergens text[], price int, prep_minutes int, rating float8)`,
    `users(id uuid primary key, token_hash text unique, diet text, allergens text[], city text, budget int, lat float8, lng float8)`,
    `cart_items(user_id uuid references users, dish_id text references dishes, qty int check (qty > 0), primary key(user_id, dish_id))`,
    `previews(id uuid primary key, user_id uuid references users, cart_hash text, total int, expires_at float8, used boolean default false)`,
    `orders(id uuid primary key, user_id uuid references users, restaurant_id text references restaurants, items jsonb, total int, created_at float8, cancelled boolean default false)`,
  ]) await q(`create table if not exists ${t}`);
  await migrate();
  for (const table of ["restaurants", "dishes"]) {
    const json = readFileSync(new URL(`../data/${table}.json`, import.meta.url), "utf8");
    await q(`insert into ${table} select * from jsonb_populate_recordset(null::${table}, $1::jsonb) on conflict do nothing`, [json]);
  }
}
