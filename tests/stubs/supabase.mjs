// Заглушка @/lib/supabase для Node-тестов.
export const supabaseState = {
  functionInvokeHandler: null,
  functionCalls: [],
  rpcHandler: null,
  rpcCalls: [],
  storageFromHandler: null,
  refreshCount: 0,
  refreshError: null,
};

export const supabase = {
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
  supabaseState.refreshCount = 0;
  supabaseState.refreshError = null;
}
