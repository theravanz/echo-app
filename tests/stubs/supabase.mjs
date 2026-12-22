// Заглушка @/lib/supabase для Node-тестов.
export const supabaseState = {
  functionInvokeHandler: null,
  functionCalls: [],
  rpcHandler: null,
  rpcCalls: [],
  storageFromHandler: null,
  fromHandler: null,
  fromCalls: [],
  refreshCount: 0,
  refreshError: null,
};

class QueryBuilder {
  constructor(table) {
    this.ops = { table, select: [], eq: [], limit: null, insert: null, single: false };
  }
  select(cols) {
    this.ops.select.push(cols);
    return this;
  }
  insert(row) {
    this.ops.insert = row;
    return this;
  }
  eq(column, value) {
    this.ops.eq.push([column, value]);
    return this;
  }
  limit(count) {
    this.ops.limit = count;
    return this;
  }
  single() {
    this.ops.single = true;
    return this;
  }
  then(resolve, reject) {
    supabaseState.fromCalls.push(this.ops);
    const handler = supabaseState.fromHandler;
    if (!handler) {
      return Promise.resolve({ data: null, error: null }).then(resolve, reject);
    }
    return Promise.resolve()
      .then(() => handler(this.ops.table, this.ops))
      .then(resolve, reject);
  }
}

export const supabase = {
  from(table) {
    return new QueryBuilder(table);
  },
  functions: {
    async invoke(name, options) {
      supabaseState.functionCalls.push({ name, options });
      if (!supabaseState.functionInvokeHandler) {
        throw new Error(`supabase stub: no function handler for ${name}`);
      }
      return supabaseState.functionInvokeHandler(name, options);
    },
  },
  async rpc(name, args) {
    supabaseState.rpcCalls.push({ name, args });
    if (!supabaseState.rpcHandler) {
      throw new Error(`supabase stub: no rpc handler for ${name}`);
    }
    return supabaseState.rpcHandler(name, args);
  },
  storage: {
    from(bucket) {
      if (!supabaseState.storageFromHandler) {
        throw new Error(`supabase stub: no storage handler for ${bucket}`);
      }
      return supabaseState.storageFromHandler(bucket);
    },
  },
  auth: {
    async getSession() {
      return { data: { session: null } };
    },
  },
};

export async function ensureSupabaseSessionFresh() {
  supabaseState.refreshCount++;
  if (supabaseState.refreshError) throw supabaseState.refreshError;
}

export function resetSupabaseStub() {
  supabaseState.functionInvokeHandler = null;
  supabaseState.functionCalls.length = 0;
  supabaseState.rpcHandler = null;
  supabaseState.rpcCalls.length = 0;
  supabaseState.storageFromHandler = null;
  supabaseState.fromHandler = null;
  supabaseState.fromCalls.length = 0;
  supabaseState.refreshCount = 0;
  supabaseState.refreshError = null;
}
