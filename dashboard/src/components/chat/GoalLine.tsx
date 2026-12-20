import { Target } from "lucide-react";
import type { MirrorGoal } from "../../../../shared/mirror";
import { durationLabel } from "../../format";
import { useNow } from "../../store";

/** The goal a terminal's Claude works toward (`/goal`), above the composer for as long as it stands: its condition
 *  on one line (whole in the tooltip) and how long it has been going. */
export function GoalLine({ goal }: { goal: MirrorGoal }) {
  const now = useNow(60_000);
  return (
    <div className="flex items-center gap-2 rounded-md border border-border bg-muted/50 px-3 py-2 text-sm text-muted-foreground" title={goal.condition}>
      <Target className="size-3.5 flex-none" aria-hidden="true" />
      <span className="flex-none font-medium text-foreground/85">Goal</span>
      <span className="min-w-0 flex-1 truncate">{goal.condition}</span>
      <span className="flex-none text-xs tabular-nums">{durationLabel(now - goal.since)}</span>
    </div>
  );
}
