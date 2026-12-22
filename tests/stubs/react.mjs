// Минимальный runtime React-хуков для тестирования useAvatarMediaV2 без DOM.
let renderFn = null;
let hooks = [];
let cursor = 0;
let lastResult = undefined;
let scheduled = false;
let mounted = false;

function scheduleRender() {
  if (scheduled || !mounted) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    if (mounted) renderNow();
  });
}

export function useState(initial) {
  const i = cursor++;
  if (!(i in hooks)) {
    hooks[i] = { value: typeof initial === "function" ? initial() : initial };
  }
  const slot = hooks[i];
  return [
    slot.value,
    (updater) => {
      const next = typeof updater === "function" ? updater(slot.value) : updater;
      if (Object.is(slot.value, next)) return;
      slot.value = next;
      scheduleRender();
    },
  ];
}

export function useRef(initial) {
  const i = cursor++;
  if (!(i in hooks)) hooks[i] = { current: initial };
  return hooks[i];
}

export function useCallback(fn, deps) {
  const i = cursor++;
  const prev = hooks[i];
  if (
    !prev ||
    !deps ||
    deps.length !== prev.deps.length ||
    deps.some((d, j) => !Object.is(d, prev.deps[j]))
  ) {
    hooks[i] = { fn, deps };
  }
  return hooks[i].fn;
}

export function useMemo(factory, deps) {
  const i = cursor++;
  const prev = hooks[i];
  if (
    !prev ||
    !deps ||
    deps.length !== prev.deps.length ||
    deps.some((d, j) => !Object.is(d, prev.deps[j]))
  ) {
    hooks[i] = { value: factory(), deps };
  }
  return hooks[i].value;
}

export function useEffect(effect, deps) {
  const i = cursor++;
  const prev = hooks[i];
  const changed =
    !prev ||
    !prev.effectEntry ||
    !deps ||
    !prev.deps ||
    deps.length !== prev.deps.length ||
    deps.some((d, j) => !Object.is(d, prev.deps[j]));
  if (changed) {
    hooks[i] = {
      ...(prev || {}),
      deps,
      effectEntry: {
        effect,
        cleanup: prev?.effectEntry?.cleanup,
        run: true,
      },
    };
  }
}

function renderNow() {
  cursor = 0;
  lastResult = renderFn();
  for (const slot of hooks) {
    const entry = slot?.effectEntry;
    if (!entry?.run) continue;
    entry.run = false;
    if (typeof entry.cleanup === "function") {
      try {
        entry.cleanup();
      } catch {
        /* ignore */
      }
    }
    const ret = entry.effect();
    entry.cleanup = typeof ret === "function" ? ret : undefined;
  }
}

export function __render(fn, { fresh = false } = {}) {
  if (fresh || !renderFn) {
    if (renderFn && mounted) __unmount();
    renderFn = fn;
    hooks = [];
    cursor = 0;
    lastResult = undefined;
    mounted = true;
  }
  renderNow();
  return lastResult;
}

export function __result() {
  return lastResult;
}

export function __unmount() {
  mounted = false;
  for (const slot of hooks) {
    const cleanup = slot?.effectEntry?.cleanup;
    if (typeof cleanup === "function") {
      try {
        cleanup();
      } catch {
        /* ignore */
      }
    }
  }
  hooks = [];
  renderFn = null;
  lastResult = undefined;
  cursor = 0;
}

export async function __wait(predicate, timeoutMs = 1500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate(lastResult)) return lastResult;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("fake react: wait timed out");
}
