// In-app notifications for the Capex Request workflow.
// Email is only a best-effort side channel (see emailService.js) — the
// in-app Notification row is always the source of truth and is created
// synchronously; the email send never blocks or throws back to the caller.
const prisma = require('../config/db');
const { sendNotificationEmail } = require('./emailService');

/**
 * Create a notification for a single user and (best-effort) email them.
 * Pass `sendEmail: false` to skip the email side-channel entirely (the in-app
 * Notification row is still created) — used for high-frequency events like
 * comments so an active discussion thread doesn't flood people's inboxes.
 */
const notifyUser = async ({ userId, requestId, type, message, emailSubject, sendEmail = true }) => {
  try {
    const notif = await prisma.notification.create({
      data: { userId, requestId: requestId ?? null, type, message },
    });

    if (!sendEmail) return notif;

    // Best-effort email — do not await-block the caller on SMTP latency/failures.
    prisma.user
      .findUnique({ where: { id: userId }, select: { email: true } })
      .then((user) => {
        if (!user?.email) return;
        return sendNotificationEmail({
          to: user.email,
          subject: emailSubject || `[Capex Request ENERGIS] ${type}`,
          text: message,
        });
      })
      .then((sent) => {
        if (sent) {
          prisma.notification.update({ where: { id: notif.id }, data: { emailSent: true } }).catch(() => {});
        }
      })
      .catch((err) => console.error('[NotificationService] email side-effect failed:', err.message));

    return notif;
  } catch (err) {
    console.error('[NotificationService] notifyUser failed:', err.message);
    return null;
  }
};
exports.notifyUser = notifyUser;

/**
 * Notify several userIds (deduplicated, skips null/undefined) with the same message.
 * `sendEmail` is forwarded to notifyUser for every recipient (see notifyUser above).
 */
exports.notifyUsers = async ({ userIds, requestId, type, message, emailSubject, sendEmail = true }) => {
  const uniqueIds = [...new Set((userIds || []).filter(Boolean))];
  return Promise.all(
    uniqueIds.map((userId) => notifyUser({ userId, requestId, type, message, emailSubject, sendEmail }))
  );
};

/**
 * Resolve all users of one or more roles (e.g. notify every 'kadep' when a request is submitted).
 */
exports.getUserIdsByRole = async (roles) => {
  const list = Array.isArray(roles) ? roles : [roles];
  const users = await prisma.user.findMany({ where: { role: { in: list } }, select: { id: true } });
  return users.map((u) => u.id);
};
