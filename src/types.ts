import { z } from "zod";

export const ActionButton = z.object({
  id: z.string().min(1),
  title: z.string().max(20),
});

export const ListRow = z.object({
  id: z.string().min(1),
  title: z.string().max(24),
  description: z.string().max(72),
});

export const ListSection = z.object({
  title: z.string(),
  rows: z.array(ListRow).min(1),
});

export const OutboundMessage = z
  .object({
    bodyText: z.string().min(1),
    buttons: z.array(ActionButton).max(3).optional(),
    listButtonLabel: z.string().optional(),
    listSections: z.array(ListSection).optional(),
  })
  .superRefine((msg, ctx) => {
    if (msg.listSections && !msg.listButtonLabel) {
      ctx.addIssue({
        code: "custom",
        message: "listButtonLabel is required when listSections is present",
      });
    }
  });

export type ActionButton = z.infer<typeof ActionButton>;
export type ListRow = z.infer<typeof ListRow>;
export type ListSection = z.infer<typeof ListSection>;
export type OutboundMessage = z.infer<typeof OutboundMessage>;

/** Convenience constructor: validates the partial before returning it. */
export function makeOutbound(partial: Partial<OutboundMessage>): OutboundMessage {
  return OutboundMessage.parse(partial);
}
