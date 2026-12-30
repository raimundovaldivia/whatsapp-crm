const { AsyncLocalStorage } = require('node:async_hooks');

const transactions = new AsyncLocalStorage();
const superseded = new Error('La respuesta quedó superada por otro mensaje');

function scopedPool(pool) {
  return {
    end: () => pool.end(),
    query(...args) {
      const scope = transactions.getStore();
      return scope ? scope.query(...args) : pool.query(...args);
    },
    async connect() {
      const scope = transactions.getStore();
      if (!scope) return pool.connect();
      const savepoint = 'reply_nested_' + ++scope.nextSavepoint;
      return {
        query(sql, params) {
          if (sql === 'BEGIN') return scope.control('SAVEPOINT ' + savepoint);
          if (sql === 'COMMIT') return scope.control('RELEASE SAVEPOINT ' + savepoint);
          if (sql === 'ROLLBACK') return scope.control('ROLLBACK TO SAVEPOINT ' + savepoint);
          return scope.query(sql, params);
        },
        release() {},
      };
    },
  };
}

async function prepareReply(pool, prepare, accept) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const scope = {
      nextSavepoint: 0,
      queue: Promise.resolve(),
      enqueue(action) {
        const query = this.queue.then(action);
        this.queue = query.catch(() => {});
        return query;
      },
      control(sql) {
        return this.enqueue(() => client.query(sql));
      },
      requireCurrent() {
        return this.enqueue(async () => {
          if (!await accept(client)) throw superseded;
        });
      },
      query(...args) {
        // The pipeline deliberately recovers from some failed queries. Keep
        // those failures local to the statement inside this larger transaction.
        return this.enqueue(async () => {
          await client.query('SAVEPOINT reply_statement');
          try {
            return await client.query(...args);
          } catch (error) {
            await client.query('ROLLBACK TO SAVEPOINT reply_statement');
            throw error;
          } finally {
            await client.query('RELEASE SAVEPOINT reply_statement');
          }
        });
      },
    };
    let deliver;
    try {
      deliver = await transactions.run(scope, prepare);
    } catch (error) {
      if (error !== superseded) throw error;
      await scope.queue;
      await client.query('ROLLBACK');
      return { superseded: true };
    }
    await scope.queue;
    if (!await accept(client)) {
      await client.query('ROLLBACK');
      return { superseded: true };
    }
    // PostgreSQL can return ROLLBACK for COMMIT if a caught statement failed.
    const result = await client.query('COMMIT');
    if (result.command !== 'COMMIT') throw new Error('No se pudo confirmar el turno de Diva');
    return { deliver };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function outsideReplyTransaction(action) {
  return transactions.exit(action);
}

async function requireCurrentReply() {
  await transactions.getStore()?.requireCurrent();
}

module.exports = { scopedPool, prepareReply, outsideReplyTransaction, requireCurrentReply };
