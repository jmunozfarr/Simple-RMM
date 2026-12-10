declare module "pg" {
  export interface QueryResultRow {
    readonly [column: string]: unknown;
  }

  export interface QueryResult<Row extends QueryResultRow = QueryResultRow> {
    readonly command: string;
    readonly fields: unknown[];
    readonly oid: number;
    readonly rowCount: number | null;
    readonly rows: Row[];
  }

  export interface PoolConfig {
    // pg-pool: milliseconds a connect() may wait for a connection.
    readonly connectionTimeoutMillis?: number;
    readonly database?: string;
    readonly host?: string;
    readonly password?: string;
    readonly port?: number;
    // pg: sent at connection startup as the session statement_timeout.
    readonly statement_timeout?: number;
    readonly user?: string;
  }

  export interface PoolClient {
    on(event: "error", listener: (error: Error) => void): this;
    query<Row extends QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<Row>>;
    release(): void;
  }

  export class Pool {
    constructor(configuration?: PoolConfig);

    // pg-pool: clients open, idle, and connect() calls waiting for one.
    readonly idleCount: number;
    readonly totalCount: number;
    readonly waitingCount: number;

    on(event: "connect", listener: (client: PoolClient) => void): this;
    on(event: "error", listener: (error: Error) => void): this;
    query<Row extends QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<Row>>;
    connect(): Promise<PoolClient>;
    end(): Promise<void>;
  }
}
