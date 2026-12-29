import { useQuery } from "@tanstack/react-query";
import type { StorageStatus } from "@tomradex/storage";
import { invoke } from "./api";
import { useRepoStates } from "./codeLink";
import { useFilesInfo } from "./files";
import { codePlace, dataPlace, filesPlace, forSample, type Place } from "./places";
import { keys, useBoards, useProjects, useRepoCheckouts, useRepos, useStorageInfo } from "./queries";

/**
 * Where the three stand, from what this window already asks for. Asking the remote is `useStorageStatus`' to do, on the
 * page that shows it; here its last answer counts only while it is newer than what the project itself last told.
 */
export function usePlaces(projectId: string): Place[] {
  const info = useStorageInfo(projectId);
  const status = useQuery({ queryKey: keys.storageStatus(projectId), queryFn: (): Promise<StorageStatus> => invoke("storage.status", projectId), enabled: false });
  const files = useFilesInfo(projectId);
  const repos = useRepos(projectId);
  const boards = useBoards(projectId);
  const checkouts = useRepoCheckouts();
  const states = useRepoStates(projectId);
  const asked = status.data && status.dataUpdatedAt >= info.dataUpdatedAt ? status.data.state : undefined;
  const sample = !!useProjects().data?.find((p) => p.id === projectId)?.sample;
  const places = [dataPlace(info.data, asked ?? info.data?.state), codePlace(repos.data, boards.data, checkouts.data, states.data), filesPlace(files.data, info.data)];
  return sample ? places.map(forSample) : places;
}
