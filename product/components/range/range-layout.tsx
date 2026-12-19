import type { ReactNode } from "react";
import { Field } from "@yld-cx/ui/components/ui/field";
import { Skeleton } from "@yld-cx/ui/components/ui/skeleton";

export function RangePanels({ children }: { children: ReactNode }) {
  return (
    <div
      data-slot="range-panels"
      className="grid items-start gap-4 lg:grid-cols-2"
    >
      {children}
    </div>
  );
}

export function RangePanel({
  children,
  label,
}: {
  children: ReactNode;
  label?: string;
}) {
  return (
    <section
      aria-label={label}
      className="flex min-w-0 flex-col gap-4 rounded-3xl border border-white/10 bg-linear-to-b from-emerald-950/25 to-card px-4 py-6 shadow-xl sm:px-7"
    >
      {children}
    </section>
  );
}

function FieldSkeleton() {
  return (
    <Field aria-hidden="true">
      <Skeleton className="h-5 max-w-28 motion-reduce:animate-none" />
      <Skeleton className="h-8 motion-reduce:animate-none" />
    </Field>
  );
}

export function RangeLoading({
  label,
  networkGuard,
}: {
  label: string;
  networkGuard: ReactNode;
}) {
  return (
    <>
      <p role="status" className="sr-only">
        {label}
      </p>
      <RangePanels>
        <RangePanel>
          <FieldSkeleton />
          <Skeleton className="h-8 motion-reduce:animate-none" />
          <Skeleton className="h-96 motion-reduce:animate-none" />
        </RangePanel>
        <RangePanel>
          <FieldSkeleton />
          <FieldSkeleton />
          <Skeleton className="h-20 motion-reduce:animate-none" />
          <Skeleton className="h-8 motion-reduce:animate-none" />
          {networkGuard}
        </RangePanel>
      </RangePanels>
    </>
  );
}
