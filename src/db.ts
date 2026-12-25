import "./env.js";
import { readFileSync } from "node:fs";
import pg from "pg";
import { PGlite } from "@electric-sql/pglite";

// Postgres (e.g. Neon) when DATABASE_URL is set, in-memory PGlite otherwise.
const client: any = process.env.DATABASE_URL ? new pg.Pool({ connectionString: process.env.DATABASE_URL }) : new PGlite();
export const q = async <T = any>(sql: string, args: unknown[] = []): Promise<T[]> => (await client.query(sql, args)).rows;

export async function init() {
  for (const t of [
    `restaurants(id text primary key, name text, city text, cuisine text, lat float8, lng float8, rating float8, open_hours text, is_open boolean)`,
    `dishes(id text primary key, restaurant_id text references restaurants, name text, veg_type text, jain_friendly boolean, spice_level int, allergens text[], price int, prep_minutes int, rating float8)`,
    `users(id uuid primary key, token_hash text unique, diet text, allergens text[], city text, budget int, lat float8, lng float8)`,
    `cart_items(user_id uuid references users, dish_id text references dishes, qty int check (qty > 0), primary key(user_id, dish_id))`,
    `previews(id uuid primary key, user_id uuid references users, cart_hash text, total int, expires_at float8, used boolean default false)`,
    `orders(id uuid primary key, user_id uuid references users, restaurant_id text references restaurants, items jsonb, total int, created_at float8, cancelled boolean default false)`,
  ]) await q(`create table if not exists ${t}`);
  for (const table of ["restaurants", "dishes"]) {
    const json = readFileSync(new URL(`../data/${table}.json`, import.meta.url), "utf8");
    await q(`insert into ${table} select * from jsonb_populate_recordset(null::${table}, $1::jsonb) on conflict do nothing`, [json]);
  }
}
