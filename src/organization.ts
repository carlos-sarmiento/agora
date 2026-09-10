import { z } from 'zod';
import { validateName, validateProject } from './names.js';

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
