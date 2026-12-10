import type { QueryResultRow } from "pg";

import type { SqlQueryable } from "../database/sql-queryable.js";

/** Reads a user's display name, which the console's header shows (ADR-008). */
export interface UserDisplayNameReader {
  /** The user's display name, or undefined when no such user exists. */
  findDisplayName(userId: string): Promise<string | undefined>;
}

interface DisplayNameRow extends QueryResultRow {
  readonly display_name: string;
}

// The console reads only the signed-in user's own name here, so no
// organization scopes it.
export class UserDirectory implements UserDisplayNameReader {
  constructor(private readonly database: SqlQueryable) {}

  async findDisplayName(userId: string): Promise<string | undefined> {
    const result = await this.database.query<DisplayNameRow>(
      "SELECT display_name FROM remoteops.users WHERE id = $1",
      [userId],
    );
    return result.rows[0]?.display_name;
  }
}
