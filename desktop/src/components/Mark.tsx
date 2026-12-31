import { Alert02Icon, HourglassIcon, Tick02Icon, UnavailableIcon } from "@hugeicons/core-free-icons";
import { cn } from "cn";
import type { SurfaceWord } from "../model";
import { Icon } from "./Icon";

export type Tone = "ok" | "waiting" | "problem" | "off";
const MARKS = {
  ok: { icon: Tick02Icon, colour: "text-ok" }, waiting: { icon: HourglassIcon, colour: "text-waiting" },
  problem: { icon: Alert02Icon, colour: "text-destructive" }, off: { icon: UnavailableIcon, colour: "text-muted-foreground" },
} as const;

/** How something is, by shape and colour. The words beside it say it too. */
export function Mark({ tone, className }: { tone: Tone; className?: string }) {
  return <Icon icon={MARKS[tone].icon} className={cn(MARKS[tone].colour, className)} />;
}

export const toneOf = (word: SurfaceWord | undefined): Tone => word === "Working" ? "ok" : word === "Reconnecting" ? "waiting" : word === "Needs you" ? "problem" : "off";
