export type InitializationDbErrorCode =
  "unsupported_schema" | "invalid_initialization_state" | "sqlite_configuration_failed";

export class StoreInitializationDbError extends Error {
  constructor(readonly code: InitializationDbErrorCode) {
    super(code);
    this.name = "StoreInitializationDbError";
  }
}

export function fail(code: InitializationDbErrorCode = "invalid_initialization_state"): never {
  throw new StoreInitializationDbError(code);
}

export function sqliteResult<T>(code: InitializationDbErrorCode, operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof StoreInitializationDbError) throw error;
    fail(code);
  }
}
