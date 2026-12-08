/**
 * S1-1: Re-ekspor kompatibilitas mundur.
 * Seluruh service dan `app.ts` memakai antarmuka `Repository` (`./repository.js`)
 * serta implementasi konkret (`JsonRepository` / `PgRepository`) hanya di composition root.
 */
export { JsonRepository, JsonRepository as Database } from './json-repository.js';
export type { Repository, RepositoryOptions } from './repository.js';
