import { z } from 'zod';
import { paginationQuery } from '../../utils/pagination';

export const ENQUIRY_STATUSES = ['NEW', 'DONE'] as const;
export const WEBSITE_SERVICES = [
  'Instagram Marketing',
  'YouTube Promotion',
  'Google Reviews',
  'Facebook Marketing',
  'Video Promotion',
  'Other',
] as const;

export const enquiryBody = z
  .object({
    name: z.string().trim().min(2, 'Enter your name').max(80),
    email: z.string().trim().toLowerCase().email('Enter a valid email').max(160),
    phone: z
      .string()
      .trim()
      .regex(/^\+?[0-9 -]{10,16}$/, 'Enter a valid phone number'),
    company: z.string().trim().max(120).optional(),
    service: z.enum(WEBSITE_SERVICES),
    message: z.string().trim().min(10, 'Write at least 10 letters').max(2000),
    /** Hidden field: people leave it empty, bots fill it in. */
    website: z.string().max(200).optional(),
  })
  .strict();
export type EnquiryBody = z.infer<typeof enquiryBody>;

export const adminEnquiriesQuery = paginationQuery.extend({ status: z.enum(ENQUIRY_STATUSES).optional() });
export type AdminEnquiriesQuery = z.infer<typeof adminEnquiriesQuery>;

export const idParam = z.object({ id: z.string().uuid() });
