import { z } from "zod"

const file = z.object({
  name: z.string().regex(/^[A-Za-z0-9][\w.-]{0,90}\.(png|csv|txt|md|json)$/),
  size: z
    .number()
    .int()
    .nonnegative()
    .max(2 * 1024 ** 2),
})

/** The same bounded record is returned by the MCP tools and the history endpoint. */
export const analysisRun = z.object({
  id: z.string().regex(/^[a-f0-9]{32}$/),
  task_id: z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i),
  created_at: z.string(),
  status: z.enum(["completed", "failed", "timed_out", "cancelled"]),
  duration_ms: z.number().nonnegative(),
  label: z.string().max(512),
  partial: z.boolean(),
  cached: z.boolean(),
  script_path: z
    .string()
    .regex(/^script\/analysis-[0-9a-f]{16}\/analysis\.py$/)
    .nullish(),
  script_save_failed: z.boolean().optional(),
  files: z
    .array(file)
    .max(12)
    .refine(
      (files) =>
        new Set(files.map((item) => item.name)).size === files.length &&
        files.reduce((total, item) => total + item.size, 0) <= 6 * 1024 ** 2,
    ),
  source_count: z.number().int().nonnegative(),
})
export type AnalysisRun = z.infer<typeof analysisRun>
export type AnalysisFile = z.infer<typeof file>
