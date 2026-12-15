'use strict';
const express = require('express');
const { db, getSettings } = require('../db');
const { hashCode, requireAuth, requireStaff } = require('../auth');
const { nowIso, makeBarcode, toInt, normalizePhone, asyncHandler } = require('../util');
const { studentLeaderboard, studentWallet, studentRank, currentRange } = require('../stats');

const router = express.Router();

const isStaff = (user) => user && (user.role === 'admin' || user.role === 'supervisor');
const defaultCode = async () => (await getSettings()).default_code || '1234';

async function phoneTaken(phone, exceptId = null) {
  const row = await db.prepare('SELECT id FROM users WHERE phone = ?').get(phone);
  return !!row && row.id !== exceptId;
}

/**
 * إنشاء طالب: يُسجّل المشرف الاسم ورقم الجوال، ويُمنح الطالب الرمز المؤقت
 * ويُطلب منه تغييره عند أول دخول. الباركود يُولَّد تلقائياً للرصد.
 */
async function createStudent({ name, halaqaId, phone, mosqueId }) {
  const created = nowIso();
  const code = await defaultCode();
  const info = await db.prepare(`
    INSERT INTO users (phone, code_hash, must_change_code, role, name, halaqa_id, active, created_at, mosque_id)
    VALUES (?, ?, 1, 'student', ?, ?, 1, ?, ?)
    RETURNING id
  `).run(phone || null, hashCode(code), name, halaqaId || null, created, mosqueId);
  const id = Number(info.lastInsertRowid);
  const barcode = makeBarcode(id);
  await db.prepare('UPDATE users SET barcode = ? WHERE id = ?').run(barcode, id);
  return { id, name, phone: phone || null, barcode, code, halaqa_id: halaqaId || null, mosque_id: mosqueId };
}

/** الحلقة المختارة يجب أن تكون من المسجد الحالي؛ يعيد معرّفها أو null */
async function halaqaInMosque(value, mosqueId) {
  const id = toInt(value);
  if (!id) return null;
  const row = await db.prepare('SELECT id FROM halaqat WHERE id = ? AND mosque_id = ?').get(id, mosqueId);
  if (!row) {
    const error = new Error('الحلقة غير موجودة في هذا المسجد');
    error.status = 400;
    throw error;
  }
  return id;
}

// ---- listing -------------------------------------------------------------

router.get('/', requireStaff, asyncHandler(async (req, res) => {
  const period = req.query.period || 'week';
  const { from, to } = await currentRange(period, req.mosqueId);
  const halaqaId = req.query.halaqa ? toInt(req.query.halaqa) : null;
  let rows = await studentLeaderboard({ from, to, halaqaId, mosqueId: req.mosqueId });
  const totals = await db.prepare(`
    SELECT e.student_id,
           COALESCE(SUM(CASE WHEN e.points > 0 THEN e.points ELSE 0 END), 0) AS earned,
           COALESCE(SUM(e.points), 0) AS balance
      FROM point_entries e JOIN users u ON u.id = e.student_id
     WHERE u.mosque_id = ? GROUP BY e.student_id
  `).all(req.mosqueId);
  const byId = new Map(totals.map((t) => [t.student_id, t]));
  // من لم يغيّر الرمز المؤقت بعد — يظهر للمشرف فقط ولا يدخل في بيانات شاشات العرض
  const pending = new Set((await db.prepare(
    "SELECT id FROM users WHERE role = 'student' AND mosque_id = ? AND must_change_code = 1"
  ).all(req.mosqueId)).map((u) => u.id));
  rows = rows.map((row) => ({
    ...row,
    period_points: row.points,
    earned: byId.get(row.id)?.earned || 0,
    balance: byId.get(row.id)?.balance || 0,
    must_change_code: pending.has(row.id) ? 1 : 0
  }));
  const q = String(req.query.q || '').trim();
  if (q) {
    const needle = q.toLowerCase();
    rows = rows.filter((r) => r.name.toLowerCase().includes(needle)
      || (r.barcode || '').toLowerCase().includes(needle)
      || (r.phone || '').includes(needle));
  }
  res.json({ students: rows, period });
}));

