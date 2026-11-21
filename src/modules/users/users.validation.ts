import { z } from 'zod';

export const DisplayName = z.string().trim().min(1).max(100);

export const UpdateProfileBody = z.strictObject({
  displayName: DisplayName.nullable(),
});
export type UpdateProfileBody = z.infer<typeof UpdateProfileBody>;
