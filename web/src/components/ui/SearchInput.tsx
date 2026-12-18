// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Debounced search/filter input with icon and clear button. */
import { Loader2, Search, X } from "lucide-react";
import {
  type InputHTMLAttributes,
  type Ref,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { useFittingPlaceholder } from "@/hooks/ui/useFittingPlaceholder";
import { useOnChange } from "@/hooks/useOnChange";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";

import { Kbd } from "./Kbd";
interface SearchInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "onChange" | "value"> {
  /** Current search value (controlled) */
  value: string;
  /** Called with the new value whenever the input changes */
  onChange: (value: string) => void;
  /** Debounce delay in ms (0 = no debounce) */
  debounce?: number;
  /** Shows a spinner on the search icon when the parent is processing (e.g. via useTransition/useDeferredValue) */
  isPending?: boolean;
  /** Extra className on the outer wrapper */
  wrapperClassName?: string;
  /** Forwarded ref (React 19 ref-as-prop) */
  ref?: Ref<HTMLInputElement>;
  /** Shown instead of the placeholder when the box is too narrow for it. */
  shortPlaceholder?: string;
  /** The key that focuses the box, shown at its end while it is empty (not on touch screens). */
  shortcut?: string;
}

export function SearchInput({
  value,
  onChange,
  debounce = 0,
  isPending = false,
  placeholder = t("common.searchPlaceholder"),
  className,
  wrapperClassName,
  ref,
  shortPlaceholder,
  shortcut,
  ...rest
}: SearchInputProps) {
    const inputRef = useRef<HTMLInputElement>(null);
    const setRefs = useCallback((el: HTMLInputElement | null) => {
      inputRef.current = el;
      if (typeof ref === "function") ref(el);
      else if (ref) ref.current = el;
    }, [ref]);
    const shownPlaceholder = useFittingPlaceholder(inputRef, shortPlaceholder ? [placeholder, shortPlaceholder] : [placeholder]);
    // Internal value for debounced mode
    const [internal, setInternal] = useState(value);
    const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

    // Follow the parent's value when it changes from outside.
    useOnChange(value, setInternal);

    const handleChange = useCallback(
      (next: string) => {
        setInternal(next);
        if (debounce > 0) {
          clearTimeout(timerRef.current);
          timerRef.current = setTimeout(() => onChange(next), debounce);
        } else {
          onChange(next);
        }
      },
      [onChange, debounce],
    );

    // Cleanup timer on unmount
    useEffect(() => () => clearTimeout(timerRef.current), []);

    const handleClear = useCallback(() => {
      setInternal("");
      onChange("");
    }, [onChange]);

    return (
      <div className={cn("relative", wrapperClassName)}>
        {isPending ? (
          <Loader2
            className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-accent animate-spin pointer-events-none"
            aria-hidden="true"
          />
        ) : (
          <Search
            className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-content-tertiary pointer-events-none"
            aria-hidden="true"
          />
        )}
        <input
          ref={setRefs}
          type="search"
          value={internal}
          onChange={(e) => handleChange(e.target.value)}
          placeholder={shownPlaceholder}
          className={cn(
            // It has its own clear button; the browser's would make two.
            "kg-input w-full pl-8 pr-8 py-1.5 text-sm [&::-webkit-search-cancel-button]:appearance-none",
            className,
          )}
          {...rest}
        />
        {shortcut && !internal && (
          <Kbd className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-content-tertiary pointer-coarse:hidden">{shortcut}</Kbd>
        )}
        {/* A 24 px target (WCAG 2.5.8); with no background it looks as the icon does. */}
        {internal && (
          <button
            type="button"
            onClick={handleClear}
            aria-label={t("common.clearSearch")}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 size-6 rounded flex items-center justify-center text-content-tertiary hover:text-content transition-colors"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    );
}
