import { customType } from 'drizzle-orm/pg-core';

/** Case-insensitive text (requires the `citext` extension). */
export const citext = customType<{ data: string }>({
  dataType() {
    return 'citext';
  },
});

/** Raw bytes; node-postgres returns Buffer for bytea. */
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
});
