import { cn } from "@/lib/utils";

export interface ChoiceOption<T extends string> {
  value: T;
  label: string;
}

/** Answers side by side, one of them picked. Radio buttons underneath, so arrow keys work. */
export function Choice<T extends string>({ name, options, value, onChange, className }: { name: string; options: readonly ChoiceOption<T>[]; value: T | null; onChange: (value: T) => void; className?: string }) {
  return (
    <div className={cn("flex flex-wrap gap-2", className)}>
      {options.map((o) => (
        <label
          key={o.value}
          className={cn(
            "inline-flex min-h-10 cursor-pointer items-center rounded-lg border px-3.5 text-[13px] transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus",
            value === o.value ? "border-fg/50 bg-fg/[0.07] font-medium text-fg" : "border-line-strong text-fg-muted hover:text-fg"
          )}
        >
          <input type="radio" name={name} value={o.value} checked={value === o.value} onChange={() => onChange(o.value)} className="sr-only" />
          {o.label}
        </label>
      ))}
    </div>
  );
}
