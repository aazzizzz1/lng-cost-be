const prisma = require('../config/db');

// GET /api/notifications  — current user's notifications (paginated, newest first)
exports.getAll = async (req, res) => {
  try {
    const { page = 1, limit = 20, unreadOnly } = req.query;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 20));

    const where = { userId: req.user.userId, ...(unreadOnly === 'true' ? { isRead: false } : {}) };

    const total = await prisma.notification.count({ where });
    const unreadCount = await prisma.notification.count({ where: { userId: req.user.userId, isRead: false } });

    const data = await prisma.notification.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (pageNum - 1) * limitNum,
      take: limitNum,
    });

    res.json({
      message: 'Notifications retrieved successfully.',
      data,
      unreadCount,
      pagination: { totalData: total, totalPages: Math.ceil(total / limitNum), currentPage: pageNum, limit: limitNum },
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch notifications', error: error.message });
  }
};

// PATCH /api/notifications/:id/read
exports.markRead = async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const existing = await prisma.notification.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ message: 'Notification not found' });
    if (existing.userId !== req.user.userId) return res.status(403).json({ message: 'Forbidden' });

    const updated = await prisma.notification.update({ where: { id }, data: { isRead: true } });
    res.json({ message: 'Notification marked as read.', data: updated });
  } catch (error) {
    res.status(400).json({ message: 'Failed to mark notification as read', error: error.message });
  }
};

// PATCH /api/notifications/read-all
exports.markAllRead = async (req, res) => {
  try {
    const result = await prisma.notification.updateMany({
      where: { userId: req.user.userId, isRead: false },
      data: { isRead: true },
    });
    res.json({ message: 'All notifications marked as read.', data: { count: result.count } });
  } catch (error) {
    res.status(400).json({ message: 'Failed to mark notifications as read', error: error.message });
  }
};
