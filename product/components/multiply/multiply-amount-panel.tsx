import type { ReactNode } from "react";
import { Metric } from "@/components/forms/financial-fields";

export function MultiplyAmountPanel({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-2 rounded-xl bg-muted/40 px-4 py-3 text-left">
      <Metric label={label} className="text-md">
        {children}
      </Metric>
    </div>
  );
}
