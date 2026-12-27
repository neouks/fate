"use client"

import * as React from "react"
import { Switch as SwitchPrimitive } from "radix-ui"
import { CheckIcon, MinusIcon } from "lucide-react"

import { cn } from "@/lib/utils"

function Switch({
  className,
  size = "default",
  ...props
}: React.ComponentProps<typeof SwitchPrimitive.Root> & {
  size?: "sm" | "default"
}) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      data-size={size}
      className={cn(
        "peer group/switch relative inline-flex shrink-0 cursor-pointer items-center rounded-full bg-input p-0.5 align-middle shadow-xs inset-ring inset-ring-foreground/10 transition-colors duration-150 outline-none after:absolute after:top-1/2 after:left-1/2 after:size-11 after:-translate-x-1/2 after:-translate-y-1/2 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background aria-invalid:ring-3 aria-invalid:ring-destructive/30 data-[state=checked]:bg-primary disabled:cursor-not-allowed disabled:opacity-45 motion-reduce:transition-none",
        size === "sm" ? "h-4 w-7" : "h-5 w-9",
        className
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className={cn(
          "pointer-events-none grid shrink-0 place-items-center rounded-full bg-background text-muted-foreground shadow-xs ring-1 ring-foreground/10 transition-[transform,background-color] duration-150 ease-out data-[state=checked]:bg-primary-foreground data-[state=checked]:text-primary motion-reduce:transition-none",
          size === "sm" ? "size-3 data-[state=checked]:translate-x-3" : "size-4 data-[state=checked]:translate-x-4"
        )}
      >
        <CheckIcon aria-hidden="true" strokeWidth={3} className="col-start-1 row-start-1 size-2.5 opacity-0 group-data-[state=checked]/switch:opacity-100" />
        <MinusIcon aria-hidden="true" strokeWidth={2.5} className="col-start-1 row-start-1 size-2.5 group-data-[state=checked]/switch:opacity-0" />
      </SwitchPrimitive.Thumb>
    </SwitchPrimitive.Root>
  )
}

export { Switch }
