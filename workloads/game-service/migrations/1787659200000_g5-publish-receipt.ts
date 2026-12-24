/** G5 S3: the safe publish receipt, recorded at the original commit so that a replay answers it
 * again (`design/20-contract.md`, invariant 197). Nullable and additive: a version published before
 * it has none, and replays as it did. */
import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumns("pack_version", { receipt: { type: "jsonb", notNull: false } });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropColumns("pack_version", ["receipt"]);
}
