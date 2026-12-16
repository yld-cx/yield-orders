"use client";

import { MAX_UINT256 } from "@yld-cx/sdk";
import { Minus, Plus } from "lucide-react";
import { Button } from "@yld-cx/ui/components/ui/button";

export function PositionId({
  label,
  index,
  onChange,
}: {
  label: string;
  index: bigint;
  onChange: (index: bigint) => void;
}) {
  return (
    <header className="mb-3 flex items-center justify-between gap-3">
      <p className="text-sm text-muted-foreground">{label}</p>
      <div
        className="flex shrink-0 items-center gap-2 text-sm"
        role="group"
        aria-label="Position ID"
      >
        <span className="whitespace-nowrap font-medium">Position ID</span>
        <div className="flex items-center gap-2">
          <Button
            size="icon-sm"
            variant="outline"
            aria-label="Previous Position ID"
            disabled={index === 0n}
            onClick={() => onChange(index - 1n)}
          >
            <Minus aria-hidden="true" />
          </Button>
          <output
            className="min-w-5 break-all text-center tabular-nums"
            aria-live="polite"
          >
            {(index + 1n).toString()}
          </output>
          <Button
            size="icon-sm"
            variant="outline"
            aria-label="Next Position ID"
            disabled={index === MAX_UINT256}
            onClick={() => onChange(index + 1n)}
          >
            <Plus aria-hidden="true" />
          </Button>
        </div>
      </div>
    </header>
  );
}
