"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useNetwork } from "./providers";
import { BrandLogo } from "./brand-logo";
import { NetworkSelector } from "./network-selector";
import { Calculator, List, Menu, Sparkle } from "lucide-react";
import { networks, type NetworkSlug } from "@yld-cx/sdk/ethereum";
import { useMultiplyHref } from "@/components/multiply/use-multiply-href";
import { WalletConnect } from "@/components/wallet/wallet-connect";
import { isMultiplyPath } from "@/lib/multiply-route";
import { Button } from "@yld-cx/ui/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@yld-cx/ui/components/ui/sheet";

function HeaderNavigation({
  className,
  multiplyHref,
  onNavigate,
}: {
  className: string;
  multiplyHref: string;
  onNavigate?: () => void;
}) {
  const pathname = usePathname();
  const { setNetwork } = useNetwork();
  const routeNetwork = pathname.split("/")[2];
  const multiply = isMultiplyPath(pathname);

  return (
    <nav aria-label="Main navigation" className={className}>
      <Button
        render={<Link href="/" />}
        nativeButton={false}
        role="link"
        variant={pathname !== "/orders" && !multiply ? "secondary" : "ghost"}
        data-intent={pathname !== "/orders" && !multiply ? "term" : undefined}
        aria-current={pathname !== "/orders" && !multiply ? "page" : undefined}
        className="justify-start"
        onClick={onNavigate}
      >
        <Sparkle size={17} aria-hidden="true" />
        Yield
      </Button>
      <Button
        render={<Link href="/orders" />}
        nativeButton={false}
        role="link"
        variant={pathname === "/orders" ? "secondary" : "ghost"}
        data-intent={pathname === "/orders" ? "term" : undefined}
        aria-current={pathname === "/orders" ? "page" : undefined}
        className="justify-start"
        onClick={() => {
          if (networks.some((network) => network.slug === routeNetwork))
            setNetwork(routeNetwork as NetworkSlug);
          onNavigate?.();
        }}
      >
        <List size={17} aria-hidden="true" />
        Orders
      </Button>
      <Button
        render={<Link href={multiplyHref} />}
        nativeButton={false}
        role="link"
        variant={multiply ? "secondary" : "ghost"}
        data-intent={multiply ? "term" : undefined}
        aria-current={multiply ? "page" : undefined}
        className="justify-start"
        onClick={onNavigate}
      >
        <Calculator size={17} aria-hidden="true" />
        Multiply
      </Button>
    </nav>
  );
}

export function AppHeader() {
  const [menuOpen, setMenuOpen] = useState(false);
  const multiplyHref = useMultiplyHref();

  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 640px)");
    function closeOnDesktop(event: MediaQueryListEvent) {
      if (event.matches) setMenuOpen(false);
    }
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, []);

  return (
    <header className="sticky top-0 z-20 border-b bg-background/95 backdrop-blur">
      <div className="mx-auto flex min-h-16 max-w-[1380px] flex-wrap items-center gap-1.5 px-3 py-2 sm:gap-6 sm:px-6 sm:py-3 lg:px-9">
        <Link
          href="/"
          className="inline-flex shrink-0 items-center"
          aria-label="yld.cx home"
        >
          <BrandLogo />
        </Link>
        <HeaderNavigation
          className="hidden items-center gap-1 sm:flex"
          multiplyHref={multiplyHref}
        />
        <div className="ml-auto flex items-center gap-2">
          <NetworkSelector />
          <WalletConnect />
          <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
            <SheetTrigger
              render={
                <Button variant="outline" size="icon" className="sm:hidden" />
              }
              aria-label="Open navigation menu"
            >
              <Menu size={16} aria-hidden="true" />
            </SheetTrigger>
            <SheetContent>
              <SheetHeader>
                <SheetTitle>👑</SheetTitle>
                <SheetDescription className="sr-only">
                  Browse Yield markets and manage your Orders.
                </SheetDescription>
              </SheetHeader>
              <HeaderNavigation
                className="flex flex-col gap-2"
                multiplyHref={multiplyHref}
                onNavigate={() => setMenuOpen(false)}
              />
            </SheetContent>
          </Sheet>
        </div>
      </div>
    </header>
  );
}
