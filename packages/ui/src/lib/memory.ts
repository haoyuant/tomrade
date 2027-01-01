import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { BrokenOf, LookAnswer, PersonalInput, PersonalPage, PersonalVerdict, Seen, Verdict } from "@tomradex/memory";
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
    mutationFn: ({ id, rev, verdict, seen }: { id: string; rev: string; verdict: Verdict; seen: Seen }) => invoke("memory.judge", projectId, id, rev, verdict, seen),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.memory.project(projectId) })
  });
};

/** The person's answer to a lesson that is due for another look. */
export const useLookAgain = (projectId: string) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, rev, answer, seen }: { id: string; rev: string; answer: LookAnswer; seen: Seen }) => invoke("memory.lookAgain", projectId, id, rev, answer, seen),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.memory.project(projectId) })
  });
};

/** What agents recorded lately, by the conversation it came from. */
export const useMemoryRecorded = (projectId: string) => useQuery({ queryKey: keys.memory.recorded(projectId), queryFn: () => invoke("memory.recorded", projectId) });

export const useTakeBackMemory = (projectId: string) => {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (session: string) => invoke("memory.takeBack", projectId, session), onSettled: () => void qc.invalidateQueries({ queryKey: keys.memory.project(projectId) }) });
};

/** What the person has every agent of theirs know, whatever the project. */
export const usePersonal = () => useQuery({ queryKey: keys.memory.personal, queryFn: () => invoke("memory.personal") });

export type PersonalChange =
  | { do: "save"; id: string | null; rev: string | null; input: PersonalInput }
  | { do: "judge"; id: string; rev: string; verdict: PersonalVerdict }
  | { do: "remove"; id: string; rev: string }
  | { do: "putBack"; id: string };

function change(it: PersonalChange): Promise<PersonalPage> {
  switch (it.do) {
    case "save": return invoke("memory.savePersonal", it.id, it.rev, it.input);
    case "judge": return invoke("memory.judgePersonal", it.id, it.rev, it.verdict);
    case "remove": return invoke("memory.removePersonal", it.id, it.rev);
    case "putBack": return invoke("memory.putBackPersonal", it.id);
  }
}

export function useChangePersonal() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: change, onSettled: () => void qc.invalidateQueries({ queryKey: keys.memory.personal }) });
}

/** Has a copy kept in a place of the person's, or no more. */
export function useChoosePlace() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (to: { id: string; folder: string | null; agreed: boolean }) => invoke("memory.choosePlace", to.id, to.folder, to.agreed), onSettled: () => void qc.invalidateQueries({ queryKey: keys.memory.personal }) });
}

/** Reads the person's instructions to their agents outside Tomrade: only as they press for it. */
export const usePersonalElsewhere = () => useMutation({ mutationFn: () => invoke("memory.personalElsewhere") });

export function useForgetLessons() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (projectId: string | null) => invoke("memory.forgetLessons", projectId), onSettled: () => void qc.invalidateQueries({ queryKey: keys.memory.personal }) });
}
