import { z } from 'zod';

/** The certificate each mail listener presents: GET /admin/email-settings/ssl-status. */
export const mailListenerKindSchema = z.enum([
  'smtp', // 25, STARTTLS
  'submissions', // 465, implicit TLS
  'submission', // 587, STARTTLS
  'imap', // 143, STARTTLS
  'imaps', // 993, implicit TLS
  'pop3s', // 995, implicit TLS
  'managesieve', // 4190, STARTTLS
  'webmail-https', // 443, the webmail site behind the ingress
]);
export type MailListenerKind = z.infer<typeof mailListenerKindSchema>;

export const mailCertInfoSchema = z.object({
  subject: z.string(),
  issuer: z.string(),
  subjectAlternativeNames: z.array(z.string()),
  notBefore: z.string(),
  notAfter: z.string(),
  daysUntilExpiry: z.number(),
  serialNumber: z.string(),
  fingerprintSha256: z.string(),
});
export type MailCertInfo = z.infer<typeof mailCertInfoSchema>;

export const mailListenerStatusSchema = z.object({
  listener: mailListenerKindSchema,
  port: z.number(),
  /** SNI host name used for the probe. */
  host: z.string(),
  tlsMode: z.enum(['implicit', 'starttls']),
  connected: z.boolean(),
  tlsProtocol: z.string().nullable(),
  cipher: z.string().nullable(),
  cert: mailCertInfoSchema.nullable(),
  error: z.string().nullable(),
  durationMs: z.number(),
});
export type MailListenerStatus = z.infer<typeof mailListenerStatusSchema>;

export const mailSslStatusResponseSchema = z.object({
  host: z.string(),
  webmailHost: z.string().nullable(),
  listeners: z.array(mailListenerStatusSchema),
  cachedTtlMs: z.number(),
});
export type MailSslStatusResponse = z.infer<typeof mailSslStatusResponseSchema>;
