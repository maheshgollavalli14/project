import nodemailer, { Transporter } from 'nodemailer';
import { env } from '../config/env.js';
import { logger } from './logger.js';

export interface MailPayload {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface MailTransportAdapter {
  sendMail: (payload: MailPayload) => Promise<void>;
}

let testTransportOverride: MailTransportAdapter | null = null;
let cachedTransporter: Transporter | null = null;

/**
 * Allows automated tests to inject an in-memory transport adapter without using SMTP.
 */
export function setMailTransportOverride(adapter: MailTransportAdapter | null): void {
  testTransportOverride = adapter;
}

export function isMailerConfigured(): boolean {
  if (testTransportOverride) return true;
  return Boolean(
    env.SMTP_HOST?.trim() &&
      env.SMTP_USER?.trim() &&
      env.SMTP_PASS?.trim()
  );
}

function getTransporter(): Transporter | null {
  if (!isMailerConfigured() || testTransportOverride) {
    return null;
  }

  if (!cachedTransporter) {
    const port = env.SMTP_PORT || 587;
    const secure = env.SMTP_SECURE ?? port === 465;

    cachedTransporter = nodemailer.createTransport({
      host: env.SMTP_HOST!.trim(),
      port,
      secure,
      auth: {
        user: env.SMTP_USER!.trim(),
        pass: env.SMTP_PASS!.trim(),
      },
    });
  }

  return cachedTransporter;
}

export async function sendPasswordResetEmail(toEmail: string, resetUrl: string): Promise<void> {
  if (!isMailerConfigured()) {
    const err: any = new Error(
      'Email recovery service is not configured on this server. Please contact a contest administrator.'
    );
    err.statusCode = 503;
    err.code = 'EMAIL_SERVICE_UNAVAILABLE';
    throw err;
  }

  const fromAddress = env.SMTP_FROM?.trim() || env.SMTP_USER?.trim() || 'no-reply@codebreak.dev';
  const payload: MailPayload = {
    to: toEmail,
    subject: 'CODEBREAK Password Reset Request',
    text: [
      'You requested a password reset for your CODEBREAK account.',
      '',
      `Open the following single-use link (valid for 15 minutes) to set a new password:`,
      resetUrl,
      '',
      'If you did not request this reset, you can safely ignore this email.',
    ].join('\n'),
    html: [
      '<div style="font-family: Arial, sans-serif; color: #0f172a; line-height: 1.6;">',
      '<h2 style="color: #6d28d9;">CODEBREAK Password Reset</h2>',
      '<p>We received a request to reset the password for your CODEBREAK account.</p>',
      '<p>Click the button below to choose a new password. This link is single-use and expires in <strong>15 minutes</strong>.</p>',
      `<p style="margin: 24px 0;"><a href="${resetUrl}" style="background:#7c3aed;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold;">Reset Password</a></p>`,
      '<p style="font-size: 12px; color: #475569;">If you did not request a password reset, no action is needed and your current password remains unchanged.</p>',
      '</div>',
    ].join(''),
  };

  if (testTransportOverride) {
    await testTransportOverride.sendMail(payload);
    logger.info('Password reset email dispatched via test transport', 'Mailer');
    return;
  }

  const transporter = getTransporter();
  if (!transporter) {
    const err: any = new Error('Email transport unavailable.');
    err.statusCode = 503;
    err.code = 'EMAIL_SERVICE_UNAVAILABLE';
    throw err;
  }

  await transporter.sendMail({
    from: fromAddress,
    to: payload.to,
    subject: payload.subject,
    text: payload.text,
    html: payload.html,
  });

  logger.info('Password reset email sent', 'Mailer');
}
