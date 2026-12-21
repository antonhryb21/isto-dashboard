import "server-only";
import { asc } from "drizzle-orm";
import { db } from "@/db";
import { regions } from "@/db/schema";

export type Region = typeof regions.$inferSelect;

export async function listRegions(): Promise<Region[]> {
  return db.select().from(regions).orderBy(asc(regions.sortOrder), asc(regions.name));
}

export { detectRegion } from "@/lib/region-detect";
