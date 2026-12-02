/**
 * Етап 7 (S7-4): мінімальне середовище виконання хуків React для тестів без DOM (у проєкті немає jsdom/
 * testing-library, а `.test.ts` — без JSX). Тест підміняє useState/useRef/useMemo/useCallback/useEffect модуля "react"
 * (vi.mock) цими реалізаціями; компонент/хук викликається як функція («поверхневий» рендер: дочірні компоненти не
 * виконуються, їхні пропси можна перевірити в дереві елементів). Ефекти виконуються після кожного рендера за
 * залежностями, очищення — перед повтором і при unmount; setState після await — новий рендер у flush().
 *
 * Цей файл НЕ імпортує "react" (його підміняє тест).
 */

type Deps = readonly unknown[] | undefined;

interface EffectSlot {
  deps: Deps;
  initialized: boolean;
  pending: (() => void | (() => void)) | null;
  cleanup: (() => void) | void;
}

interface Instance {
  fn: (props: any) => unknown;
  props: any;
  slots: unknown[];
  effects: EffectSlot[];
  slot: number;
  effect: number;
  dirty: boolean;
  mounted: boolean;
  output: unknown;
  renders: number;
}

let current: Instance | null = null;

function changed(prev: Deps, next: Deps): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  return prev.some((v, i) => !Object.is(v, next[i]));
}

function need(): Instance {
  if (!current) throw new Error("hook called outside of a render");
  return current;
}

export const hooks = {
  useState<T>(init: T | (() => T)): [T, (v: T | ((prev: T) => T)) => void] {
    const inst = need();
    const i = inst.slot++;
    if (!(i in inst.slots)) inst.slots[i] = typeof init === "function" ? (init as () => T)() : init;
    const set = (v: T | ((prev: T) => T)) => {
      if (!inst.mounted) return;
      const prev = inst.slots[i] as T;
      const next = typeof v === "function" ? (v as (p: T) => T)(prev) : v;
      if (!Object.is(prev, next)) {
        inst.slots[i] = next;
        inst.dirty = true;
      }
    };
    return [inst.slots[i] as T, set];
  },
  useRef<T>(init: T): { current: T } {
    const inst = need();
    const i = inst.slot++;
    if (!(i in inst.slots)) inst.slots[i] = { current: init };
    return inst.slots[i] as { current: T };
  },
  useMemo<T>(fn: () => T, deps: Deps): T {
    const inst = need();
    const i = inst.slot++;
    const prev = inst.slots[i] as { deps: Deps; value: T } | undefined;
    if (!prev || changed(prev.deps, deps)) {
      const value = fn();
      inst.slots[i] = { deps, value };
      return value;
    }
    return prev.value;
  },
  useCallback<T>(fn: T, deps: Deps): T {
    return hooks.useMemo(() => fn, deps);
  },
  useEffect(fn: () => void | (() => void), deps?: Deps): void {
    const inst = need();
    const i = inst.effect++;
    const slot = (inst.effects[i] ??= { deps: undefined, initialized: false, pending: null, cleanup: undefined });
    if (!slot.initialized || changed(slot.deps, deps)) {
      slot.pending = fn;
      slot.deps = deps;
      slot.initialized = true;
    }
  },
};

function renderOnce(inst: Instance): void {
  current = inst;
  inst.slot = 0;
  inst.effect = 0;
  inst.dirty = false;
  try {
    inst.output = inst.fn(inst.props);
    inst.renders += 1;
  } finally {
    current = null;
  }
  for (const e of inst.effects) {
    if (!e.pending) continue;
    const run = e.pending;
    e.pending = null;
    if (typeof e.cleanup === "function") e.cleanup();
    e.cleanup = run();
  }
}

export interface Mounted<R> {
  readonly result: R;
  readonly renders: number;
  rerender(props?: unknown): void;
  /** Дочекатися промісів і повторних рендерів після setState. */
  flush(): Promise<void>;
  unmount(): void;
}

export function mount<R>(fn: (props: any) => R, props: unknown = {}): Mounted<R> {
  const inst: Instance = { fn, props, slots: [], effects: [], slot: 0, effect: 0, dirty: false, mounted: true, output: undefined, renders: 0 };
  renderOnce(inst);
  return {
    get result() {
      return inst.output as R;
    },
    get renders() {
      return inst.renders;
    },
    rerender(next?: unknown) {
      if (next !== undefined) inst.props = next;
      renderOnce(inst);
    },
    async flush() {
      for (let n = 0; n < 50; n += 1) {
        await new Promise((r) => setTimeout(r, 0));
        if (!inst.mounted || !inst.dirty) {
          if (n > 2) return;
          continue;
        }
        renderOnce(inst);
      }
    },
    unmount() {
      inst.mounted = false;
      for (const e of inst.effects) if (typeof e.cleanup === "function") e.cleanup();
    },
  };
}

// --- Дерево елементів (поверхневий рендер) ---

interface El {
  type: unknown;
  props: Record<string, unknown> & { children?: unknown };
}

const isEl = (v: unknown): v is El => typeof v === "object" && v !== null && "props" in v && "type" in v;

/** Усі елементи дерева (без виконання дочірніх компонентів). */
export function elements(node: unknown, out: El[] = []): El[] {
  if (Array.isArray(node)) {
    for (const n of node) elements(n, out);
    return out;
  }
  if (!isEl(node)) return out;
  out.push(node);
  elements(node.props.children, out);
  // Елементи в інших пропсах (напр. summary, title) — теж.
  for (const [k, v] of Object.entries(node.props)) if (k !== "children" && (isEl(v) || Array.isArray(v))) elements(v, out);
  return out;
}

/** Текст дерева (рядки й числа). */
export function textOf(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (!isEl(node)) return "";
  return Object.entries(node.props)
    .filter(([k]) => k === "children" || k === "summary" || k === "title")
    .map(([, v]) => textOf(v))
    .join(" ");
}
