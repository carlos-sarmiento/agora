import { z } from 'zod/v3';
import { validateName, validateProject } from './names.js';

/** Secondary metadata must never hide otherwise valid content. */
export function filterAdditionalProjects(value: unknown, known?: ReadonlySet<string>) {
  const values: unknown[] = Array.isArray(value) ? value : [];
  const valid = values.filter((name): name is string =>
    typeof name === 'string' && validateProject(name) && (!known || known.has(name)),
  );
  return {
    projects: [...new Set(valid)],
    discarded: value !== undefined && (!Array.isArray(value) || valid.length !== values.length),
  };
}

export const projectSchema = z
  .string()
  .refine(validateProject, 'Invalid project');
export const folderSchema = z
  .string()
  .max(500)
  .refine(
    (s) => s === '' || s.split('/').every(validateName),
    'Use slash-separated folder names',
  );
export const locationSchema = z
  .object({
    project: projectSchema,
    folder: folderSchema.default(''),
    name: z.string().refine(validateName, 'Invalid name'),
  })
  .strict();
export type Location = z.infer<typeof locationSchema>;
export const organizationSchema = z.object({
  locations: z.record(locationSchema).default({}),
  folders: z
    .array(z.object({ project: projectSchema, folder: folderSchema }))
    .default([]),
});
export type Organization = z.infer<typeof organizationSchema>;
