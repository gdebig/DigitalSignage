import type { PgClientLike, PgPoolLike, PgQueryResult } from '../../src/db/migrations.js';

type Row = Record<string, any>;
type TableStore = Map<string, Row[]>;

function cloneTables(tables: TableStore): TableStore {
  const copy: TableStore = new Map();
  for (const [name, rows] of tables.entries()) {
    copy.set(
      name,
      rows.map((r) => JSON.parse(JSON.stringify(r)))
    );
  }
  return copy;
}

function parseSqlLiteral(token: string, params: any[]): any {
  const t = token.trim();
  if (/^\$\d+$/.test(t)) {
    const idx = Number.parseInt(t.slice(1), 10) - 1;
    return params[idx];
  }
  if (/^NULL$/i.test(t)) return null;
  if (/^TRUE$/i.test(t)) return true;
  if (/^FALSE$/i.test(t)) return false;
  if (/^'.*'$/.test(t)) return t.slice(1, -1);
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t;
}

function splitTopLevelCsv(input: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "'" && input[i - 1] !== '\\') {
      inStr = !inStr;
      cur += ch;
    } else if (!inStr && ch === '(') {
      depth++;
      cur += ch;
    } else if (!inStr && ch === ')') {
      depth--;
      cur += ch;
    } else if (!inStr && depth === 0 && ch === ',') {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function matchCondition(row: Row, cond: string, params: any[]): boolean {
  const trimmed = cond.trim();

  // OR clauses
  if (/\s+OR\s+/i.test(trimmed)) {
    return trimmed.split(/\s+OR\s+/i).some((part) => matchCondition(row, part, params));
  }
  // AND clauses
  if (/\s+AND\s+/i.test(trimmed)) {
    return trimmed.split(/\s+AND\s+/i).every((part) => matchCondition(row, part, params));
  }

  let m = /^([a-zA-Z_][a-zA-Z0-9_]*)\s+IS\s+NULL$/i.exec(trimmed);
  if (m) return row[m[1]] === null || row[m[1]] === undefined;

  m = /^([a-zA-Z_][a-zA-Z0-9_]*)\s+IS\s+NOT\s+NULL$/i.exec(trimmed);
  if (m) return row[m[1]] !== null && row[m[1]] !== undefined;

  m = /^UPPER\(([a-zA-Z_][a-zA-Z0-9_]*)\)\s*=\s*(.+)$/i.exec(trimmed);
  if (m) {
    const rhs = parseSqlLiteral(m[2], params);
    return String(row[m[1]] ?? '').toUpperCase() === String(rhs ?? '').toUpperCase();
  }

  m = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*<\s*(.+)$/.exec(trimmed);
  if (m) {
    const rhs = parseSqlLiteral(m[2], params);
    return Number(row[m[1]]) < Number(rhs);
  }

  m = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(.+)$/.exec(trimmed);
  if (m) {
    const rhs = parseSqlLiteral(m[2], params);
    return row[m[1]] === rhs;
  }

  throw new Error(`[pg-sql-harness] WHERE clause tidak dikenali: ${trimmed}`);
}

/**
 * Harness in-memory SQL PostgreSQL untuk menguji seluruh SQL, migrasi `0001_initial.sql`,
 * transaksi (`BEGIN`/`COMMIT`/`ROLLBACK`), dan `LISTEN`/`NOTIFY` di `PgRepository`
 * pada host tanpa daemon PostgreSQL terpasang.
 */
export function createInMemoryPgPool(): PgPoolLike {
  let committedTables: TableStore = new Map();
  let ended = false;
  const listeners = new Map<string, Set<(msg: { channel: string; payload?: string }) => void>>();

  function ensureTable(store: TableStore, table: string): Row[] {
    const rows = store.get(table);
    if (!rows) {
      throw new Error(`[pg-sql-harness] Tabel "${table}" belum dibuat (migrasi belum dijalankan)`);
    }
    return rows;
  }

  function execSingle(
    store: TableStore,
    rawSql: string,
    params: any[],
    clientListeners: Map<string, Set<(msg: { channel: string; payload?: string }) => void>>,
    notificationCallbacks: Set<(msg: { channel: string; payload?: string }) => void>
  ): PgQueryResult {
    const sql = rawSql
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith('--'))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!sql) return { rows: [], rowCount: 0 };

    if (/^SELECT\s+1$/i.test(sql)) {
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }

    let m = /^SELECT\s+pg_notify\(\s*(\$\d+)\s*,\s*(\$\d+)\s*\)$/i.exec(sql);
    if (m) {
      const channel = String(parseSqlLiteral(m[1], params));
      const payload = String(parseSqlLiteral(m[2], params));
      const subs = listeners.get(channel);
      if (subs) {
        for (const cb of Array.from(subs)) {
          cb({ channel, payload });
        }
      }
      return { rows: [{ pg_notify: '' }], rowCount: 1 };
    }

    m = /^LISTEN\s+([a-zA-Z_][a-zA-Z0-9_]*)$/i.exec(sql);
    if (m) {
      const ch = m[1];
      let set = listeners.get(ch);
      if (!set) {
        set = new Set();
        listeners.set(ch, set);
      }
      let cset = clientListeners.get(ch);
      if (!cset) {
        cset = new Set();
        clientListeners.set(ch, cset);
      }
      for (const cb of notificationCallbacks) {
        set.add(cb);
        cset.add(cb);
      }
      return { rows: [], rowCount: 0 };
    }

    m = /^UNLISTEN\s+([a-zA-Z_][a-zA-Z0-9_]*)$/i.exec(sql);
    if (m) {
      const ch = m[1];
      const set = listeners.get(ch);
      const cset = clientListeners.get(ch);
      if (set && cset) {
        for (const cb of cset) set.delete(cb);
        cset.clear();
      }
      return { rows: [], rowCount: 0 };
    }

    if (/^CREATE\s+INDEX\s+/i.test(sql)) {
      return { rows: [], rowCount: 0 };
    }

    if (/^ALTER\s+TABLE\s+/i.test(sql)) {
      return { rows: [], rowCount: 0 };
    }

    m = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/i.exec(sql);
    if (m) {
      const table = m[1];
      if (!store.has(table)) {
        store.set(table, []);
      }
      return { rows: [], rowCount: 0 };
    }

    // SELECT
    m = /^SELECT\s+(.+?)\s+FROM\s+([a-zA-Z_][a-zA-Z0-9_]*)(?:\s+WHERE\s+(.+?))?(?:\s+ORDER\s+BY\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+(ASC|DESC))?$/i.exec(
      sql
    );
    if (m) {
      const cols = m[1].trim();
      const table = m[2];
      const whereClause = m[3];
      const orderCol = m[4];
      const orderDir = m[5]?.toUpperCase() || 'ASC';
      let rows = ensureTable(store, table).map((r) => JSON.parse(JSON.stringify(r)));
      if (whereClause) {
        rows = rows.filter((r) => matchCondition(r, whereClause, params));
      }
      if (orderCol) {
        rows.sort((a, b) => {
          const av = a[orderCol];
          const bv = b[orderCol];
          const cmp = av < bv ? -1 : av > bv ? 1 : 0;
          return orderDir === 'DESC' ? -cmp : cmp;
        });
      }
      if (cols !== '*') {
        const colList = cols.split(',').map((c) => c.trim());
        rows = rows.map((r) => {
          const projected: Row = {};
          for (const c of colList) projected[c] = r[c];
          return projected;
        });
      }
      return { rows, rowCount: rows.length };
    }

    // INSERT ... ON CONFLICT ...
    m = /^INSERT\s+INTO\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)(?:\s+ON\s+CONFLICT\s*\(([^)]+)\)\s+DO\s+(NOTHING|UPDATE\s+SET\s+.+))?$/i.exec(
      sql
    );
    if (m) {
      const table = m[1];
      const cols = m[2].split(',').map((c) => c.trim());
      const vals = splitTopLevelCsv(m[3]).map((v) => parseSqlLiteral(v, params));
      const conflictCols = m[4] ? m[4].split(',').map((c) => c.trim()) : null;
      const conflictAction = m[5] ? m[5].trim() : null;

      const rows = ensureTable(store, table);
      const newRow: Row = {};
      for (let i = 0; i < cols.length; i++) {
        newRow[cols[i]] = vals[i];
      }

      if (conflictCols) {
        const existingIdx = rows.findIndex((r) => conflictCols.every((c) => r[c] === newRow[c]));
        if (existingIdx !== -1) {
          if (/^NOTHING$/i.test(conflictAction || '')) {
            return { rows: [], rowCount: 0 };
          }
          // UPDATE SET col = EXCLUDED.col, ...
          const setBody = (conflictAction || '').replace(/^UPDATE\s+SET\s+/i, '');
          const assignments = splitTopLevelCsv(setBody);
          for (const assign of assignments) {
            const [lhs, rhs] = assign.split('=').map((s) => s.trim());
            const excl = /^EXCLUDED\.([a-zA-Z_][a-zA-Z0-9_]*)$/i.exec(rhs);
            rows[existingIdx][lhs] = excl ? newRow[excl[1]] : parseSqlLiteral(rhs, params);
          }
          return { rows: [], rowCount: 1 };
        }
      }

      rows.push(newRow);
      return { rows: [], rowCount: 1 };
    }

    // UPDATE
    m = /^UPDATE\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+SET\s+(.+?)(?:\s+WHERE\s+(.+))?$/i.exec(sql);
    if (m) {
      const table = m[1];
      const setParts = splitTopLevelCsv(m[2]);
      const whereClause = m[3];
      const rows = ensureTable(store, table);
      let count = 0;
      for (const r of rows) {
        if (!whereClause || matchCondition(r, whereClause, params)) {
          for (const part of setParts) {
            const [lhs, rhs] = part.split('=').map((s) => s.trim());
            r[lhs] = parseSqlLiteral(rhs, params);
          }
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }

    // DELETE
    m = /^DELETE\s+FROM\s+([a-zA-Z_][a-zA-Z0-9_]*)(?:\s+WHERE\s+(.+))?$/i.exec(sql);
    if (m) {
      const table = m[1];
      const whereClause = m[2];
      const rows = ensureTable(store, table);
      const before = rows.length;
      const remaining = whereClause ? rows.filter((r) => !matchCondition(r, whereClause, params)) : [];
      store.set(table, remaining);
      return { rows: [], rowCount: before - remaining.length };
    }

    throw new Error(`[pg-sql-harness] Query tidak dikenali: ${sql}`);
  }

  function makeClient(): PgClientLike {
    let txStore: TableStore | null = null;
    const clientListeners = new Map<string, Set<(msg: { channel: string; payload?: string }) => void>>();
    const notificationCallbacks = new Set<(msg: { channel: string; payload?: string }) => void>();

    return {
      async query(text: string, params: any[] = []): Promise<PgQueryResult> {
        if (ended) throw new Error('Pool has been ended');
        const trimmed = text.trim();
        if (/^BEGIN$/i.test(trimmed)) {
          txStore = cloneTables(committedTables);
          return { rows: [], rowCount: 0 };
        }
        if (/^COMMIT$/i.test(trimmed)) {
          if (txStore) {
            committedTables = txStore;
            txStore = null;
          }
          return { rows: [], rowCount: 0 };
        }
        if (/^ROLLBACK$/i.test(trimmed)) {
          txStore = null;
          return { rows: [], rowCount: 0 };
        }

        const activeStore = txStore ?? committedTables;
        const statements = trimmed
          .split(';')
          .map((s) => s.trim())
          .filter((s) => s.length > 0 && !s.split(/\r?\n/).every((l) => !l.trim() || l.trim().startsWith('--')));

        let lastResult: PgQueryResult = { rows: [], rowCount: 0 };
        for (const stmt of statements) {
          lastResult = execSingle(activeStore, stmt, params, clientListeners, notificationCallbacks);
        }
        return lastResult;
      },
      on(event: 'notification', listener: (msg: { channel: string; payload?: string }) => void) {
        if (event === 'notification') {
          notificationCallbacks.add(listener);
        }
      },
      removeListener(event: 'notification', listener: (msg: { channel: string; payload?: string }) => void) {
        if (event === 'notification') {
          notificationCallbacks.delete(listener);
          for (const set of listeners.values()) {
            set.delete(listener);
          }
        }
      },
      release() {
        txStore = null;
      }
    };
  }

  return {
    async query(text: string, params: any[] = []): Promise<PgQueryResult> {
      const client = makeClient();
      try {
        return await client.query(text, params);
      } finally {
        client.release();
      }
    },
    async connect(): Promise<PgClientLike> {
      if (ended) throw new Error('Pool has been ended');
      return makeClient();
    },
    async end(): Promise<void> {
      ended = true;
      listeners.clear();
    }
  };
}
