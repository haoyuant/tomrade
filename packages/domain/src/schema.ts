import { z } from "zod";

export const itemKindSchema = z.enum(["ticket", "epic"]);
export const workTypeSchema = z.enum(["coding", "general"]);
export const itemStatusSchema = z.enum(["backlog", "todo", "doing", "verifying", "done", "cancelled"]);
// Agents read a bare 0–4 as "1 is most urgent" unless told otherwise.
export const prioritySchema = z.literal([0, 1, 2, 3, 4]).describe("0 none, 1 low, 2 medium, 3 high, 4 urgent — higher is more urgent");

export const listItemsFilterSchema = z.object({
  projectId: z.string().optional(),
  boardId: z.string().optional(),
  status: itemStatusSchema.optional(),
  kind: itemKindSchema.optional(),
  workType: workTypeSchema.optional(),
  priority: prioritySchema.optional(),
  label: z.string().optional(),
  parentId: z.string().nullable().optional().describe("The parent item's id or key, e.g. TOM-12; null for none"),
  search: z.string().optional()
});

export const fieldValueSchema = z.union([z.string(), z.number()]);

/** A key set to null clears the value. */
export const fieldsPatchSchema = z.record(z.string(), fieldValueSchema.nullable());

export const filterClauseSchema = z.object({
  field: z.string(),
  op: z.enum(["in", "not-in", "contains", "gte", "lte"]),
  values: z.array(fieldValueSchema.nullable())
});

export const sortKeySchema = z.object({ field: z.string(), dir: z.enum(["asc", "desc"]) });

export const createItemSchema = z.object({
  playbookId: z.string().min(1).nullable().optional(),
  title: z.string().min(1),
  body: z.string().nullable().optional(),
  kind: itemKindSchema.optional(),
  workType: workTypeSchema.optional(),
  status: itemStatusSchema.optional(),
  priority: prioritySchema.optional(),
  labels: z.array(z.string()).optional(),
  parentId: z.string().nullable().optional().describe("The parent item's id or key, e.g. TOM-12; null for none"),
  projectId: z.string().optional(),
  boardId: z.string().optional(),
  fields: fieldsPatchSchema.optional()
});

export const patchSchema = z.object({
  playbookId: z.string().min(1).nullable().optional(),
  title: z.string().optional(),
  body: z.string().nullable().optional(),
  kind: itemKindSchema.optional(),
  workType: workTypeSchema.optional(),
  status: itemStatusSchema.optional(),
  priority: prioritySchema.optional(),
  labels: z.array(z.string()).optional(),
  blocks: z.array(z.string()).optional().describe("Ids or keys of every item this one blocks, the ones that wait for it. The list replaces the old one: keep those it already has"),
  parentId: z.string().nullable().optional().describe("The parent item's id or key, e.g. TOM-12; null for none"),
  rank: z.number().optional(),
  boardId: z.string().optional().describe("Move the item to this workstream (list_workstreams)"),
  fields: fieldsPatchSchema.optional()
});
