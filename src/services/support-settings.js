import { z } from 'zod';

export const supportDefaults = { whatsappEnabled: false, whatsappNumber: '' };

// Accept common formatting, then store only international digits for wa.me.
const phone = z.string().trim().max(40)
  .regex(/^\+?[\d\s()-]*$/, 'Use an international phone number, not a URL.')
  .transform((value) => value.replace(/[\s()+-]/g, ''))
  .refine((value) => value === '' || /^[1-9]\d{7,14}$/.test(value),
    'Enter 8–15 digits including the country code, without a leading zero.');

export const supportSettingsSchema = z.object({
  whatsappEnabled: z.boolean(),
  whatsappNumber: phone,
}).strict().refine((value) => !value.whatsappEnabled || value.whatsappNumber !== '', {
  message: 'Add a WhatsApp number before enabling chat support.',
  path: ['whatsappNumber'],
});

export function publicSupportSettings(value) {
  const parsed = supportSettingsSchema.safeParse(value);
  if (!parsed.success || !parsed.data.whatsappEnabled) return { ...supportDefaults };
  return parsed.data;
}
