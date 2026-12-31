import { useEffect, useState } from "react";
import type { AgentTask } from "@tomradex/agent";
import { useI18n, type MessageKey } from "~/lib/i18n";
import { duration } from "./format";

/** At most this many of a group's tasks are listed; the rest are counted. */
const TASKS_SHOWN = 4;

/**
 * What the agent has going besides its own reply: its subagents, then its background commands. It stays once the reply
 * is over, when nothing else says that the conversation is not stuck.
 */
export function TaskList({ tasks, running }: { tasks: AgentTask[]; running: boolean }) {
  const { t } = useI18n();
  const [, setTick] = useState(0);
  const any = tasks.length > 0;
  useEffect(() => {
    if (!any) return;
    const timer = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [any]);
  if (!any) return null;
  const group = (kind: AgentTask["kind"], label: MessageKey) => {
    const list = tasks.filter((task) => task.kind === kind);
    if (!list.length) return null;
    return (
      <div className="task-group" data-kind={kind}>
        <p className="working">
          {kind === "agent" && <span className="w-tick" />}
          <span className="num w-label">{t(label, { n: list.length })}</span>
        </p>
        <ul>
          {list.slice(0, TASKS_SHOWN).map((task) => (
            <li key={task.id}>
              <span className="task-title" title={task.title}>{task.title}</span>
              {task.doing && <span className="task-doing" title={task.doing}>{task.doing}</span>}
              <span className="num task-time">{duration(t, Date.now() - task.startedAt)}</span>
            </li>
          ))}
          {list.length > TASKS_SHOWN && <li className="task-more">{t("agentPanel.tasksMore", { n: list.length - TASKS_SHOWN })}</li>}
        </ul>
      </div>
    );
  };
  return (
    <section className="ai-tasks" aria-label={t("agentPanel.tasksLabel")} data-testid="ai-tasks">
      {group("agent", running ? "agentPanel.tasksAgents" : "agentPanel.tasksAwaited")}
      {group("other", "agentPanel.tasksOthers")}
      {!running && tasks.some((task) => task.kind === "agent") && <p className="task-hint">{t("agentPanel.tasksGoesOn")}</p>}
    </section>
  );
}
