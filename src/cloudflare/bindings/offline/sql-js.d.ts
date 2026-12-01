declare module "sql.js/dist/sql-wasm-browser.js" {
  export type Value = number | string | null | Uint8Array;
  interface Statement {
    bind(values: Value[]): boolean;
    step(): boolean;
    getColumnNames(): string[];
    get(): Value[];
    free(): void;
  }
  export interface Database {
    iterateStatements(sql: string): Iterable<Statement>;
    run(sql: string): void;
    exec(sql: string): { columns: string[]; values: Value[][] }[];
    prepare(sql: string): Statement;
    export(): Uint8Array;
    close(): void;
  }
  export default function initialize(options: {
    wasmBinary: Uint8Array;
  }): Promise<{ Database: new (bytes?: Uint8Array) => Database }>;
}
