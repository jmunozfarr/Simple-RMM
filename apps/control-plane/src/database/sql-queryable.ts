import type { QueryResult, QueryResultRow } from "pg";

/** The part of a pg pool or client that the repositories use. */
export interface SqlQueryable {
  query<Row extends QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<Row>>;
}
