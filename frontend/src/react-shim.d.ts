// Minimal local ambient types for React 19 packages (frozen package.json does not list @types/react).
// Keeps `tsc --noEmit` working after `npm ci` with zero extra dependencies.
interface DomElementProps {
  onChange?: (e: { target: any }) => void;
  onToggle?: (e: { target: any }) => void;
  onClick?: (e: any) => void;
  [attr: string]: any;
}

declare namespace JSX {
  interface Element {}
  interface ElementClass {}
  interface ElementChildrenAttribute {
    children: {};
  }
  interface IntrinsicAttributes {
    key?: string | number | null;
  }
  interface IntrinsicElements {
    [elemName: string]: DomElementProps;
  }
}

declare module 'react' {
  export type ReactNode = any;
  export type CSSProperties = Record<string, string | number | undefined>;
  export type FC<P = {}> = (props: P) => any;
  export type ComponentType<P = {}> = (props: P) => any;
  export interface RefObject<T> {
    current: T | null;
  }
  export type MutableRefObject<T> = { current: T };
  export type SetStateAction<S> = S | ((prevState: S) => S);
  export type Dispatch<A> = (value: A) => void;

  export function useState<S>(initialState: S | (() => S)): [S, Dispatch<SetStateAction<S>>];
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useLayoutEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useMemo<T>(factory: () => T, deps: readonly unknown[] | undefined): T;
  export function useCallback<T extends (...args: any[]) => any>(callback: T, deps: readonly unknown[]): T;
  export function useRef<T>(initialValue: T): MutableRefObject<T>;
  export function useRef<T>(initialValue: T | null): MutableRefObject<T | null>;
  export function useReducer<S, A>(reducer: (prevState: S, action: A) => S, initialState: S): [S, Dispatch<A>];
  export function useSyncExternalStore<T>(subscribe: (onStoreChange: () => void) => () => void, getSnapshot: () => T, getServerSnapshot?: () => T): T;
  export function useId(): string;
  export const Fragment: any;
  export function memo<P>(component: (props: P) => any): (props: P) => any;

  const ReactDefault: {
    useState: typeof useState;
    useEffect: typeof useEffect;
    useMemo: typeof useMemo;
    useCallback: typeof useCallback;
    useRef: typeof useRef;
    createElement: (...args: any[]) => any;
    Fragment: any;
  };
  export default ReactDefault;
}

declare module 'react/jsx-runtime' {
  export namespace JSX {
    interface Element {}
    interface ElementClass {}
    interface ElementChildrenAttribute {
      children: {};
    }
    interface IntrinsicAttributes {
      key?: string | number | null;
    }
    interface IntrinsicElements {
      [elemName: string]: DomElementProps;
    }
  }
  export function jsx(type: any, props: any, key?: any): any;
  export function jsxs(type: any, props: any, key?: any): any;
  export const Fragment: any;
}

declare module 'react-dom/client' {
  export interface Root {
    render(children: any): void;
    unmount(): void;
  }
  export function createRoot(container: Element | DocumentFragment): Root;
  export function hydrateRoot(container: Element | DocumentFragment, initialChildren: any): Root;
}
