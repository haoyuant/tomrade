import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { BrokenOf, Verdict } from "@tomradex/memory";
import { invoke } from "./api";
import { keys } from "./queries";

/** The project's rules as the person edits them. */
export const useRules = (projectId: string) => useQuery({ queryKey: keys.memory.rules(projectId), queryFn: () => invoke("memory.rules", projectId) });

/** `seen` is the text the editor began from: rules somebody else changed meanwhile are not written over. */
export const useSaveRules = (projectId: string) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ body, seen }: { body: string; seen: string }) => invoke("memory.setRules", projectId, body, seen),
    onSuccess: (saved) => qc.setQueryData(keys.memory.rules(projectId), saved),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.memory.project(projectId) })
  });
};

/** What of the project's memory waits for the person: not in force yet, or changed by another way than theirs. */
export const useMemoryWaiting = (projectId: string) => useQuery({ queryKey: keys.memory.waiting(projectId), queryFn: () => invoke("memory.waiting", projectId) });

export const useSettleMemory = (projectId: string) => {
  const qc = useQueryClient();
  return useMutation({ mutationFn: ({ id, yes, rev }: { id: string; yes: boolean; rev: string }) => invoke("memory.settle", projectId, id, yes, rev), onSettled: () => void qc.invalidateQueries({ queryKey: keys.memory.project(projectId) }) });
};

export const useDropBroken = (projectId: string, of: BrokenOf) => {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (seen: string) => invoke("memory.dropBroken", projectId, of, seen), onSettled: () => void qc.invalidateQueries({ queryKey: keys.memory.project(projectId) }) });
};

export const useLessons = (projectId: string) => useQuery({ queryKey: keys.memory.lessons(projectId), queryFn: () => invoke("memory.lessons", projectId) });

/** `rev`: of the lesson as the person read it. */
export const useJudgeLesson = (projectId: string) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, rev, verdict }: { id: string; rev: string; verdict: Verdict }) => invoke("memory.judge", projectId, id, rev, verdict),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.memory.project(projectId) })
  });
};

/** What agents recorded lately, by the conversation it came from. */
export const useMemoryRecorded = (projectId: string) => useQuery({ queryKey: keys.memory.recorded(projectId), queryFn: () => invoke("memory.recorded", projectId) });

export const useTakeBackMemory = (projectId: string) => {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (session: string) => invoke("memory.takeBack", projectId, session), onSettled: () => void qc.invalidateQueries({ queryKey: keys.memory.project(projectId) }) });
};
