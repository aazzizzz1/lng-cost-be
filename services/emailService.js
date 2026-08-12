// Best-effort email side-channel for Capex Request notifications.
// IMPORTANT: Email is NEVER part of the core workflow — every function here
// swallows its own errors so a failed/unconfigured SMTP setup can never break
// the request/approval flow. Only @pgnlng.co.id recipients are emailed.
const nodemailer = require('nodemailer');

const EMAIL_ENABLED = process.env.EMAIL_NOTIFICATIONS_ENABLED === 'true';
const ALLOWED_DOMAIN = (process.env.EMAIL_ALLOWED_DOMAIN || '@pgnlng.co.id').toLowerCase();

let transporter = null;
const getTransporter = () => {
  if (transporter) return transporter;
  if (!process.env.SMTP_HOST) return null;
  const secure = process.env.SMTP_SECURE === 'true'; // true = implicit TLS (port 465)
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure,
    requireTLS: !secure, // STARTTLS on port 587 (e.g. Office365), mirrors PHPMailer ENCRYPTION_STARTTLS
    connectionTimeout: 30000,
    greetingTimeout: 30000,
    socketTimeout: 30000,
    auth: process.env.SMTP_USER
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
      : undefined,
  });
  return transporter;
};

/**
 * Fire-and-forget email send. Never throws.
 * Only sends when EMAIL_NOTIFICATIONS_ENABLED=true, SMTP is configured,
 * and the recipient belongs to the internal PGN LNG domain.
 */
exports.sendNotificationEmail = async ({ to, subject, text, html }) => {
  try {
    if (!EMAIL_ENABLED) return false;
    if (!to || !to.toLowerCase().endsWith(ALLOWED_DOMAIN)) return false;
    const t = getTransporter();
    if (!t) return false;

    await t.sendMail({
      from: process.env.SMTP_FROM || 'LNG Cost Engine <no_reply@pgnlng.co.id>',
      to,
      subject,
      text,
      html,
    });
    return true;
  } catch (err) {
    console.error('[EmailService] send failed (non-blocking):', err.message);
    return false;
  }
};