// ---- profile -------------------------------------------------------------

router.get('/:id', requireAuth, asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (!isStaff(req.user) && req.user.id !== id) return res.status(403).json({ error: 'غير مصرح' });
  const student = await db.prepare(`
    SELECT u.id, u.name, u.phone, u.barcode, u.halaqa_id, u.active, u.created_at, u.must_change_code,
           h.name AS halaqa_name, h.teacher_name
      FROM users u LEFT JOIN halaqat h ON h.id = u.halaqa_id
     WHERE u.id = ? AND u.role = 'student' AND u.mosque_id = ?
  `).get(id, req.mosqueId);
  if (!student) return res.status(404).json({ error: 'الطالب غير موجود' });

  const entries = await db.prepare(`
    SELECT e.*, c.serial AS cheque_serial, c.type AS cheque_type
      FROM point_entries e LEFT JOIN cheques c ON c.id = e.cheque_id
     WHERE e.student_id = ? ORDER BY e.created_at DESC, e.id DESC LIMIT 80
  `).all(id);
  const cheques = await db.prepare('SELECT * FROM cheques WHERE student_id = ? ORDER BY id DESC LIMIT 30').all(id);
  const weekBoard = await studentLeaderboard({ ...(await currentRange('week', req.mosqueId)), mosqueId: req.mosqueId });
  res.json({
    student,
    wallet: await studentWallet(id),
    week_points: weekBoard.find((s) => s.id === id)?.points || 0,
    rank: await studentRank(id, 'week', req.mosqueId),
    entries,
    cheques: cheques.map((c) => ({ ...c, items: JSON.parse(c.items) }))
  });
}));

// ---- creation ------------------------------------------------------------

router.post('/', requireStaff, asyncHandler(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'اسم الطالب مطلوب' });
  let phone = null;
  if (String(req.body.phone || '').trim()) {
    phone = normalizePhone(req.body.phone);
    if (!phone) return res.status(400).json({ error: 'رقم الجوال غير صحيح، مثال: 0501234567' });
    if (await phoneTaken(phone)) return res.status(409).json({ error: 'رقم الجوال مسجَّل لحساب آخر' });
  }
  const halaqaId = await halaqaInMosque(req.body.halaqa_id, req.mosqueId);
  const student = await createStudent({ name, halaqaId, phone, mosqueId: req.mosqueId });
  res.status(201).json({ student });
}));

/**
 * إضافة دفعة: كل سطر «اسم الطالب, رقم الجوال» (الرقم اختياري).
 */
router.post('/bulk', requireStaff, asyncHandler(async (req, res) => {
  const halaqaId = await halaqaInMosque(req.body.halaqa_id, req.mosqueId);
  const lines = String(req.body.names || '').split('\n').map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return res.status(400).json({ error: 'أدخل أسماء الطلاب، سطر لكل طالب' });

  const created = [];
  const skipped = [];
  for (const line of lines) {
    const [rawName, rawPhone] = line.split(/[,،\t|]/);
    const name = String(rawName || '').trim();
    if (!name) continue;
    let phone = null;
    if (rawPhone && rawPhone.trim()) {
      phone = normalizePhone(rawPhone);
      if (!phone) { skipped.push({ line, reason: 'رقم جوال غير صحيح' }); continue; }
      if (await phoneTaken(phone)) { skipped.push({ line, reason: 'رقم الجوال مكرر' }); continue; }
    }
    created.push(await createStudent({ name, halaqaId, phone, mosqueId: req.mosqueId }));
  }
  if (!created.length) return res.status(400).json({ error: 'لم تتم إضافة أي طالب', skipped });
  res.status(201).json({ created, count: created.length, skipped });
}));

// ---- updates -------------------------------------------------------------

