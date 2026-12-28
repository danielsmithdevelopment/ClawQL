"use client";

import { useRef } from "react";

import { cn } from "@/lib/utils";

export type TabItem<T extends string> = {
  readonly id: T;
  readonly label: string;
  readonly count?: number;
};

export function TabBar<T extends string>({
  tabs,
  value,
  onChange,
  testIdPrefix,
  ariaLabel = "Section tabs",
}: {
  tabs: readonly TabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  testIdPrefix?: string;
  ariaLabel?: string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);

  const focusTab = (index: number) => {
    const wrapped = (index + tabs.length) % tabs.length;
    const item = tabs[wrapped];
    if (!item) return;
    onChange(item.id);
    refs.current[wrapped]?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className="mb-5 flex flex-wrap gap-2 border-b border-slate-200 text-sm sm:gap-4"
    >
      {tabs.map((tab, index) => {
        const selected = value === tab.id;
        return (
          <button
            key={tab.id}
            ref={(el) => {
              refs.current[index] = el;
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(tab.id)}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight") {
                event.preventDefault();
                focusTab(index + 1);
              } else if (event.key === "ArrowLeft") {
                event.preventDefault();
                focusTab(index - 1);
              } else if (event.key === "Home") {
                event.preventDefault();
                focusTab(0);
              } else if (event.key === "End") {
                event.preventDefault();
                focusTab(tabs.length - 1);
              }
            }}
            data-testid={testIdPrefix ? `${testIdPrefix}-${tab.id}` : undefined}
            className={cn(
              "inline-flex min-h-11 items-center border-b-2 px-1.5 pb-1 font-medium transition-colors",
              selected
                ? "border-slate-900 text-slate-900"
                : "border-transparent text-slate-500 hover:text-slate-800"
            )}
          >
            {tab.label}
            {tab.count != null ? ` ${tab.count}` : ""}
          </button>
        );
      })}
    </div>
  );
}
