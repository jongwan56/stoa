import type { TodoEntry } from "@stoa/agent-core/transcript";
import { type Accessor, type Child, computed } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Circle, CircleCheck, CircleDot } from "@/ui/icons";
import { RUNNING_COLOR } from "../display/status-ring";

type TaskState = "done" | "running" | "waiting";

export function taskState(task: TodoEntry): TaskState {
  if (task.completed || task.status === "completed") return "done";
  return task.status === "in_progress" ? "running" : "waiting";
}

/**
 * One task of an agent's list: a muted check and struck-through text once done; the running dot
 * and the task's active form ("Running checks") in the foreground while in progress; a muted ring,
 * a status mark rather than a checkbox, while it waits.
 */
export function TaskRow(props: Accessor<{ task: TodoEntry }>): Child {
  const state = computed(() => taskState(props().task));
  const words = computed(() => {
    const { task } = props();
    return state() === "running" && task.activeForm ? task.activeForm : task.text;
  });
  return (
    <div class="flex min-w-0 flex-row items-center gap-2">
      {() => {
        switch (state()) {
          case "done":
            return <CircleCheck size={16} class="shrink-0 text-muted-foreground" />;
          case "running":
            return <CircleDot size={16} class="shrink-0" color={RUNNING_COLOR} />;
          default:
            return <Circle size={16} class="shrink-0 text-muted-foreground" />;
        }
      }}
      {/* An `auto` basis keeps the text's width in the panel's measure, so it is not cut short
          on a surface with room to spare. */}
      <span
        class={() =>
          cn(
            "min-w-0 flex-auto truncate text-ui",
            state() === "running" ? "text-foreground" : "text-muted-foreground",
            state() === "done" && "line-through",
          )
        }
      >
        {words}
      </span>
    </div>
  );
}
