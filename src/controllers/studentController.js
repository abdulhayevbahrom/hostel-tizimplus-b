import mongoose from 'mongoose'
import { BlacklistEntry } from '../models/BlacklistEntry.js'
import { ContractInstallment } from '../models/ContractInstallment.js'
import { Faculty } from '../models/Faculty.js'
import { Payment } from '../models/Payment.js'
import { Room } from '../models/Room.js'
import { Student } from '../models/Student.js'
import { StudentContract } from '../models/StudentContract.js'
import { University } from '../models/University.js'
import { ApiResponse } from '../utils/response.js'
import { uploadImages } from '../utils/imgbb.js'
import { parsePaymentDate, paymentTimingDetails, periodKeyInTashkent, tashkentDayStart, tashkentDayEnd } from '../utils/paymentTime.js'
import { contractExpiryRange } from '../utils/contractExpiry.js'
import { studentContractController } from './studentContractController.js'
import { reserveRoomBed } from '../services/roomBeds.js'
import { buildContractInstallments } from '../utils/contractPayment.js'

class StudentController {
  history = async (req, res, next) => {
    try {
      const now = new Date()
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate())
      const activeStudentIds = await StudentContract.distinct('student', { status: 'active', endDate: { $gte: todayStart } })
      const contractFilter = { student: { $nin: activeStudentIds }, $or: [{ status: { $in: ['completed', 'cancelled'] } }, { status: 'active', endDate: { $lt: todayStart } }] }
      if (/^\d{4}-\d{2}$/.test(String(req.query.month || ''))) {
        const start = new Date(`${req.query.month}-01T00:00:00`)
        const end = new Date(start.getFullYear(), start.getMonth() + 1, 1)
        contractFilter.$and = [{ $or: [{ cancelledAt: { $gte: start, $lt: end } }, { cancelledAt: null, endDate: { $gte: start, $lt: end } }] }]
      }
      const contracts = await StudentContract.find(contractFilter)
        .populate({ path: 'student', select: 'fullName phone parentPhone photo university faculty course gender jshr', populate: [{ path: 'university', select: 'name shortName' }, { path: 'faculty', select: 'name' }] })
        .populate('room', 'roomNumber block floor')
        .sort({ endDate: -1, cancelledAt: -1 })
      const latestMap = new Map()
      contracts.filter((item) => item.student).forEach((item) => { if (!latestMap.has(item.student.id)) latestMap.set(item.student.id, item) })
      const latestByStudent = [...latestMap.values()]
      const search = String(req.query.search || '').trim().toLowerCase()
      let rows = search ? latestByStudent.filter((item) => `${item.student.fullName} ${item.student.phone} ${item.student.jshr} ${item.room?.block || ''} ${item.room?.roomNumber || ''} ${item.contractNumber}`.toLowerCase().includes(search)) : latestByStudent
      const total = rows.length
      const limit = 25
      const totalPages = Math.max(1, Math.ceil(total / limit))
      const page = Math.min(Math.max(1, Number.parseInt(req.query.page, 10) || 1), totalPages)
      rows = rows.slice((page - 1) * limit, page * limit).map((contract) => ({ student: contract.student, contract }))
      return ApiResponse.ok(res, { rows, summary: { total }, pagination: { page, limit, total, totalPages } })
    } catch (error) { return next(error) }
  }

  cleanPayload(body) {
    const normalizePhone = (value) => String(value || '').replace(/\D/g, '').replace(/^998(?=\d{9}$)/, '')
    return {
      fullName: String(body.fullName || '').trim(),
      phone: normalizePhone(body.phone),
      gender: body.gender,
      parentPhone: normalizePhone(body.parentPhone),
      university: body.university,
      faculty: body.faculty,
      address: String(body.address || '').trim(),
      note: String(body.note || '').trim(),
      course: Number(body.course),
      educationType: ['daytime', 'evening', 'extramural', 'employed'].includes(body.educationType) ? body.educationType : 'daytime',
      hasTemporaryRegistration: body.hasTemporaryRegistration === true || body.hasTemporaryRegistration === 'true',
      temporaryRegistrationMonths: body.hasTemporaryRegistration === true || body.hasTemporaryRegistration === 'true' ? Number(body.temporaryRegistrationMonths) : null,
      studentStatus: ['green', 'warning', 'red'].includes(body.studentStatus) ? body.studentStatus : 'green',
      hasTaxContract: body.hasTaxContract === true || body.hasTaxContract === 'true',
      taxContractType: body.hasTaxContract === true || body.hasTaxContract === 'true' ? String(body.taxContractType || '') : '',
      disciplinaryStatus: body.disciplinaryStatus || 'clear',
      disciplinaryNote: body.disciplinaryStatus === 'blacklisted' ? String(body.disciplinaryNote || '').trim() : '',
      disabilityStatus: body.disabilityStatus || 'none',
      jshr: String(body.jshr || '').replace(/\D/g, '') || undefined,
      passportSeries: String(body.passportSeries || '').trim().toUpperCase() || undefined,
      passportNumber: String(body.passportNumber || '').replace(/\D/g, '') || undefined,
    }
  }

  validateConditionalFields(payload, res) {
    if (payload.hasTemporaryRegistration && (!Number.isInteger(payload.temporaryRegistrationMonths) || payload.temporaryRegistrationMonths < 1 || payload.temporaryRegistrationMonths > 12)) return ApiResponse.badRequest(res, 'Vaqtinchalik propiska muddatini 1 dan 12 oygacha kiriting')
    if (payload.hasTaxContract && !['student_contract', 'standard_contract'].includes(payload.taxContractType)) return ApiResponse.badRequest(res, 'Soliq shartnomasi turini tanlang')
    return null
  }

  async resolveEducation(payload, req, res) {
    const universityValue = String(payload.university || '').trim()
    const facultyValue = String(payload.faculty || '').trim()
    if (!universityValue) {
      payload.university = null
      payload.faculty = null
      return null
    }
    if (universityValue.length > 150) return ApiResponse.badRequest(res, 'Universitet nomi 150 ta belgidan oshmasin')
    if (facultyValue.length > 150) return ApiResponse.badRequest(res, 'Fakultet nomi 150 ta belgidan oshmasin')

    let university = mongoose.isValidObjectId(universityValue) ? await University.findById(universityValue) : null
    if (!university) {
      const escapedName = universityValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      university = await University.findOne({ name: { $regex: `^${escapedName}$`, $options: 'i' } })
    }
    if (!university) {
      try { university = await University.create({ name: universityValue, shortName: '' }) }
      catch (error) {
        if (error?.code !== 11000) throw error
        university = await University.findOne({ name: universityValue })
      }
      req.app.get('io')?.emit('directories:changed', { resource: 'universities', action: 'created', id: university.id })
    }

    if (!facultyValue) {
      payload.university = university._id
      payload.faculty = null
      return null
    }

    let faculty = mongoose.isValidObjectId(facultyValue) ? await Faculty.findOne({ _id: facultyValue, university: university._id }) : null
    if (!faculty) {
      const escapedName = facultyValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      faculty = await Faculty.findOne({ university: university._id, name: { $regex: `^${escapedName}$`, $options: 'i' } })
    }
    if (!faculty) {
      try { faculty = await Faculty.create({ name: facultyValue, university: university._id }) }
      catch (error) {
        if (error?.code !== 11000) throw error
        faculty = await Faculty.findOne({ university: university._id, name: facultyValue })
      }
      req.app.get('io')?.emit('directories:changed', { resource: 'faculties', action: 'created', id: faculty.id })
    }

    payload.university = university._id
    payload.faculty = faculty._id
    return null
  }

  emitChange(req, action, student) {
    req.app.get('io')?.emit('students:changed', { action, studentId: student?.id || student?._id?.toString(), occurredAt: new Date().toISOString() })
  }

  findBlacklist(payload) {
    const identities = []
    if (payload.jshr) identities.push({ jshr: payload.jshr })
    if (payload.passportSeries && payload.passportNumber) identities.push({ passportSeries: payload.passportSeries, passportNumber: payload.passportNumber })
    return identities.length ? BlacklistEntry.findOne({ active: true, $or: identities }) : null
  }

  async syncBlacklist(student, session = null) {
    const identity = { jshr: student.jshr, passportSeries: student.passportSeries, passportNumber: student.passportNumber }
    const identities = [{ sourceStudent: student._id }]
    if (student.jshr) identities.push({ jshr: student.jshr })
    if (student.passportSeries && student.passportNumber) identities.push({ passportSeries: student.passportSeries, passportNumber: student.passportNumber })
    const entry = await BlacklistEntry.findOne({ $or: identities }).session(session)
    if (student.disciplinaryStatus === 'blacklisted') {
      if (entry) {
        entry.set({ ...identity, reason: student.disciplinaryNote, sourceStudent: student._id, active: true })
        await entry.save({ session })
      } else await BlacklistEntry.create([{ ...identity, reason: student.disciplinaryNote, sourceStudent: student._id, active: true }], { session })
    } else if (entry?.sourceStudent?.toString() === student.id) {
      entry.active = false
      await entry.save({ session })
    }
  }

  checkBlacklist = async (req, res, next) => {
    try {
      const jshr = String(req.query.jshr || '').replace(/\D/g, '')
      const passport = String(req.query.passport || '').replace(/\s/g, '').toUpperCase()
      const passportSeries = passport.slice(0, 2)
      const passportNumber = passport.slice(2)
      const conditions = []
      if (/^\d{14}$/.test(jshr)) conditions.push({ jshr })
      if (/^[A-Z]{2}\d{7}$/.test(passport)) conditions.push({ passportSeries, passportNumber })
      if (!conditions.length) return ApiResponse.ok(res, { blocked: false })
      const entry = await BlacklistEntry.findOne({ active: true, $or: conditions }).sort({ updatedAt: -1 })
      return ApiResponse.ok(res, entry ? { blocked: true, reason: entry.reason, blockedAt: entry.updatedAt } : { blocked: false })
    } catch (error) { return next(error) }
  }

  list = async (req, res, next) => {
    try {
      const filter = {}
      const search = String(req.query.search || '').trim()
      if (search) {
        const escapedSearch = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        filter.$or = ['fullName', 'phone', 'jshr', 'passportNumber'].map((field) => ({ [field]: { $regex: escapedSearch, $options: 'i' } }))
        const passportSearch = search.replace(/\s/g, '').toUpperCase()
        const passportMatch = passportSearch.match(/^([A-Z]{1,2})(\d{0,7})$/)
        if (passportMatch) {
          const [, series, number] = passportMatch
          filter.$or.push(number
            ? { $and: [{ passportSeries: { $regex: `^${series}`, $options: 'i' } }, { passportNumber: { $regex: `^${number}` } }] }
            : { passportSeries: { $regex: `^${series}`, $options: 'i' } })
        }
      }
      if (mongoose.isValidObjectId(req.query.university)) filter.university = req.query.university
      if (mongoose.isValidObjectId(req.query.faculty)) filter.faculty = req.query.faculty
      const courses = [...new Set((Array.isArray(req.query.course) ? req.query.course : [req.query.course])
        .flatMap((value) => String(value || '').split(','))
        .map((value) => Number.parseInt(value, 10))
        .filter((value) => value >= 1 && value <= 6))]
      if (courses.length) filter.course = { $in: courses }
      if (['daytime', 'evening', 'extramural', 'employed'].includes(req.query.educationType)) filter.educationType = req.query.educationType
      if (['green', 'warning', 'red'].includes(req.query.studentStatus)) filter.studentStatus = req.query.studentStatus
      const floor = String(req.query.floor || '').trim().slice(0, 30)
      if (mongoose.isValidObjectId(req.query.room) || floor) {
        const now = new Date()
        const todayStart = tashkentDayStart(now)
        const todayEnd = tashkentDayEnd(now)
        const roomFilter = {}
        if (mongoose.isValidObjectId(req.query.room)) roomFilter._id = req.query.room
        if (floor) roomFilter.floor = floor
        const roomIds = await Room.distinct('_id', roomFilter)
        const studentIds = await StudentContract.distinct('student', { room: { $in: roomIds }, status: 'active', startDate: { $lte: todayEnd }, endDate: { $gte: todayStart } })
        filter._id = { $in: studentIds }
      }
      const now = new Date()
      const paymentPeriod = /^\d{4}-\d{2}$/.test(String(req.query.period || ''))
        ? String(req.query.period)
        : periodKeyInTashkent(now)
      if (req.query.contractCreatedFrom || req.query.contractCreatedTo) {
        const from = String(req.query.contractCreatedFrom || '')
        const to = String(req.query.contractCreatedTo || '')
        const start = /^\d{4}-\d{2}-\d{2}$/.test(from) ? parsePaymentDate(from) : null
        const end = /^\d{4}-\d{2}-\d{2}$/.test(to) ? parsePaymentDate(to) : null
        if (!start || !end || start > end) return ApiResponse.badRequest(res, 'Shartnoma tuzilgan sana oralig‘ini to‘g‘ri tanlang')
        const studentIds = await StudentContract.distinct('student', { createdAt: { $gte: start, $lt: new Date(end.getTime() + 86400000) } })
        filter.$and = [...(filter.$and || []), { _id: { $in: studentIds } }]
      }
      const todayStart = tashkentDayStart(now)
      const todayEnd = tashkentDayEnd(now)
      const expiryRange = contractExpiryRange(req.query)
      if (!expiryRange) return ApiResponse.badRequest(res, 'Shartnoma tugash sanasi oralig‘ini to‘g‘ri tanlang')
      const activeContractFilter = { status: 'active', startDate: { $lte: todayEnd }, endDate: { ...expiryRange, $gte: new Date(Math.max(todayStart.getTime(), expiryRange.$gte?.getTime() || 0)) } }
      if (expiryRange.$gte) {
        const studentIds = await StudentContract.distinct('student', activeContractFilter)
        filter.$and = [...(filter.$and || []), { _id: { $in: studentIds } }]
      }
      const [contractStudentIds, currentContractStudentIds] = await Promise.all([
        StudentContract.distinct('student'),
        StudentContract.distinct('student', { status: 'active', startDate: { $lte: todayEnd }, endDate: { $gte: todayStart } }),
      ])
      const currentContractStudentIdSet = new Set(currentContractStudentIds.map((id) => id.toString()))
      const historicalOnlyStudentIds = contractStudentIds.filter((id) => !currentContractStudentIdSet.has(id.toString()))
      if (historicalOnlyStudentIds.length) {
        const visibleStudentFilter = { _id: { $nin: historicalOnlyStudentIds } }
        if (filter._id) {
          filter.$and = [...(filter.$and || []), { _id: filter._id }, visibleStudentFilter]
          delete filter._id
        } else {
          filter._id = visibleStudentFilter._id
        }
      }
      const matchingStudentIds = await Student.distinct('_id', filter)
      const statisticsContractIds = await StudentContract.distinct('_id', {
        student: { $in: matchingStudentIds },
        status: { $ne: 'cancelled' },
      })
      const currentInstallments = await ContractInstallment.find({
        periodKey: paymentPeriod,
        contract: { $in: statisticsContractIds },
        amount: { $gt: 0 },
      }).select('student amount dueDate updatedAt').sort({ dueDate: 1 }).lean()
      const installmentIds = currentInstallments.map((installment) => installment._id)
      const installmentIdSet = new Set(installmentIds.map((id) => id.toString()))
      const payments = installmentIds.length ? await Payment.find({
        status: 'active',
        cancelledAt: null,
        'allocations.installment': { $in: installmentIds },
      }).select('allocations paymentDate createdAt').sort({ paymentDate: 1, createdAt: 1 }).lean() : []
      const allocationsByInstallment = new Map()
      payments.forEach((payment) => payment.allocations.forEach((allocation) => {
        const installmentId = allocation.installment.toString()
        if (!installmentIdSet.has(installmentId)) return
        if (!allocationsByInstallment.has(installmentId)) allocationsByInstallment.set(installmentId, [])
        allocationsByInstallment.get(installmentId).push({ amount: allocation.amount, paidAt: payment.paymentDate || payment.createdAt })
      }))
      const paymentStatusPriority = { late: 4, almostOnTime: 3, pending: 2, onTime: 1 }
      const currentPaymentByStudent = new Map()
      const unpaidStatusByStudent = new Map()
      const paymentAmountsByStudent = new Map()
      currentInstallments.forEach((installment) => {
        const allocations = allocationsByInstallment.get(installment._id.toString()) || []
        let paidAmount = 0
        let completedAt = null
        let lastPaidAt = null
        allocations.forEach((allocation) => {
          paidAmount += allocation.amount
          if (!completedAt && paidAmount >= installment.amount) completedAt = allocation.paidAt
          if (!lastPaidAt || new Date(allocation.paidAt) > new Date(lastPaidAt)) lastPaidAt = allocation.paidAt
        })
        const isPaid = paidAmount >= installment.amount
        const payment = paymentTimingDetails({
          dueDate: installment.dueDate,
          completedAt: completedAt || installment.updatedAt,
          isPaid,
          now,
        })
        const studentId = installment.student.toString()
        const amounts = paymentAmountsByStudent.get(studentId) || { paid: 0, remaining: 0 }
        amounts.paid += Math.min(paidAmount, installment.amount)
        amounts.remaining += Math.max(0, installment.amount - paidAmount)
        paymentAmountsByStudent.set(studentId, amounts)
        if (!isPaid && unpaidStatusByStudent.get(studentId) !== 'late') {
          unpaidStatusByStudent.set(studentId, payment.status)
        }
        const previous = currentPaymentByStudent.get(studentId)
        if (!previous || paymentStatusPriority[payment.status] > paymentStatusPriority[previous.status]
          || (payment.status === previous.status && payment.status === 'late' && payment.days > previous.days)
          || (payment.status === previous.status && payment.status === 'pending' && payment.days < previous.days)) {
          currentPaymentByStudent.set(studentId, { ...payment, dueDate: installment.dueDate, lastPaidAt })
        }
      })
      const paymentSummary = { fullyPaid: 0, partiallyPaid: 0, unpaid: 0, pending: 0 }
      const paymentStateByStudent = new Map()
      for (const [studentId, amounts] of paymentAmountsByStudent) {
        const state = amounts.remaining <= 0 ? 'fullyPaid' : amounts.paid > 0 ? 'partiallyPaid' : 'unpaid'
        paymentStateByStudent.set(studentId, state)
        paymentSummary[state] += 1
        if (unpaidStatusByStudent.get(studentId) === 'pending') paymentSummary.pending += 1
      }
      const paymentStatus = ['fullyPaid', 'partiallyPaid', 'unpaid', 'pending'].includes(req.query.paymentStatus)
        ? req.query.paymentStatus
        : null
      const filteredStudentIds = paymentStatus
        ? matchingStudentIds.filter((id) => paymentStatus === 'pending'
          ? unpaidStatusByStudent.get(id.toString()) === 'pending'
          : paymentStateByStudent.get(id.toString()) === paymentStatus)
        : matchingStudentIds
      if (paymentStatus) filter.$and = [...(filter.$and || []), { _id: { $in: filteredStudentIds } }]
      const total = filteredStudentIds.length
      const exportAll = req.query.export === '1'
      const limit = exportAll ? Math.max(total, 1) : 25
      const page = exportAll ? 1 : Math.max(1, Number.parseInt(req.query.page, 10) || 1)
      const totalPages = Math.max(1, Math.ceil(total / limit))
      const currentPage = Math.min(page, totalPages)
      const pageRows = await Student.aggregate([
        { $match: { _id: { $in: filteredStudentIds } } },
        { $lookup: {
          from: StudentContract.collection.name,
          localField: '_id',
          foreignField: 'student',
          pipeline: [
            { $match: { ...activeContractFilter, isDeleted: { $ne: true } } },
            { $group: { _id: null, endDate: { $min: '$endDate' } } },
          ],
          as: 'contractDeadline',
        } },
        { $addFields: { contractEndSort: { $ifNull: [{ $arrayElemAt: ['$contractDeadline.endDate', 0] }, new Date('9999-12-31')] } } },
        { $sort: { contractEndSort: 1, createdAt: -1, _id: 1 } },
        { $skip: (currentPage - 1) * limit },
        { $limit: limit },
        { $project: { _id: 1 } },
      ])
      const pageIds = pageRows.map((row) => row._id)
      const pageStudents = await Student.find({ _id: { $in: pageIds } })
        .populate('university', 'name shortName')
        .populate('faculty', 'name')
      const studentsById = new Map(pageStudents.map((student) => [student.id, student]))
      const students = pageIds.map((id) => studentsById.get(id.toString())).filter(Boolean)
      const activeContracts = await StudentContract.find({ ...activeContractFilter, student: { $in: pageIds } })
        .select('student room bedNumber createdAt startDate endDate')
        .populate('room', 'roomNumber block floor')
        .sort({ endDate: 1, createdAt: -1, _id: 1 })
      const studentsWithContract = new Set((await StudentContract.distinct('student', {
        student: { $in: students.map((student) => student._id) },
        status: { $ne: 'cancelled' },
      })).map((id) => id.toString()))
      const activeContractByStudent = new Map()
      activeContracts.forEach((contract) => {
        const id = contract.student.toString()
        if (!activeContractByStudent.has(id)) activeContractByStudent.set(id, contract)
      })
      const rows = students.map((student) => {
        const activeContract = activeContractByStudent.get(student.id)
        const payment = currentPaymentByStudent.get(student.id)
        return { ...student.toJSON(), hasContract: studentsWithContract.has(student.id), activeContractCreatedAt: activeContract?.createdAt || null, activeContractStartDate: activeContract?.startDate || null, activeContractEndDate: activeContract?.endDate || null, activeRoom: activeContract?.room || null, activeBedNumber: activeContract?.bedNumber || null, currentPaymentStatus: payment?.status ?? null, currentPaymentDays: payment?.days ?? null, currentPaymentDueDate: payment?.dueDate ?? null, currentPaymentLastPaidAt: payment?.lastPaidAt ?? null }
      })
      return ApiResponse.ok(res, { students: rows, paymentPeriod, paymentSummary, pagination: { page: currentPage, limit, total, totalPages } })
    } catch (error) { return next(error) }
  }

  getById = async (req, res, next) => {
    try {
      if (!mongoose.isValidObjectId(req.params.id)) return ApiResponse.notFound(res, 'Talaba topilmadi')
      const student = await Student.findById(req.params.id).populate('university', 'name shortName').populate('faculty', 'name')
      if (!student) return ApiResponse.notFound(res, 'Talaba topilmadi')
      return ApiResponse.ok(res, { student })
    } catch (error) { return next(error) }
  }

  create = async (req, res, next) => {
    try {
      const payload = this.cleanPayload(req.body)
      if (this.validateConditionalFields(payload, res)) return undefined
      if (await this.resolveEducation(payload, req, res)) return undefined
      if (payload.disciplinaryStatus === 'blacklisted' && !payload.disciplinaryNote) return ApiResponse.badRequest(res, 'Qora ro‘yxat sababini kiriting')
      const blocked = await this.findBlacklist(payload)
      if (blocked) return ApiResponse.conflict(res, `Bu shaxs qora ro‘yxatda: ${blocked.reason}`)
      payload.photo = req.file ? (await uploadImages([req.file]))[0] : null
      const student = await Student.create(payload)
      await this.syncBlacklist(student)
      await student.populate([{ path: 'university', select: 'name shortName' }, { path: 'faculty', select: 'name' }])
      this.emitChange(req, 'created', student)
      return ApiResponse.created(res, { student }, 'Talaba qo‘shildi')
    } catch (error) { return next(error) }
  }

  admit = async (req, res, next) => {
    try {
      if (!req.body.student || !req.body.contract) return ApiResponse.badRequest(res, 'Talaba va shartnoma ma’lumotlarini to‘ldiring')
      const payload = this.cleanPayload(req.body.student)
      if (this.validateConditionalFields(payload, res)) return undefined
      if (payload.disciplinaryStatus === 'blacklisted' && !payload.disciplinaryNote) return ApiResponse.badRequest(res, 'Qora ro‘yxat sababini kiriting')
      const blocked = await this.findBlacklist(payload)
      if (blocked) return ApiResponse.conflict(res, `Bu shaxs qora ro‘yxatda: ${blocked.reason}`)
      // Validate personal fields before creating any optional directory entries.
      const student = new Student({ ...payload, university: null, faculty: null })
      await student.validate()
      const contractPayload = studentContractController.cleanPayload({ ...req.body.contract, student: student._id, status: 'active' })
      if (!contractPayload.durationDays) return ApiResponse.badRequest(res, 'Tugash sanasi boshlanish sanasidan keyin bo‘lishi kerak')
      if (!Number.isFinite(contractPayload.paymentAmount) || contractPayload.paymentAmount <= 0) return ApiResponse.badRequest(res, 'To‘lov summasi 0 dan katta bo‘lishi kerak')
      if (contractPayload.depositEnabled && (!Number.isFinite(contractPayload.depositAmount) || contractPayload.depositAmount <= 0)) return ApiResponse.badRequest(res, 'Deposit summasi 0 dan katta bo‘lishi kerak')
      const contract = new StudentContract(contractPayload)
      await contract.validate()
      if (await this.resolveEducation(payload, req, res)) return undefined
      student.set(payload)
      student.photo = req.file ? (await uploadImages([req.file]))[0] : null
      await mongoose.connection.transaction(async (session) => {
        await reserveRoomBed(contractPayload, session, { newStudent: student })
        await student.save({ session })
        await contract.save({ session })
        await ContractInstallment.insertMany(buildContractInstallments(contract), { session })
        await this.syncBlacklist(student, session)
      })
      this.emitChange(req, 'created', student)
      studentContractController.emitChange(req, 'created', contract)
      return ApiResponse.created(res, { student, contract }, 'Talaba qabul qilindi va shartnoma tuzildi')
    } catch (error) { return next(error) }
  }

  update = async (req, res, next) => {
    try {
      if (!mongoose.isValidObjectId(req.params.id)) return ApiResponse.notFound(res, 'Talaba topilmadi')
      const student = await Student.findById(req.params.id)
      if (!student) return ApiResponse.notFound(res, 'Talaba topilmadi')
      req.auditOldValue = student.toObject()
      const payload = this.cleanPayload(req.body)
      if (this.validateConditionalFields(payload, res)) return undefined
      const educationUnchanged = String(student.university || '') === String(payload.university || '') && String(student.faculty || '') === String(payload.faculty || '')
      if (educationUnchanged) {
        payload.university = student.university
        payload.faculty = student.faculty
      } else if (await this.resolveEducation(payload, req, res)) return undefined
      if (payload.disciplinaryStatus === 'blacklisted' && !payload.disciplinaryNote) return ApiResponse.badRequest(res, 'Qora ro‘yxat sababini kiriting')
      const identityChanged = String(student.jshr || '') !== String(payload.jshr || '')
        || String(student.passportSeries || '') !== String(payload.passportSeries || '')
        || String(student.passportNumber || '') !== String(payload.passportNumber || '')
      const blacklistChanged = identityChanged
        || student.disciplinaryStatus !== payload.disciplinaryStatus
        || String(student.disciplinaryNote || '') !== String(payload.disciplinaryNote || '')
      if (identityChanged) {
        const blocked = await this.findBlacklist(payload)
        if (blocked && blocked.sourceStudent?.toString() !== student.id) return ApiResponse.conflict(res, `Bu shaxs qora ro‘yxatda: ${blocked.reason}`)
      }
      const uploaded = req.file ? (await uploadImages([req.file]))[0] : null
      payload.photo = req.body.removePhoto ? null : uploaded || student.photo || null
      student.set(payload)
      await student.save()
      if (blacklistChanged) await this.syncBlacklist(student)
      this.emitChange(req, 'updated', student)
      return ApiResponse.ok(res, { student }, 'Talaba yangilandi')
    } catch (error) { return next(error) }
  }

  remove = async (req, res, next) => {
    try {
      if (!mongoose.isValidObjectId(req.params.id)) return ApiResponse.notFound(res, 'Talaba topilmadi')
      const student = await Student.findById(req.params.id)
      if (!student) return ApiResponse.notFound(res, 'Talaba topilmadi')
      req.auditOldValue = student.toObject()
      student.set({ isDeleted: true, deletedAt: new Date(), deletedBy: req.employee._id })
      await student.save()
      this.emitChange(req, 'deleted', student)
      return ApiResponse.ok(res, { student }, 'Talaba o‘chirildi')
    } catch (error) { return next(error) }
  }
}

export const studentController = new StudentController()




