import { ArrowDown, ArrowUp } from "lucide-react";
import { Button } from "@yld-cx/ui/components/ui/button";

type RangeBookRow = {
  key: string;
  price: string;
  direction?: "buy" | "sell";
  inGrid?: boolean;
  cells: readonly string[];
  select?: () => void;
};

export function RangeYieldBook({
  rows,
  columns,
  quote,
  count,
  onCount,
  onHigher,
  onLower,
  onInvert,
}: {
  rows: readonly RangeBookRow[];
  columns: readonly string[];
  quote: string;
  count: number;
  onCount: (count: number) => void;
  onHigher?: () => void;
  onLower?: () => void;
  onInvert: () => void;
}) {
  const grid =
    columns.length === 2
      ? "grid-cols-[1.15fr_1fr_1fr]"
      : "grid-cols-[1.15fr_1fr]";
  return (
    <div aria-label="Yield Book">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            onClick={onInvert}
            aria-label="Invert price display"
          >
            Price · {quote}
          </Button>
          <Button
            size="icon-xs"
            variant="outline"
            aria-label="Higher prices"
            disabled={!onHigher}
            onClick={onHigher}
          >
            <ArrowUp aria-hidden="true" />
          </Button>
          <Button
            size="icon-xs"
            variant="outline"
            aria-label="Lower prices"
            disabled={!onLower}
            onClick={onLower}
          >
            <ArrowDown aria-hidden="true" />
          </Button>
        </div>
        <div
          className="flex items-center gap-2"
          role="group"
          aria-label="Visible ticks"
        >
          <span>Ticks</span>
          <Button
            size="icon-xs"
            variant="outline"
            aria-label="Show fewer ticks"
            disabled={count <= 5}
            onClick={() => onCount(count - 1)}
          >
            −
          </Button>
          <output className="min-w-4 text-center tabular-nums">{count}</output>
          <Button
            size="icon-xs"
            variant="outline"
            aria-label="Show more ticks"
            disabled={count >= 32}
            onClick={() => onCount(count + 1)}
          >
            +
          </Button>
        </div>
      </div>
      <div className="overflow-hidden rounded-lg border font-mono text-xs tabular-nums">
        <div
          className={`grid ${grid} gap-2 border-b bg-muted/40 px-3 py-2 text-right text-muted-foreground`}
        >
          <span className="text-left">Price</span>
          {columns.map((column) => (
            <span key={column}>{column}</span>
          ))}
        </div>
        {rows.length === 0 && (
          <p className="px-3 py-4 text-muted-foreground">
            No ticks in this view.
          </p>
        )}
        {rows.map((row) => {
          const content = (
            <>
              <span className="flex min-w-0 items-center gap-2 text-left">
                <span
                  aria-hidden="true"
                  className={`h-4 w-0.5 shrink-0 rounded-full ${row.direction === "buy" ? "bg-current text-bid" : row.direction === "sell" ? "bg-current text-ask" : "bg-muted-foreground/30"}`}
                />
                {row.price}
                {row.inGrid && !row.direction && !row.select && (
                  <span className="sr-only">Linked tick</span>
                )}
              </span>
              {row.cells.map((cell, index) => (
                <span key={columns[index]} className="break-words">
                  {cell}
                </span>
              ))}
            </>
          );
          const background = row.inGrid
            ? "bg-primary/10 enabled:hover:bg-primary/15"
            : "enabled:hover:bg-accent";
          const classes = `grid ${grid} min-h-9 w-full items-center gap-2 border-b px-3 py-1.5 text-right last:border-b-0 ${background}`;
          return row.select ? (
            <button
              type="button"
              className={`${classes} focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring`}
              key={row.key}
              onClick={row.select}
              aria-pressed={!!row.direction}
              aria-label={`${row.price}, ${row.direction ?? (row.inGrid ? "linked, unselected" : "unselected")}`}
            >
              {content}
            </button>
          ) : (
            <div key={row.key} className={classes} aria-label={row.direction}>
              {content}
            </div>
          );
        })}
      </div>
    </div>
  );
}
