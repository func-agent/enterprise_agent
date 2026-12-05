/**
 * 右上角轻提示（Toast）—— 全局单例，任意组件可通过 useToast() 触发。
 */
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

export type ToastKind = 'info' | 'success' | 'warning' | 'error';

interface ToastItem {
  id: number;
  kind: ToastKind;
  message: string;
}

interface ToastApi {
  push: (message: string, kind?: ToastKind) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);

  const push = useCallback((message: string, kind: ToastKind = 'info') => {
    const id = ++seq.current;
    setItems((prev) => [...prev, { id, kind, message }]);
    window.setTimeout(() => {
      setItems((prev) => prev.filter((item) => item.id !== id));
    }, 4200);
  }, []);

  const api = useMemo<ToastApi>(() => ({ push }), [push]);

  /*
   * 状态色全部走语义令牌（styles.css），与 Badge 的状态位同源 ——
   * 此前这里自己写死了一套色阶，和徽标、和画布状态徽标各是各的。
   */
  const KIND_STYLE: Record<ToastKind, string> = {
    info: 'border-border bg-popover text-popover-foreground',
    success: 'border-success-border bg-success-surface text-success',
    warning: 'border-warning-border bg-warning-surface text-warning',
    error: 'border-destructive-border bg-destructive-surface text-destructive',
  };
  const DOT_STYLE: Record<ToastKind, string> = {
    info: 'bg-primary',
    success: 'bg-success',
    warning: 'bg-warning',
    error: 'bg-destructive',
  };

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div
        role="status"
        aria-live="polite"
        className="pointer-events-none fixed top-16 right-4 z-100 flex w-[calc(100vw-2rem)] max-w-xs flex-col gap-2"
      >
        {items.map((item) => (
          <div
            key={item.id}
            className={`pointer-events-auto flex items-start gap-2 rounded-lg border px-3 py-2 text-sm shadow-lg ${KIND_STYLE[item.kind]}`}
          >
            <span
              className={`mt-1.5 size-2 shrink-0 rounded-full ${DOT_STYLE[item.kind]}`}
              aria-hidden="true"
            />
            <span className="flex-1 break-words">{item.message}</span>
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => setItems((prev) => prev.filter((it) => it.id !== item.id))}
              className="cursor-pointer opacity-60 transition-opacity hover:opacity-100"
            >
              ×
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast 必须在 ToastProvider 内使用');
  return ctx;
}
