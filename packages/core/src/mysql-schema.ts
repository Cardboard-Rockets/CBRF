export type MetadataRow = Record<string, string | number | null>;
export interface ServerSettings {
  version: string;
  lowerCaseTableNames: number;
  sqlMode: string;
  charset: string;
  collation: string;
}
export interface TableMetadata {
  database: string;
  name: string;
  server: ServerSettings;
  table: MetadataRow;
  columns: MetadataRow[];
  indexes: MetadataRow[];
  foreignKeys: MetadataRow[];
  checks: MetadataRow[];
  partitions: MetadataRow[];
  createStatement: string;
}
