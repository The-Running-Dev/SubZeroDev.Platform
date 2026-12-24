/** G5: visibility, audiences, pins, labels, class pointers and sharing codes
 * (`design/20-contract.md`, "Persisted schemas").
 *
 * Adds tables, widens one check and inserts one `public` row per existing pack. No existing row is
 * updated, so every viewer is in the base class and every session and save keeps playing. */
import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

const TEXT = { type: "text", notNull: true } as const;
const NULLABLE_TEXT = { type: "text", notNull: false } as const;
const SEQ = { type: "bigint", notNull: true } as const;
const AT = { type: "timestamptz", notNull: true } as const;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable("account_sharing_code", {
    tenant_id: TEXT,
    owner_issuer: TEXT,
    owner_subject: TEXT,
    code: TEXT,
  });
  pgm.addConstraint("account_sharing_code", "account_sharing_code_pkey", {
    primaryKey: ["tenant_id", "owner_issuer", "owner_subject"],
  });
  pgm.addConstraint("account_sharing_code", "account_sharing_code_code_key", { unique: ["tenant_id", "code"] });
  pgm.addConstraint("account_sharing_code", "account_sharing_code_format_check", {
    check: "code ~ '^share_[0-9a-f]{32}$'",
  });

  pgm.createTable("pack_visibility", {
    tenant_id: TEXT,
    pack_id: TEXT,
    kind: TEXT,
    change_seq: SEQ,
    set_at: AT,
  });
  pgm.addConstraint("pack_visibility", "pack_visibility_pkey", { primaryKey: ["tenant_id", "pack_id"] });
  pgm.addConstraint("pack_visibility", "pack_visibility_kind_check", {
    check: "kind in ('public', 'unlisted', 'private', 'shared')",
  });
  pgm.addConstraint("pack_visibility", "pack_visibility_pack_fkey", {
    foreignKeys: { columns: ["tenant_id", "pack_id"], references: "pack(tenant_id, pack_id)" },
  });

  pgm.createTable("pack_audience", {
    tenant_id: TEXT,
    pack_id: TEXT,
    member_issuer: TEXT,
    member_subject: TEXT,
  });
  pgm.addConstraint("pack_audience", "pack_audience_pkey", {
    primaryKey: ["tenant_id", "pack_id", "member_issuer", "member_subject"],
  });
  pgm.addConstraint("pack_audience", "pack_audience_visibility_fkey", {
    foreignKeys: { columns: ["tenant_id", "pack_id"], references: "pack_visibility(tenant_id, pack_id)" },
  });
  pgm.createIndex("pack_audience", ["tenant_id", "member_issuer", "member_subject"]);

  pgm.createTable("pack_pin", { tenant_id: TEXT, pack_id: TEXT, version: TEXT, change_seq: SEQ });
  pgm.addConstraint("pack_pin", "pack_pin_pkey", { primaryKey: ["tenant_id", "pack_id"] });
  pgm.addConstraint("pack_pin", "pack_pin_version_fkey", {
    foreignKeys: { columns: ["tenant_id", "pack_id", "version"], references: "pack_version(tenant_id, pack_id, version)" },
  });

  pgm.createTable("version_label", {
    tenant_id: TEXT,
    pack_id: TEXT,
    version: TEXT,
    deprecated: { type: "boolean", notNull: true },
    note: NULLABLE_TEXT,
    change_seq: SEQ,
  });
  pgm.addConstraint("version_label", "version_label_pkey", { primaryKey: ["tenant_id", "pack_id", "version"] });
  pgm.addConstraint("version_label", "version_label_note_check", { check: "note is null or char_length(note) <= 500" });
  pgm.addConstraint("version_label", "version_label_version_fkey", {
    foreignKeys: { columns: ["tenant_id", "pack_id", "version"], references: "pack_version(tenant_id, pack_id, version)" },
  });

  pgm.createTable("class_pointer", {
    tenant_id: TEXT,
    class_id: TEXT,
    campaign_id: TEXT,
    state: TEXT,
    campaign_version: NULLABLE_TEXT,
    change_seq: SEQ,
  });
  pgm.addConstraint("class_pointer", "class_pointer_pkey", { primaryKey: ["tenant_id", "class_id", "campaign_id"] });
  pgm.addConstraint("class_pointer", "class_pointer_state_check", {
    check: "(state = 'live' and campaign_version is not null) or (state = 'withdrawn' and campaign_version is null)",
  });
  pgm.addConstraint("class_pointer", "class_pointer_epoch_fkey", {
    foreignKeys: {
      columns: ["tenant_id", "campaign_id", "campaign_version"],
      references: "content_epoch(tenant_id, campaign_id, campaign_version)",
    },
  });
  pgm.createIndex("class_pointer", ["tenant_id", "campaign_id"]);

  pgm.dropConstraint("catalogue_change", "catalogue_change_kind_check");
  pgm.addConstraint("catalogue_change", "catalogue_change_kind_check", {
    check: "kind in ('publish', 'take_down', 'visibility', 'pin', 'unpin', 'deprecation')",
  });

  // Every pack already stored is public. Its row takes the pack's first publish as its sequence.
  pgm.sql(
    "insert into pack_visibility (tenant_id, pack_id, kind, change_seq, set_at) " +
      "select p.tenant_id, p.pack_id, 'public', " +
      "coalesce((select min(v.change_seq) from pack_version v where v.tenant_id = p.tenant_id and v.pack_id = p.pack_id), 0), now() " +
      "from pack p",
  );
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable("class_pointer");
  pgm.dropTable("version_label");
  pgm.dropTable("pack_pin");
  pgm.dropTable("pack_audience");
  pgm.dropTable("pack_visibility");
  pgm.dropTable("account_sharing_code");
  pgm.dropConstraint("catalogue_change", "catalogue_change_kind_check");
  pgm.addConstraint("catalogue_change", "catalogue_change_kind_check", { check: "kind in ('publish', 'take_down')" });
}
