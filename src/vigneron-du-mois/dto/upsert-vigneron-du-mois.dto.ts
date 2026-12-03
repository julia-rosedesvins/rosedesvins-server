import { z } from 'zod';

export const UpsertVigneronDuMoisSchema = z.object({
  heading: z.string().optional(),
  paragraph: z.string().optional(),
  buttonLabel: z.string().optional(),
  buttonUrl: z.string().optional(),
  isActive: z.boolean().optional(),
});

export type UpsertVigneronDuMoisDto = z.infer<typeof UpsertVigneronDuMoisSchema>;
