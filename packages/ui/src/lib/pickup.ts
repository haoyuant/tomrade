import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PickupRuleInput, RecordKey } from "@tomradex/pickup";
import { invoke } from "./api";
import { keys } from "./queries";

/** The project's pickup rules, what they look at, and what stands in their way. */
export const usePickup = (projectId: string) => useQuery({ queryKey: keys.pickup.view(projectId), queryFn: () => invoke("pickup.view", projectId), retry: false });

export const usePickupRecords = (projectId: string, ruleId: string) => useQuery({ queryKey: keys.pickup.records(projectId, ruleId), queryFn: () => invoke("pickup.records", projectId, ruleId), retry: false });

export function usePickupActions(projectId: string) {
  const qc = useQueryClient();
  const onSettled = () => void qc.invalidateQueries({ queryKey: keys.pickup.all(projectId) });
  return {
    setOn: useMutation({ mutationFn: (on: boolean) => invoke("pickup.setOn", projectId, on), onSettled }),
    save: useMutation({ mutationFn: (rule: PickupRuleInput) => invoke("pickup.save", projectId, rule), onSettled }),
    remove: useMutation({ mutationFn: (ruleId: string) => invoke("pickup.remove", projectId, ruleId), onSettled }),
    replay: useMutation({ mutationFn: (ruleId: string) => invoke("pickup.replay", projectId, ruleId), onSettled }),
    stopReplay: useMutation({ mutationFn: () => invoke("pickup.stopReplay", projectId), onSettled }),
    mark: useMutation({ mutationFn: ({ key, wrong }: { key: RecordKey; wrong: boolean }) => invoke("pickup.mark", projectId, key, wrong), onSettled }),
    take: useMutation({ mutationFn: (key: RecordKey) => invoke("pickup.take", projectId, key), onSettled })
  };
}
