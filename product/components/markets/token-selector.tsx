"use client";
import { useId } from "react";
import { Import } from "lucide-react";
import { useDiscoveryTokens } from "@/hooks/use-token-metadata";
import { type NetworkSlug } from "@yld-cx/sdk/ethereum";
import type { Token } from "@yld-cx/sdk";
import { TokenIcon } from "./token-icon";
import { Input } from "@yld-cx/ui/components/ui/input";
import {
  Field,
  FieldLabel,
  FieldDescription,
} from "@yld-cx/ui/components/ui/field";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@yld-cx/ui/components/ui/select";
export function TokenSelector({
  label,
  network,
  value,
  onChange,
  token,
  includeToken,
}: {
  label: string;
  network: NetworkSlug;
  value: string;
  onChange: (address: string) => void;
  token?: Pick<Token, "symbol" | "imageUrl">;
  includeToken?: (address: string) => boolean;
}) {
  const id = useId(),
    { tokens } = useDiscoveryTokens(network);
  const options = includeToken
    ? tokens.filter(({ address }) => includeToken(address))
    : tokens;
  const inOptions = options.some((t) => t.address === value.toLowerCase());
  const items = [
    { value: "custom", label: "Import custom token" },
    ...options.map((t) => ({
      value: t.address,
      label: t.symbol,
    })),
  ];
  return (
    <Field className="my-4">
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Select
        items={items}
        value={inOptions ? value.toLowerCase() : "custom"}
        onValueChange={(next) => {
          if (next) onChange(next === "custom" ? "" : next);
        }}
      >
        <SelectTrigger
          id={id}
          aria-label={`${label} selection`}
          className="w-full"
        >
          {!inOptions ? (
            <Import aria-hidden="true" />
          ) : (
            token && <TokenIcon token={token} size={24} />
          )}
          <SelectValue />
        </SelectTrigger>
        <SelectContent alignItemWithTrigger={false}>
          <SelectItem value="custom">
            <Import aria-hidden="true" />
            Import custom token
          </SelectItem>
          {options.map((option) => (
            <SelectItem key={option.address} value={option.address}>
              <span aria-hidden="true" className="inline-flex shrink-0">
                <TokenIcon token={option} size={20} />
              </span>
              {option.symbol}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {!inOptions && (
        <Input
          aria-label={`${label} address`}
          placeholder="0x… token contract address"
          value={value}
          onChange={(event) => onChange(event.target.value.trim())}
          spellCheck={false}
          autoComplete="off"
        />
      )}
      {token && !inOptions && (
        <FieldDescription className="flex items-center gap-2">
          <TokenIcon token={token} size={20} />
          {token.symbol}
        </FieldDescription>
      )}
    </Field>
  );
}
