/** G4: the catalogue, the publishing record and the start ledger (`design/g4/20-contract.md`,
 * "Persisted schemas").
 *
 * Adds tables and one sequence and changes no existing row. A campaign with no `campaign_pointer`
 * row is the built-in campaign at the archive's initial version, so every session and save written
 * before this migration keeps playing. `tenant_id` leads every primary key (Platform §7). */
import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

const TEXT = { type: "text", notNull: true } as const;
const NULLABLE_TEXT = { type: "text", notNull: false } as const;
const SEQ = { type: "bigint", notNull: true } as const;
const AT = { type: "timestamptz", notNull: true } as const;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createSequence("catalogue_change_seq", { type: "bigint", start: 1 });

  pgm.createTable("pack", {
    tenant_id: TEXT,
    pack_id: TEXT,
    owner_issuer: TEXT,
    owner_subject: TEXT,
    taken_down_seq: { type: "bigint", notNull: false },
    taken_down_at: { type: "timestamptz", notNull: false },
    created_at: AT,
  });
  pgm.addConstraint("pack", "pack_pkey", { primaryKey: ["tenant_id", "pack_id"] });
  pgm.createIndex("pack", ["tenant_id", "owner_issuer", "owner_subject"]);

  pgm.createTable("pack_version", {
    tenant_id: TEXT,
    pack_id: TEXT,
    version: TEXT,
    change_seq: SEQ,
    digest: TEXT,
    body: { type: "jsonb", notNull: true },
    source: TEXT,
    published_at: AT,
  });
  pgm.addConstraint("pack_version", "pack_version_pkey", { primaryKey: ["tenant_id", "pack_id", "version"] });
  pgm.addConstraint("pack_version", "pack_version_change_seq_key", { unique: ["tenant_id", "change_seq"] });
  pgm.addConstraint("pack_version", "pack_version_source_check", { check: "source in ('upload', 'import')" });
  pgm.addConstraint("pack_version", "pack_version_pack_fkey", {
    foreignKeys: { columns: ["tenant_id", "pack_id"], references: "pack(tenant_id, pack_id)" },
  });

  pgm.createTable("catalogue_change", {
    tenant_id: TEXT,
    change_seq: SEQ,
    kind: TEXT,
    pack_id: TEXT,
    version: NULLABLE_TEXT,
    actor_issuer: TEXT,
    actor_subject: TEXT,
    committed_at: AT,
  });
  pgm.addConstraint("catalogue_change", "catalogue_change_pkey", { primaryKey: ["tenant_id", "change_seq"] });
  pgm.addConstraint("catalogue_change", "catalogue_change_kind_check", { check: "kind in ('publish', 'take_down')" });

  pgm.createTable("content_epoch", {
    tenant_id: TEXT,
    campaign_id: TEXT,
    campaign_version: TEXT,
    digest: TEXT,
    stored: { type: "jsonb", notNull: true },
    resolution_id: TEXT,
    packs: { type: "jsonb", notNull: true },
    change_seq: SEQ,
    created_at: AT,
  });
  pgm.addConstraint("content_epoch", "content_epoch_pkey", {
    primaryKey: ["tenant_id", "campaign_id", "campaign_version"],
  });

  pgm.createTable("campaign_pointer", {
    tenant_id: TEXT,
    campaign_id: TEXT,
    state: TEXT,
    campaign_version: NULLABLE_TEXT,
    change_seq: SEQ,
  });
  pgm.addConstraint("campaign_pointer", "campaign_pointer_pkey", { primaryKey: ["tenant_id", "campaign_id"] });
  pgm.addConstraint("campaign_pointer", "campaign_pointer_state_check", {
    check: "(state = 'live' and campaign_version is not null) or (state = 'withdrawn' and campaign_version is null)",
  });
  pgm.addConstraint("campaign_pointer", "campaign_pointer_epoch_fkey", {
    foreignKeys: {
      columns: ["tenant_id", "campaign_id", "campaign_version"],
      references: "content_epoch(tenant_id, campaign_id, campaign_version)",
    },
  });

  pgm.createTable("account_limit", {
    tenant_id: TEXT,
    owner_issuer: TEXT,
    owner_subject: TEXT,
    packs_live: { type: "integer", notNull: false },
    sessions_per_month: { type: "integer", notNull: false },
    set_at: AT,
  });
  pgm.addConstraint("account_limit", "account_limit_pkey", {
    primaryKey: ["tenant_id", "owner_issuer", "owner_subject"],
  });
  pgm.addConstraint("account_limit", "account_limit_values_check", {
    check: "(packs_live is null or packs_live >= 0) and (sessions_per_month is null or sessions_per_month >= 0)",
  });

  pgm.createTable("publishing_suspension", {
    tenant_id: TEXT,
    owner_issuer: TEXT,
    owner_subject: TEXT,
    suspended_at: AT,
  });
  pgm.addConstraint("publishing_suspension", "publishing_suspension_pkey", {
    primaryKey: ["tenant_id", "owner_issuer", "owner_subject"],
  });

  pgm.createTable("pack_report", {
    tenant_id: TEXT,
    report_id: TEXT,
    pack_id: TEXT,
    version: NULLABLE_TEXT,
    reporter_issuer: TEXT,
    reporter_subject: TEXT,
    text: TEXT,
    reported_at: AT,
  });
  pgm.addConstraint("pack_report", "pack_report_pkey", { primaryKey: ["tenant_id", "report_id"] });
  pgm.sql(
    `create unique index pack_report_once_per_reporter on pack_report ` +
      `(tenant_id, reporter_issuer, reporter_subject, pack_id, coalesce(version, ''))`,
  );

  pgm.createTable("session_start", {
    tenant_id: TEXT,
    session_id: TEXT,
    owner_issuer: TEXT,
    owner_subject: TEXT,
    campaign_id: TEXT,
    month: { type: "date", notNull: true },
    idempotency_key: NULLABLE_TEXT,
    started_at: AT,
  });
  pgm.addConstraint("session_start", "session_start_pkey", { primaryKey: ["tenant_id", "session_id"] });
  pgm.addConstraint("session_start", "session_start_month_check", {
    check: "month = date_trunc('month', month)::date",
  });
  pgm.sql(
    `create unique index session_start_idempotency_key on session_start ` +
      `(tenant_id, owner_issuer, owner_subject, idempotency_key) where idempotency_key is not null`,
  );
  pgm.createIndex("session_start", ["tenant_id", "owner_issuer", "owner_subject", "month"]);

  pgm.createTable("content_import", {
    tenant_id: TEXT,
    source: TEXT,
    manifest_digest: NULLABLE_TEXT,
    checked_at: AT,
    outcome: { type: "jsonb", notNull: true },
  });
  pgm.addConstraint("content_import", "content_import_pkey", { primaryKey: ["tenant_id", "source"] });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  for (const table of [
    "content_import",
    "session_start",
    "pack_report",
    "publishing_suspension",
    "account_limit",
    "campaign_pointer",
    "content_epoch",
    "catalogue_change",
    "pack_version",
    "pack",
  ]) {
    pgm.dropTable(table);
  }
  pgm.dropSequence("catalogue_change_seq");
}
