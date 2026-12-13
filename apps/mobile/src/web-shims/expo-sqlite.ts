export interface SQLiteDatabase {
  execAsync(source: string): Promise<void>;
  runAsync(source: string, ...params: unknown[]): Promise<unknown>;
  getFirstAsync<T>(source: string, ...params: unknown[]): Promise<T | null>;
  getAllAsync<T>(source: string, ...params: unknown[]): Promise<T[]>;
  withExclusiveTransactionAsync(task: (tx: SQLiteDatabase) => Promise<void>): Promise<void>;
  closeAsync(): Promise<void>;
}

export async function openDatabaseAsync(_name: string): Promise<SQLiteDatabase> {
  throw new Error("expo-sqlite is replaced by mobile-database.web.ts on web");
}
