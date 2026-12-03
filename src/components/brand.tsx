import Image from "next/image";
import { cn } from "@/lib/utils";

/** The Big Think Capital "b" mark, taken from the official logo artwork. */
export function BrandMark({ className }: { className?: string }) {
  return (
    <Image
      src="/images/brand/btc-mark.png"
      alt=""
      width={160}
      height={256}
      priority
      aria-hidden
      className={cn("h-9 w-auto select-none", className)}
    />
  );
}

/**
 * Mark, divider and stacked wordmark, mirroring the official horizontal logo.
 * The wordmark is set in white so it stays legible on the navy UI.
 */
export function BrandLockup({ subtitle = "Rewards", className }: { subtitle?: string; className?: string }) {
  return (
    <div className={cn("flex items-center gap-2.5", className)}>
      <BrandMark className="h-10" />
      <span className="h-9 w-px bg-white/20" aria-hidden />
      <p className="font-display text-[12.5px] font-extrabold uppercase leading-[1.02] tracking-[0.01em] text-white">
        Big
        <br />
        Think
        <br />
        Capital
      </p>
      {subtitle && (
        <span className="ml-1.5 whitespace-nowrap rounded-full border border-[rgb(245_158_11/0.35)] bg-gold-soft px-2.5 py-1 text-[10px] font-bold uppercase tracking-[0.12em] text-gold-ink">
          {subtitle}
        </span>
      )}
    </div>
  );
}