router.patch('/:id', requireAuth, asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const student = await db.prepare("SELECT * FROM users WHERE id = ? AND role = 'student' AND mosque_id = ?").get(id, req.mosqueId);
  if (!student) return res.status(404).json({ error: 'الطالب غير موجود' });
  const staff = isStaff(req.user);
  if (!staff && req.user.id !== id) return res.status(403).json({ error: 'غير مصرح' });
  if (!staff) return res.status(403).json({ error: 'تعديل البيانات من صلاحية المشرف' });

  const fields = [];
  const params = [];
  if (req.body.name !== undefined) { fields.push('name = ?'); params.push(String(req.body.name).trim()); }
  if (req.body.halaqa_id !== undefined) { fields.push('halaqa_id = ?'); params.push(await halaqaInMosque(req.body.halaqa_id, req.mosqueId)); }
  if (req.body.active !== undefined) { fields.push('active = ?'); params.push(req.body.active ? 1 : 0); }
  if (req.body.phone !== undefined) {
    const raw = String(req.body.phone || '').trim();
    let phone = null;
    if (raw) {
      phone = normalizePhone(raw);
      if (!phone) return res.status(400).json({ error: 'رقم الجوال غير صحيح، مثال: 0501234567' });
      if (await phoneTaken(phone, id)) return res.status(409).json({ error: 'رقم الجوال مسجَّل لحساب آخر' });
    }
    fields.push('phone = ?');
    params.push(phone);
  }
  if (!fields.length) return res.status(400).json({ error: 'لا يوجد تعديل' });
  params.push(id);
  await db.prepare(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`).run(...params);
  res.json({
    ok: true,
    student: await db.prepare('SELECT id, name, phone, halaqa_id, active, barcode FROM users WHERE id = ?').get(id)
  });
}));

/**
 * إعادة رموز عدة طلاب دفعة واحدة إلى الرمز المؤقت؛ كل طالب يُطلب منه رمز جديد عند دخوله.
 * الطلاب من خارج المسجد الحالي يُتجاهلون.
 */
router.post('/reset-codes', requireStaff, asyncHandler(async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body.ids) ? req.body.ids : []).map(toInt).filter(Boolean))];
  if (!ids.length) return res.status(400).json({ error: 'اختر طالباً واحداً على الأقل' });
  const code = await defaultCode();
  const hash = hashCode(code);
  let count = 0;
  for (const id of ids) {
    const student = await db.prepare("SELECT id FROM users WHERE id = ? AND role = 'student' AND mosque_id = ?").get(id, req.mosqueId);
    if (!student) continue;
    await db.prepare('UPDATE users SET code_hash = ?, must_change_code = 1 WHERE id = ?').run(hash, id);
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    count += 1;
  }
  if (!count) return res.status(404).json({ error: 'لم يُعثر على الطلاب المحددين' });
  res.json({ ok: true, code, count });
}));

/** إعادة الرمز إلى الرمز المؤقت وإجبار الطالب على تغييره عند الدخول */
router.post('/:id/reset-code', requireStaff, asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const student = await db.prepare("SELECT * FROM users WHERE id = ? AND role = 'student' AND mosque_id = ?").get(id, req.mosqueId);
  if (!student) return res.status(404).json({ error: 'الطالب غير موجود' });
  const code = await defaultCode();
  await db.prepare('UPDATE users SET code_hash = ?, must_change_code = 1 WHERE id = ?').run(hashCode(code), id);
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  res.json({ ok: true, code });
}));

router.delete('/:id', requireStaff, asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const student = await db.prepare("SELECT id FROM users WHERE id = ? AND role = 'student' AND mosque_id = ?").get(id, req.mosqueId);
  if (!student) return res.status(404).json({ error: 'الطالب غير موجود' });
  const hasEntries = await db.prepare('SELECT 1 FROM point_entries WHERE student_id = ? LIMIT 1').get(id);
  if (hasEntries) {
    await db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(id);
    return res.json({ ok: true, archived: true });
  }
  await db.prepare("DELETE FROM users WHERE id = ? AND role = 'student'").run(id);
  res.json({ ok: true, deleted: true });
}));

module.exports = { router, createStudent };
