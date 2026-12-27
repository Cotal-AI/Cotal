import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import { Loading03Icon } from "@hugeicons/core-free-icons";
import { cn } from "cn";

export type { IconSvgElement };

/** A Hugeicons free icon in the stroke the rest of Cotal uses. The words beside it carry the meaning. */
export function Icon({ icon, size = 16, className }: { icon: IconSvgElement; size?: 14 | 16 | 18 | 20; className?: string }) {
  return <HugeiconsIcon icon={icon} size={size} strokeWidth={1.75} className={cn("shrink-0", className)} aria-hidden="true" />;
}

export function Spinner({ size = 16, className }: { size?: 14 | 16; className?: string }) {
  return <Icon icon={Loading03Icon} size={size} className={cn("animate-spin motion-reduce:animate-none", className)} />;
}
