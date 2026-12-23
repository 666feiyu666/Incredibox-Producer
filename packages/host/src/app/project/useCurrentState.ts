import { useCallback, useRef, useState } from 'react';

export interface Current<T> {
  readonly current: T;
}

/** 同一事件内的连续操作、异步回执都需读到刚写入的值。只有 setCurrent 能更新这对状态。 */
export function useCurrentState<T>(initial: T): [T, Current<T>, (value: T) => void] {
  const [value, setValue] = useState(initial);
  const current = useRef(value);
  const setCurrent = useCallback((next: T) => {
    current.current = next;
    setValue(() => next);
  }, []);
  return [value, current, setCurrent];
}
