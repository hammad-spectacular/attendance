'use strict'

/**
 * tt2 — API routes.
 *
 * Exports a ROUTER FACTORY, not a server. The identical router runs in the
 * standalone dev server (tt2/dev-server.js) and can be mounted inside The Eye
 * later. Authentication is INJECTED, never duplicated:
 *
 *   app.use('/api/tt2', requireAuth(ROLES), createTt2Router({ store, ... }))
 *
 * Conventions mirrored from serverg.js and timetable/routes.js:
 *   - res.status(4xx).json({ error }) for failures, JSON for everything
 *   - tenant scope comes from req.user.tenant_id, never from the request body
 *   - the dev server mounts with `devAuth: true`, which means NO auth runs and
 *     every request is attributed to a single development tenant
 *
 * The timetable ENGINE is not re-implemented here: tt2 reuses
 * timetable/solver.js and timetable/validator.js directly.
 */

const { generateTimetable } = require('../solver')
const { validateTimetable } = require('../validator')
const { STEPS, ALL_DAYS, DIFFICULTIES, defaultConfig, normaliseConfig, validateConfig } = require('./wizard')
const { createSchoolDataRouter } = require('./school-data-routes')
const { assessReadiness } = require('./readiness')
const { buildConfigReview } = require('./review')
const { allocateMultiClass, applyAllocationToConfig } = require('./allocation')
const {
  buildPeriods,
  buildDayPeriods,
  buildTimeLabels,
  buildSolverInput,
  buildGrids,
  gridToEntries,
  collectLocks,
  cellKey
} = require('./model')

const READ_ROLES = ['super_admin', 'admin', 'coordinator', 'teacher']
const WRITE_ROLES = ['super_admin', 'admin', 'coordinator']

const DEFAULT_GENERATE_OPTIONS = { nodeBudget: 300000, timeBudgetMs: 8000 }
const MAX_GENERATE_OPTIONS = { nodeBudget: 2000000, timeBudgetMs: 20000 }

function asArray(value) {
  if (Array.isArray(value)) return value
  if (value === null || value === undefined) return []
  return [value]
}

/** The tenant a request belongs to. In dev mode there is exactly one. */
function tenantOf(req, devAuth) {
  if (devAuth) return 'dev'
  return (req.user && req.user.tenant_id) || null
}

// ---------------------------------------------------------------------------
// Teacher helpers — used to place a lesson by hand without double-booking
// ---------------------------------------------------------------------------

/**
 * Teachers qualified for a subject, honouring a curriculum row that pins
 * specific teachers. Falls back to every qualified teacher when no pin is set.
 */
function qualifiedTeachers(config, subjectId, classId) {
  const all = config.teachers.filter(t => t.subjectIds.includes(subjectId))
  const req = config.curriculum.find(r => r.classId === classId && r.subjectId === subjectId)
  if (req && req.teacherIds.length) {
    const pinned = all.filter(t => req.teacherIds.includes(t.id))
    if (pinned.length) return pinned
  }
  return all
}

/** Is this teacher already teaching another class in this slot? */
function teacherBusy(grids, teacherId, day, column, ignoreKey) {
  for (const grid of Object.values(grids || {})) {
    for (const [key, cell] of Object.entries(grid || {})) {
      if (key === ignoreKey) continue
      if (!cell.teacherId || cell.teacherId !== teacherId) continue
      if (Number(cell.day) === Number(day) && Number(cell.period) === Number(column)) return true
    }
  }
  return false
}

/** Is the teacher marked unavailable for this day/period? */
function teacherUnavailable(config, teacher, day, column) {
  const { teachingIndex } = buildPeriods(config)
  const teachingNumber = Object.keys(teachingIndex)
    .find(k => teachingIndex[k] === column)
  if (teachingNumber === undefined) return false
  return teacher.unavailableSlots.some(s =>
    Number(s.day) === Number(day) && Number(s.period) === Number(teachingNumber))
}

/** How many lessons a teacher already has, overall and on the given day. */
function teacherLoad(grids, teacherId, day) {
  let week = 0
  let onDay = 0
  for (const grid of Object.values(grids || {})) {
    for (const cell of Object.values(grid || {})) {
      if (!cell.teacherId || cell.teacherId !== teacherId) continue
      week += 1
      if (Number(cell.day) === Number(day)) onDay += 1
    }
  }
  return { week, onDay }
}

/**
 * Choose the least-loaded qualified teacher who is free in the slot.
 * @returns {{teacher: object|null, reason: string}}
 */
function pickTeacher(config, subjectId, classId, day, column, grids, ignoreKey) {
  const candidates = qualifiedTeachers(config, subjectId, classId)
  if (!candidates.length) {
    return { teacher: null, reason: `No teacher is qualified for this subject.` }
  }

  const free = []
  let unavailable = 0
  let busy = 0
  let overCap = 0

  for (const teacher of candidates) {
    if (teacherUnavailable(config, teacher, day, column)) { unavailable += 1; continue }
    if (teacherBusy(grids, teacher.id, day, column, ignoreKey)) { busy += 1; continue }
    const load = teacherLoad(grids, teacher.id, day)
    if (teacher.maxPerDay !== null && load.onDay >= teacher.maxPerDay) { overCap += 1; continue }
    if (teacher.maxPerWeek !== null && load.week >= teacher.maxPerWeek) { overCap += 1; continue }
    free.push({ teacher, load })
  }

  if (!free.length) {
    const reasons = []
    if (unavailable) reasons.push(`${unavailable} marked unavailable`)
    if (busy) reasons.push(`${busy} already teaching another class`)
    if (overCap) reasons.push(`${overCap} already at their workload limit`)
    return {
      teacher: null,
      reason: `Cannot place ${subjectId} for ${classId}: every qualified teacher is busy (${reasons.join(', ') || 'no candidates'}).`
    }
  }

  free.sort((a, b) => a.load.week - b.load.week || a.load.onDay - b.load.onDay)
  return { teacher: free[0].teacher, reason: '' }
}

// ---------------------------------------------------------------------------
// Document shaping
// ---------------------------------------------------------------------------

/** Enrich raw solver diagnostics with structured conflict details & suggested actions. */
function enrichDiagnostics(config, rawDiagnostics) {
  const list = Array.isArray(rawDiagnostics) ? rawDiagnostics : []
  return list.map(d => {
    const cls = d.classId ? config.classes.find(c => String(c.id) === String(d.classId)) : null
    const sub = d.subjectId ? config.subjects.find(s => String(s.id) === String(d.subjectId)) : null
    const tch = d.teacherId ? config.teachers.find(t => String(t.id) === String(d.teacherId)) : null
    let suggestedAction = d.suggestedAction || 'Review teacher assignments, availability, or weekly period counts.'
    if (d.code === 'D_NO_TEACHER') suggestedAction = 'Assign at least one qualified teacher to this subject.'
    else if (d.code === 'D_TEACHER_OVERLOAD' || d.code === 'D_POOL_OVERLOAD') suggestedAction = 'Increase teacher weekly capacity or assign an additional teacher.'
    else if (d.code === 'D_CLASS_OVERFLOW') suggestedAction = 'Reduce total weekly subject periods or add periods per day.'
    else if (String(d.code || '').startsWith('D_LOCK')) suggestedAction = 'Unlock or move the conflicting pinned lesson.'
    return {
      code: d.code || 'CONFLICT',
      message: d.message || 'Could not schedule requirement.',
      affectedClass: cls ? cls.name : (d.className || d.classId || null),
      affectedSection: cls && cls.section ? cls.section : null,
      subject: sub ? sub.name : (d.subjectName || d.subjectId || null),
      teacher: tch ? tch.name : (d.teacherName || d.teacherId || null),
      day: d.day !== undefined ? d.day : null,
      period: d.period !== undefined ? d.period : null,
      reason: d.message || 'Constraint conflict',
      suggestedAction
    }
  })
}

/** Everything the client needs to render one timetable document. */
function describeDocument(doc) {
  const config = normaliseConfig(doc.config)
  const periods = buildTimeLabels(config)
  const dayPeriods = {}
  for (const day of config.days) {
    dayPeriods[day] = buildDayPeriods(config, day)
  }
  const solverInput = buildSolverInput(config)
  const entries = gridToEntries(doc.grids)
  const validation = validateTimetable(solverInput, entries)

  const sectionsSet = new Set(config.classes.map(c => c.section).filter(Boolean))
  const scheduledPeriods = validation.totals ? validation.totals.scheduled : entries.length
  const requiredPeriods = validation.totals ? validation.totals.required : 0
  const unscheduledPeriods = Math.max(0, requiredPeriods - scheduledPeriods)

  const versions = Array.isArray(doc.versions)
    ? doc.versions.map(v => ({
        id: v.id,
        label: v.label,
        status: v.status || 'draft',
        createdAt: v.createdAt,
        createdBy: v.createdBy || 'admin',
        description: v.description || v.snapshotLabel || v.label || '',
        snapshotLabel: v.snapshotLabel || null
      }))
    : []

  const classSummaries = config.classes.map(cls => {
    const grid = (doc.grids && doc.grids[cls.id]) || {}
    const scheduledPeriods = Object.values(grid).filter(cell => cell && cell.subjectId).length
    const requiredPeriods = config.curriculum
      .filter(r => String(r.classId) === String(cls.id))
      .reduce((sum, r) => sum + (Number(r.periodsPerWeek) || 0), 0)
    const classHard = validation.hard.filter(issue => {
      const detail = issue && issue.detail ? issue.detail : {}
      if (detail.classId !== undefined && String(detail.classId) === String(cls.id)) return true
      return false
    })
    const missing = Math.max(0, requiredPeriods - scheduledPeriods)
    return {
      id: cls.id,
      name: cls.name,
      section: cls.section || '',
      label: cls.section ? `${cls.name} (${cls.section})` : cls.name,
      scheduledPeriods,
      requiredPeriods,
      unscheduledPeriods: missing,
      hardViolations: classHard.length,
      generated: scheduledPeriods > 0,
      ok: missing === 0 && classHard.length === 0,
      failed: requiredPeriods > 0 && (missing > 0 || classHard.length > 0)
    }
  })
  const failedClasses = classSummaries.filter(c => c.failed).map(c => c.id)
  const generatedClasses = classSummaries.filter(c => c.scheduledPeriods > 0).length

  return {
    id: doc.id,
    name: doc.name,
    status: doc.status || 'draft',
    approvedAt: doc.approvedAt || null,
    publishedAt: doc.publishedAt || null,
    hasPublishedSnapshot: !!doc.publishedSnapshot,
    versions,
    config,
    grids: doc.grids || {},
    report: doc.report || null,
    classSummaries,
    periods,
    dayPeriods,
    days: config.days,
    overview: {
      totalClasses: config.classes.length,
      totalSections: sectionsSet.size || config.classes.length,
      totalTeachers: config.teachers.length,
      totalScheduledPeriods: scheduledPeriods,
      totalRequiredPeriods: requiredPeriods,
      unscheduledPeriods,
      generatedClasses,
      failedClasses: failedClasses.length,
      failedClassIds: failedClasses,
      hardViolations: validation.hard.length,
      softPenalties: validation.soft.length,
      generationStatus: !doc.generatedAt
        ? 'Not generated'
        : validation.ok && unscheduledPeriods === 0
          ? 'Valid'
          : 'Needs attention'
    },
    validation: {
      ok: validation.ok,
      hard: validation.hard,
      soft: validation.soft,
      score: validation.score,
      totals: validation.totals
    },
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    generatedAt: doc.generatedAt || null
  }
}

// ---------------------------------------------------------------------------
// Router factory
// ---------------------------------------------------------------------------

/**
 * @param {{ store: object,
 *           auth?: Function|Function[],
 *           devAuth?: boolean,
 *           featureEnabled?: (tenantId: string) => (boolean|Promise<boolean>),
 *           guards?: Function[] }} options
 */
function createTt2Router(options = {}) {
  const express = require('express')
  const { store } = options
  if (!store) throw new Error('createTt2Router requires a store')

  const devAuth = options.devAuth === true
  const authChain = asArray(options.auth || [])
  if (!devAuth && !authChain.length) {
    throw new Error('createTt2Router requires an auth middleware unless devAuth is set')
  }

  const router = express.Router()
  const guards = asArray(options.guards || [])
  const featureEnabled = typeof options.featureEnabled === 'function' ? options.featureEnabled : null

  // -- meta is public: it only describes the wizard ------------------------
  router.get('/meta', (req, res) => {
    res.json({
      ok: true,
      steps: STEPS,
      defaults: defaultConfig(),
      allDays: ALL_DAYS,
      difficulties: DIFFICULTIES,
      devAuth
    })
  })

  // -- everything below is gated -------------------------------------------
  router.use((req, res, next) => {
    if (devAuth) return next()
    let idx = 0
    const runAuth = (err) => {
      if (err) return next(err)
      if (res.headersSent) return
      if (idx < authChain.length) {
        const middleware = authChain[idx++]
        return middleware(req, res, runAuth)
      }
      return next()
    }
    return runAuth()
  })

  router.use((req, res, next) => {
    if (!featureEnabled) return next()
    Promise.resolve(featureEnabled(tenantOf(req, devAuth)))
      .then(enabled => {
        if (enabled) return next()
        return res.status(403).json({ error: 'The timetable feature is not enabled for this school.' })
      })
      .catch(next)
  })

  for (const guard of guards) {
    router.use(guard)
  }

  // Enforce write-role protection on all mutating routes when auth is enabled
  router.use((req, res, next) => {
    if (devAuth) return next()
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
    if (req.path === '/check' || req.path.endsWith('/validate')) return next()
    const role = req.user && req.user.role
    if (!WRITE_ROLES.includes(role)) {
      return res.status(403).json({ error: 'Only an administrator or coordinator can modify timetables.' })
    }
    return next()
  })

  router.use('/school-data', createSchoolDataRouter({ ...options, devAuth }))

  router.get('/existing-classes', async (req, res) => {
    if (Array.isArray(options.mockClasses)) {
      return res.json({ ok: true, classes: options.mockClasses })
    }
    try {
      let pool = options.pool
      if (!pool) {
        try { pool = require('../../db') } catch (_) {}
      }
      if (pool) {
        const tenantId = tenantOf(req, devAuth)
        const branchId = req.query.branch_id ? Number(req.query.branch_id) : ((req.user && req.user.branch_id) ? Number(req.user.branch_id) : null)
        let q = null
        if (tenantId && tenantId !== 'dev') {
          if (branchId) {
            q = await pool.query(
              'SELECT id, name, section FROM classes WHERE tenant_id = $1 AND branch_id = $2 ORDER BY name, section, id',
              [tenantId, branchId]
            )
          } else {
            q = await pool.query(
              'SELECT id, name, section FROM classes WHERE tenant_id = $1 ORDER BY name, section, id',
              [tenantId]
            )
          }
        } else {
          // Dev / devAuth mode: look for classes for 'dev' or fetch existing school classes
          if (branchId) {
            q = await pool.query(
              'SELECT id, name, section FROM classes WHERE branch_id = $1 ORDER BY name, section, id',
              [branchId]
            )
          } else {
            q = await pool.query(
              'SELECT id, name, section FROM classes WHERE tenant_id = $1 ORDER BY name, section, id',
              ['dev']
            )
            if (!q.rows || !q.rows.length) {
              q = await pool.query(
                'SELECT id, name, section FROM classes ORDER BY name, section, id LIMIT 100'
              )
            }
          }
        }
        if (q && q.rows && q.rows.length) {
          return res.json({ ok: true, classes: q.rows })
        }
      }
    } catch (err) {
      console.warn('[tt2] /existing-classes query error:', err.message)
    }
    res.json({ ok: true, classes: [] })
  })

  router.get('/existing-teachers', async (req, res) => {
    if (Array.isArray(options.mockTeachers)) {
      return res.json({ ok: true, teachers: options.mockTeachers })
    }
    try {
      let pool = options.pool
      if (!pool) {
        try { pool = require('../../db') } catch (_) {}
      }
      if (pool) {
        const tenantId = tenantOf(req, devAuth)
        const branchId = req.query.branch_id ? Number(req.query.branch_id) : ((req.user && req.user.branch_id) ? Number(req.user.branch_id) : null)
        let q = null
        if (tenantId && tenantId !== 'dev') {
          if (branchId) {
            q = await pool.query(
              'SELECT id, name FROM teachers WHERE tenant_id = $1 AND branch_id = $2 ORDER BY name',
              [tenantId, branchId]
            )
          } else {
            q = await pool.query(
              'SELECT id, name FROM teachers WHERE tenant_id = $1 ORDER BY name',
              [tenantId]
            )
          }
        } else {
          if (branchId) {
            q = await pool.query(
              'SELECT id, name FROM teachers WHERE branch_id = $1 ORDER BY name',
              [branchId]
            )
          } else {
            q = await pool.query(
              'SELECT id, name FROM teachers ORDER BY name LIMIT 100'
            )
          }
        }
        if (q && q.rows && q.rows.length) {
          return res.json({ ok: true, teachers: q.rows })
        }
      }
    } catch (err) {
      console.warn('[tt2] /existing-teachers query error:', err.message)
    }
    res.json({ ok: true, teachers: [] })
  })

  // -- list / create -------------------------------------------------------

  router.get('/timetables', async (req, res) => {
    try {
      let timetables = await store.list(tenantOf(req, devAuth))
      if (!devAuth && req.user && req.user.role === 'teacher') {
        timetables = timetables.filter(t => t.status === 'published' || t.publishedAt)
      }
      res.json({ ok: true, timetables })
    } catch (err) {
      console.error('[tt2] /timetables error:', err)
      res.status(500).json({ error: 'Could not load timetables. Please try again.' })
    }
  })

  router.post('/timetables', async (req, res) => {
    try {
      const body = req.body || {}
      const config = normaliseConfig(body.config)
      const doc = await store.create({
        tenantId: tenantOf(req, devAuth),
        name: body.name,
        config
      })
      res.status(201).json({ ok: true, timetable: describeDocument(doc) })
    } catch (err) {
      console.error('[tt2] POST /timetables error:', err)
      res.status(500).json({ error: 'Could not create timetable. Please try again.' })
    }
  })

  // -- read one ------------------------------------------------------------

  router.get('/timetables/:id', async (req, res) => {
    try {
      const doc = await store.get(tenantOf(req, devAuth), req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })
      if (!devAuth && req.user && req.user.role === 'teacher') {
        if (!doc.publishedSnapshot) return res.status(403).json({ error: 'Unpublished drafts are not accessible.' })
        const pubDoc = { ...doc, config: doc.publishedSnapshot.config, grids: doc.publishedSnapshot.grids, status: 'published' }
        return res.json({ ok: true, timetable: describeDocument(pubDoc) })
      }
      res.json({ ok: true, timetable: describeDocument(doc) })
    } catch (err) {
      console.error('[tt2] GET /timetables/:id error:', err)
      res.status(500).json({ error: 'Could not load timetable. Please try again.' })
    }
  })

  // -- update config / name ------------------------------------------------

  router.put('/timetables/:id', async (req, res) => {
    try {
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })

      const body = req.body || {}
      const patch = {}
      if (body.name !== undefined) patch.name = String(body.name)
      if (body.config !== undefined) patch.config = normaliseConfig(body.config)

      const updated = await store.update(tenantId, req.params.id, patch)
      res.json({ ok: true, timetable: describeDocument(updated) })
    } catch (err) {
      console.error('[tt2] PUT /timetables/:id error:', err)
      res.status(500).json({ error: 'Could not save timetable. Please try again.' })
    }
  })

  router.delete('/timetables/:id', async (req, res) => {
    try {
      const removed = await store.remove(tenantOf(req, devAuth), req.params.id)
      if (!removed) return res.status(404).json({ error: 'Timetable not found.' })
      res.json({ ok: true })
    } catch (err) {
      console.error('[tt2] DELETE /timetables/:id error:', err)
      res.status(500).json({ error: 'Could not delete timetable. Please try again.' })
    }
  })

  // -- live readiness check for the wizard ----------------------------------
  // The browser never re-implements the validation rules: it posts the current
  // answers here and renders whatever comes back.

  router.post('/check', (req, res) => {
    const body = req.body || {}
    const readiness = assessReadiness(body.config)
    res.json({
      ok: true,
      errors: readiness.errors,
      warnings: readiness.warnings,
      canGenerate: readiness.canGenerate,
      categories: readiness.categories,
      review: buildConfigReview(body.config)
    })
  })

  // -- any-configuration review without saving ------------------------------

  router.post('/review', (req, res) => {
    const body = req.body || {}
    res.json({ ok: true, review: buildConfigReview(body.config) })
  })

  // -- validation without generating ---------------------------------------

  router.post('/timetables/:id/validate', async (req, res) => {
    try {
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })

      const config = normaliseConfig(doc.config)
      const check = validateConfig(config)
      const described = describeDocument(doc)
      res.json({
        ok: true,
        config: check,
        validation: described.validation
      })
    } catch (err) {
      console.error('[tt2] POST /timetables/:id/validate error:', err)
      res.status(500).json({ error: 'Could not validate timetable. Please try again.' })
    }
  })

  // -- review a saved timetable before generation ---------------------------

  router.post('/timetables/:id/review', async (req, res) => {
    try {
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })
      res.json({ ok: true, review: buildConfigReview(doc.config) })
    } catch (err) {
      console.error('[tt2] POST /timetables/:id/review error:', err)
      res.status(500).json({ error: 'Could not review timetable configuration. Please try again.' })
    }
  })

  // -- capacity-aware automatic allocation for all selected classes ---------

  router.post('/timetables/:id/auto-fill', async (req, res) => {
    try {
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })

      const config = normaliseConfig(doc.config)
      const allocation = allocateMultiClass(config)
      if (!allocation.ok) {
        return res.status(400).json({
          error: allocation.error || 'Could not auto-fill the curriculum.',
          diagnostics: allocation.diagnostics || []
        })
      }
      const nextConfig = applyAllocationToConfig(config, allocation)
      const updated = await store.update(tenantId, req.params.id, { config: nextConfig })
      res.json({
        ok: true,
        timetable: describeDocument(updated),
        diagnostics: allocation.diagnostics || [],
        changes: allocation.changes || [],
        review: buildConfigReview(nextConfig)
      })
    } catch (err) {
      console.error('[tt2] POST /timetables/:id/auto-fill error:', err)
      res.status(500).json({ error: 'Could not auto-fill the curriculum. Please try again.' })
    }
  })

  // -- generate ------------------------------------------------------------

  router.post('/timetables/:id/generate', async (req, res) => {
    try {
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })

      const config = normaliseConfig(doc.config)
      const check = validateConfig(config)
      if (!check.canGenerate) {
        return res.status(400).json({
          error: 'The timetable is not ready to generate yet.',
          errors: check.errors,
          warnings: check.warnings
        })
      }

      const body = req.body || {}
      const requested = body.options || {}
      const generateOptions = {
        nodeBudget: Math.min(MAX_GENERATE_OPTIONS.nodeBudget,
          Math.max(1, Number(requested.nodeBudget) || DEFAULT_GENERATE_OPTIONS.nodeBudget)),
        timeBudgetMs: Math.min(MAX_GENERATE_OPTIONS.timeBudgetMs,
          Math.max(50, Number(requested.timeBudgetMs) || DEFAULT_GENERATE_OPTIONS.timeBudgetMs))
      }

      // Manual pins become solver locks so hand-placed lessons survive.
      const locks = collectLocks(doc.grids)

      // Load slots used by saved timetables of OTHER classes in the same tenant.
      // Regenerating this class must not count its own old slots as busy.
      // busySlots are stored as { day: dayName, period: teachingNumber } so
      // buildSolverInput can map them onto THIS timetable's period columns.
      const busySlots = new Map()
      const allDocs = await store.list(tenantId)
      for (const other of allDocs) {
        if (String(other.id) === String(doc.id)) continue
        const otherConfig = normaliseConfig(other.config)
        const otherPeriods = buildPeriods(otherConfig).periods
        const grids = other.grids || {}
        for (const grid of Object.values(grids)) {
          for (const cell of Object.values(grid || {})) {
            if (!cell.teacherId || !cell.subjectId) continue
            const periodInfo = otherPeriods[Number(cell.period)]
            const teachingNumber = cell.teachingNumber || (periodInfo && periodInfo.teachingNumber)
            if (!teachingNumber) continue
            const dayName = otherConfig.days[Number(cell.day)] || String(cell.day)
            const teacherKey = String(cell.teacherId)
            let set = busySlots.get(teacherKey)
            if (!set) { set = new Set(); busySlots.set(teacherKey, set) }
            set.add({ day: dayName, period: Number(teachingNumber) })
          }
        }
      }

      const solverInput = buildSolverInput(config, { locks, busySlots })

      const result = generateTimetable(solverInput, generateOptions)

      // Manual cells are re-applied over the solver output (a solver lock may
      // have moved a lesson elsewhere, the user's pin wins).
    const manualCells = {}
    for (const grid of Object.values(doc.grids || {})) {
      for (const [key, cell] of Object.entries(grid || {})) {
        if (cell.locked) manualCells[key] = cell
      }
    }
    const merged = buildGrids(config, result.entries, manualCells)

    const report = {
      ok: result.ok,
      stats: result.stats,
      violations: result.violations || [],
      softPenalties: result.softPenalties || [],
      diagnostics: enrichDiagnostics(config, result.diagnostics),
      score: result.score
    }

    // On failure, never wipe timetables that already exist. If this document
    // has no saved lessons yet, keep one empty grid entry per selected class so
    // every class still appears in the results screen.
    let gridsToSave = merged
    if (!result.ok) {
      const existing = doc.grids && typeof doc.grids === 'object' ? doc.grids : {}
      const hasExistingLessons = Object.values(existing).some(grid =>
        grid && Object.values(grid).some(cell => cell && cell.subjectId))
      if (hasExistingLessons) {
        gridsToSave = existing
      } else {
        gridsToSave = buildGrids(config, [], manualCells)
      }
    }

    const patch = {
      grids: gridsToSave,
      report,
      status: 'draft',
      snapshotLabel: result.ok ? 'Generated whole-school timetable' : 'Generation failed — existing timetables kept',
      actor: (req.user && req.user.login_id) || 'admin'
    }
    if (result.ok) patch.generatedAt = new Date().toISOString()

    const updated = await store.update(tenantId, req.params.id, patch)

    res.json({
      ok: true,
      timetable: describeDocument(updated),
      report,
      diagnostics: report.diagnostics
    })
    } catch (err) {
      console.error('[tt2] POST /timetables/:id/generate error:', err)
      res.status(500).json({ error: 'Could not generate timetable. Please try again.' })
    }
  })

  // -- partial regeneration (selected classes only, keeping other classes + locks) --

  router.post('/timetables/:id/regenerate-classes', async (req, res) => {
    try {
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })

      const body = req.body || {}
      const selected = new Set(asArray(body.classIds).map(String))
      if (selected.size === 0) {
        return res.status(400).json({ error: 'Select at least one class to regenerate.' })
      }

      const config = normaliseConfig(doc.config)
      const knownClassIds = new Set(config.classes.map(c => String(c.id)))
      const unknown = [...selected].filter(id => !knownClassIds.has(id))
      if (unknown.length) {
        return res.status(400).json({ error: `Unknown class selected: ${unknown.join(', ')}.` })
      }

      const check = validateConfig(config)
      if (!check.canGenerate) {
        return res.status(400).json({ error: 'The timetable is not ready to generate yet.', errors: check.errors })
      }

      // Lock all existing cells in non-selected classes AND locked cells in selected classes
      const pinnedGrids = {}
      const manualCells = {}
      for (const [cid, grid] of Object.entries(doc.grids || {})) {
        const keepAll = !selected.has(String(cid))
        const nextGrid = {}
        for (const [k, cell] of Object.entries(grid || {})) {
          if (keepAll || cell.locked) {
            nextGrid[k] = { ...cell, locked: true }
            manualCells[k] = keepAll ? cell : { ...cell, locked: true }
          }
        }
        pinnedGrids[cid] = nextGrid
      }

      const locks = collectLocks(pinnedGrids)
      const solverInput = buildSolverInput(config, { locks })
      const result = generateTimetable(solverInput, DEFAULT_GENERATE_OPTIONS)

      // Restore original lock flags for non-selected classes so they don't all stay locked forever
      const merged = buildGrids(config, result.entries, {})
      for (const [cid, grid] of Object.entries(doc.grids || {})) {
        if (!selected.has(String(cid)) && grid) {
          merged[cid] = { ...grid }
        } else if (merged[cid]) {
          for (const [k, cell] of Object.entries(grid || {})) {
            if (cell.locked) merged[cid][k] = { ...cell }
          }
        }
      }

      const fullValidation = validateTimetable(buildSolverInput(config), gridToEntries(merged))
      const report = {
        ok: result.ok && fullValidation.ok,
        stats: result.stats,
        violations: fullValidation.hard || [],
        softPenalties: fullValidation.soft || [],
        diagnostics: enrichDiagnostics(config, result.diagnostics),
        score: fullValidation.score
      }

      // A partial regeneration that breaks the whole-school timetable is not a
      // successful edit: reject it before anything is persisted.
      if (!report.ok) {
        const conflicts = [
          ...report.violations.map(v => enrichDiagnostics(config, [v])[0] || v),
          ...report.diagnostics
        ]
        return res.status(409).json({
          error: 'Regeneration failed because the whole timetable would no longer be valid.',
          report,
          conflicts
        })
      }

      const updated = await store.update(tenantId, req.params.id, {
        grids: merged,
        report,
        status: 'draft',
        generatedAt: new Date().toISOString(),
        snapshotLabel: `Regenerated ${selected.size} class(es)`,
        actor: (req.user && req.user.login_id) || 'admin'
      })

      res.json({ ok: true, timetable: describeDocument(updated), report })
    } catch (err) {
      console.error('[tt2] POST /timetables/:id/regenerate-classes error:', err)
      res.status(500).json({ error: 'Could not regenerate selected classes.' })
    }
  })

  // -- toggle lock on an existing cell -------------------------------------

  router.post('/timetables/:id/cell/lock', async (req, res) => {
    try {
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })

      const body = req.body || {}
      const classId = String(body.classId || '')
      const day = Number(body.day)
      const column = Number(body.period)
      const key = cellKey(classId, day, column)

      const grids = { ...(doc.grids || {}) }
      const grid = { ...(grids[classId] || {}) }
      if (!grid[key]) {
        return res.status(404).json({ error: 'No lesson found in that slot.' })
      }
      const nextLocked = body.locked !== undefined ? Boolean(body.locked) : !grid[key].locked
      grid[key] = { ...grid[key], locked: nextLocked }
      grids[classId] = grid

      const updated = await store.update(tenantId, req.params.id, { grids, status: 'draft' })
      res.json({ ok: true, locked: nextLocked, timetable: describeDocument(updated) })
    } catch (err) {
      console.error('[tt2] POST /timetables/:id/cell/lock error:', err)
      res.status(500).json({ error: 'Could not update lock state.' })
    }
  })

  // -- versioning, approval & publishing -----------------------------------

  function canApproveOrPublish(req) {
    if (devAuth) return true
    const role = req.user && req.user.role
    return role === 'admin' || role === 'super_admin'
  }

  router.post('/timetables/:id/approve', async (req, res) => {
    try {
      if (!canApproveOrPublish(req)) {
        return res.status(403).json({ error: 'Only an administrator can approve timetables.' })
      }
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })

      const described = describeDocument(doc)
      if (!described.validation.ok || described.overview.unscheduledPeriods > 0) {
        return res.status(409).json({
          error: 'Cannot approve an incomplete timetable or one with hard constraint violations.',
          validation: described.validation
        })
      }

      const updated = await store.update(tenantId, req.params.id, {
        status: 'approved',
        approvedAt: new Date().toISOString(),
        snapshotLabel: 'Approved timetable',
        actor: (req.user && req.user.login_id) || 'admin'
      })
      res.json({ ok: true, timetable: describeDocument(updated) })
    } catch (err) {
      console.error('[tt2] POST /timetables/:id/approve error:', err)
      res.status(500).json({ error: 'Could not approve timetable.' })
    }
  })

  router.post('/timetables/:id/publish', async (req, res) => {
    try {
      if (!canApproveOrPublish(req)) {
        return res.status(403).json({ error: 'Only an administrator can publish timetables.' })
      }
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })

      const described = describeDocument(doc)
      if (!described.validation.ok || described.overview.unscheduledPeriods > 0) {
        return res.status(409).json({
          error: 'Cannot publish an incomplete timetable or one with hard constraint violations.',
          validation: described.validation
        })
      }

      const now = new Date().toISOString()
      const publishedSnapshot = {
        publishedAt: now,
        config: described.config,
        grids: doc.grids || {},
        periods: described.periods,
        days: described.days
      }
      const updated = await store.update(tenantId, req.params.id, {
        status: 'published',
        approvedAt: doc.approvedAt || now,
        publishedAt: now,
        publishedSnapshot,
        snapshotLabel: 'Published timetable',
        actor: (req.user && req.user.login_id) || 'admin'
      })
      res.json({ ok: true, timetable: describeDocument(updated) })
    } catch (err) {
      console.error('[tt2] POST /timetables/:id/publish error:', err)
      res.status(500).json({ error: 'Could not publish timetable.' })
    }
  })

  router.get('/timetables/:id/versions', async (req, res) => {
    try {
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })
      const described = describeDocument(doc)
      res.json({ ok: true, versions: described.versions })
    } catch (err) {
      res.status(500).json({ error: 'Could not load version history.' })
    }
  })

  router.post('/timetables/:id/versions/:versionId/restore', async (req, res) => {
    try {
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })

      const ver = (doc.versions || []).find(v => String(v.id) === String(req.params.versionId))
      if (!ver) return res.status(404).json({ error: 'Version not found.' })

      const updated = await store.update(tenantId, req.params.id, {
        grids: ver.grids || {},
        report: ver.report || doc.report,
        status: 'draft',
        snapshotLabel: `Restored "${ver.label}"`,
        actor: (req.user && req.user.login_id) || 'admin'
      })
      res.json({ ok: true, timetable: describeDocument(updated) })
    } catch (err) {
      console.error('[tt2] POST /versions/:versionId/restore error:', err)
      res.status(500).json({ error: 'Could not restore version.' })
    }
  })

  // Published-only read endpoint (never exposes unpublished drafts)
  router.get('/published', async (req, res) => {
    try {
      const tenantId = tenantOf(req, devAuth)
      const list = await store.list(tenantId)
      const published = []
      for (const item of list) {
        const full = await store.get(tenantId, item.id)
        if (full && full.publishedSnapshot) {
          published.push({
            id: full.id,
            name: full.name,
            publishedAt: full.publishedSnapshot.publishedAt,
            config: full.publishedSnapshot.config,
            grids: full.publishedSnapshot.grids,
            periods: full.publishedSnapshot.periods,
            days: full.publishedSnapshot.days
          })
        }
      }
      res.json({ ok: true, timetables: published })
    } catch (err) {
      res.status(500).json({ error: 'Could not load published timetables.' })
    }
  })

  // -- manual placement ----------------------------------------------------

  router.post('/timetables/:id/place', async (req, res) => {
    try {
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })

      const body = req.body || {}
      const config = normaliseConfig(doc.config)
      const { periods } = buildPeriods(config)

      const classId = String(body.classId || '')
      const subjectId = String(body.subjectId || '')
      const day = Number(body.day)
      const column = Number(body.period)

      if (!config.classes.some(c => c.id === classId)) {
        return res.status(400).json({ error: 'Unknown class.' })
    }
    if (!config.subjects.some(s => s.id === subjectId)) {
      return res.status(400).json({ error: 'Unknown subject.' })
    }
    if (!Number.isInteger(day) || day < 0 || day >= config.days.length) {
      return res.status(400).json({ error: 'Unknown day.' })
    }
    if (!Number.isInteger(column) || !periods[column]) {
      return res.status(400).json({ error: 'Unknown period.' })
    }
    if (periods[column].kind !== 'teaching') {
      return res.status(400).json({ error: `"${periods[column].label}" is a break, not a teaching period.` })
    }

    const key = cellKey(classId, day, column)

    // Placing into a slot that already holds a lesson REPLACES it — the user
    // clicked that cell and chose a subject, so the previous occupant goes.
    // The old teacher is freed automatically because the cell is overwritten.

    // Teacher: honour an explicit choice, otherwise pick the least loaded.
    let teacher = null
    let reason = ''
    if (body.teacherId) {
      teacher = config.teachers.find(t => t.id === String(body.teacherId)) || null
      if (!teacher) return res.status(400).json({ error: 'Unknown teacher.' })
      if (!teacher.subjectIds.includes(subjectId)) {
        return res.status(400).json({ error: `${teacher.name} is not qualified for that subject.` })
      }
      if (teacherBusy(doc.grids, teacher.id, day, column, key)) {
        return res.status(409).json({ error: `${teacher.name} is already teaching another class in this slot.` })
      }
      if (teacherUnavailable(config, teacher, day, column)) {
        return res.status(409).json({ error: `${teacher.name} is marked unavailable in this slot.` })
      }
    } else {
      const picked = pickTeacher(config, subjectId, classId, day, column, doc.grids, key)
      teacher = picked.teacher
      reason = picked.reason
      if (!teacher) return res.status(409).json({ error: reason })
    }

    const subject = config.subjects.find(s => s.id === subjectId)
    const cell = {
      classId,
      day,
      period: column,
      teachingNumber: periods[column].teachingNumber,
      subjectId,
      teacherId: teacher.id,
      roomId: (subject && subject.roomId) || null,
      locked: true,
      manual: true
    }

    const grids = { ...(doc.grids || {}) }
    const grid = { ...(grids[classId] || {}) }
    grid[key] = cell
    grids[classId] = grid

    const updated = await store.update(tenantId, req.params.id, { grids, status: 'draft' })
    res.json({ ok: true, cell, timetable: describeDocument(updated) })
    } catch (err) {
      console.error('[tt2] POST /timetables/:id/place error:', err)
      res.status(500).json({ error: 'Could not place lesson. Please try again.' })
    }
  })

  // -- clear a cell --------------------------------------------------------

  router.delete('/timetables/:id/cell', async (req, res) => {
    try {
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })

      const body = req.body || {}
      const classId = String(body.classId || '')
      const day = Number(body.day)
      const column = Number(body.period)
      const key = cellKey(classId, day, column)

      const grids = { ...(doc.grids || {}) }
      const grid = { ...(grids[classId] || {}) }
      delete grid[key]
      grids[classId] = grid

      const updated = await store.update(tenantId, req.params.id, { grids, status: 'draft' })
      res.json({ ok: true, timetable: describeDocument(updated) })
    } catch (err) {
      console.error('[tt2] DELETE /timetables/:id/cell error:', err)
      res.status(500).json({ error: 'Could not clear lesson. Please try again.' })
    }
  })

  // -- date overrides -------------------------------------------------------

  /**
   * Retrieve all date-specific overrides for a timetable.
   * GET /timetables/:id/date-overrides
   */
  router.get('/timetables/:id/date-overrides', async (req, res) => {
    try {
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })

      const config = normaliseConfig(doc.config)
      res.json({
        ok: true,
        dateOverrides: config.dateOverrides || {}
      })
    } catch (err) {
      console.error('[tt2] GET /timetables/:id/date-overrides error:', err)
      res.status(500).json({ error: 'Could not load date overrides. Please try again.' })
    }
  })

  /**
   * Create or update a date-specific override.
   * POST /timetables/:id/date-overrides
   */
  router.post('/timetables/:id/date-overrides', async (req, res) => {
    try {
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })

      const body = req.body || {}
      const date = String(body.date || '').trim()
      const timing = body.timing || {}

      // Validate date format (YYYY-MM-DD)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ error: 'Date must be in YYYY-MM-DD format.' })
    }

    // Validate date is a real calendar date
    const dateObj = new Date(date)
    if (isNaN(dateObj.getTime())) {
      return res.status(400).json({ error: 'Invalid date.' })
    }

    const config = normaliseConfig(doc.config)

    // Check if date falls on a configured school day
    // Map Date.getDay() to ALL_DAYS index (Monday=0 in ALL_DAYS, but getDay()=1 for Monday)
    const dayIndex = dateObj.getDay() // 0=Sunday, 1=Monday, ...
    const dayMapping = { 1: 0, 2: 1, 3: 2, 4: 3, 5: 4, 6: 5, 0: null }
    const allDaysIndex = dayMapping[dayIndex]
    const dayName = allDaysIndex !== null ? ALL_DAYS[allDaysIndex] : null
    if (!dayName || !config.days.includes(dayName)) {
      return res.status(400).json({
        error: `${dayName || 'Unknown'} is not a configured school day.`,
        details: `Current school days: ${config.days.join(', ')}`
      })
    }

    // Validate timing structure using the same normalisation as wizard
    const testConfig = {
      ...config,
      dateOverrides: {
        ...config.dateOverrides,
        [date]: timing
      }
    }
    const normalised = normaliseConfig(testConfig)
    const check = validateConfig(normalised)

    if (!check.canGenerate) {
      return res.status(400).json({
        error: 'Invalid timing configuration for this date.',
        details: check.errors
      })
    }

    // Apply the override (dateOverrides are separate from dayOverrides)
    const updatedConfig = {
      ...config,
      dateOverrides: {
        ...config.dateOverrides,
        [date]: normalised.dateOverrides[date]
      }
    }

    const updated = await store.update(tenantId, req.params.id, { config: updatedConfig })
    res.json({
      ok: true,
      timetable: describeDocument(updated),
      dateOverrides: updatedConfig.dateOverrides
    })
    } catch (err) {
      console.error('[tt2] POST /timetables/:id/date-overrides error:', err)
      res.status(500).json({ error: 'Could not save date override. Please try again.' })
    }
  })

  /**
   * Delete a date-specific override.
   * DELETE /timetables/:id/date-overrides/:date
   */
  router.delete('/timetables/:id/date-overrides/:date', async (req, res) => {
    try {
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })

      const date = String(req.params.date || '').trim()

      // Validate date format
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ error: 'Date must be in YYYY-MM-DD format.' })
      }

      const config = normaliseConfig(doc.config)

      // Check if override exists
      if (!config.dateOverrides || !config.dateOverrides[date]) {
        return res.status(404).json({ error: 'No override found for this date.' })
      }

      // Remove the override (does not affect dayOverrides)
      const updatedConfig = {
        ...config,
        dateOverrides: { ...config.dateOverrides }
      }
      delete updatedConfig.dateOverrides[date]

      const updated = await store.update(tenantId, req.params.id, { config: updatedConfig })
      res.json({
        ok: true,
        timetable: describeDocument(updated),
        dateOverrides: updatedConfig.dateOverrides
      })
    } catch (err) {
      console.error('[tt2] DELETE /timetables/:id/date-overrides/:date error:', err)
      res.status(500).json({ error: 'Could not remove date override. Please try again.' })
    }
  })

  /**
   * Apply timing settings to multiple selected weekdays in one request.
   * POST /timetables/:id/apply-batch-timing
   */
  router.post('/timetables/:id/apply-batch-timing', async (req, res) => {
    try {
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })

      const body = req.body || {}
      const weekdays = body.weekdays || []
      const timing = body.timing || {}

      const config = normaliseConfig(doc.config)

      // Validate weekdays array
      if (!Array.isArray(weekdays) || weekdays.length === 0) {
        return res.status(400).json({ error: 'At least one weekday must be selected.' })
    }

    // Only update selected weekdays, preserve others
    const updatedDayOverrides = { ...config.dayOverrides }
    let updatedCount = 0
    const skippedDays = []

    for (const day of weekdays) {
      if (!ALL_DAYS.includes(day)) {
        skippedDays.push({ day, reason: 'Not a valid weekday' })
        continue
      }

      if (!config.days.includes(day)) {
        skippedDays.push({ day, reason: 'Not a configured school day' })
        continue
      }

      // Apply timing only to selected days
      const rawDuration = timing.durationType || body.durationType
      const durationType = ['week', 'month', 'indefinite'].includes(rawDuration) ? rawDuration : 'indefinite'
      let expiresAt = timing.expiresAt || body.expiresAt || null
      if (!expiresAt && durationType === 'week') {
        expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
      } else if (!expiresAt && durationType === 'month') {
        expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
      }
      updatedDayOverrides[day] = {
        periodDuration: timing.periodDuration !== undefined ? Number(timing.periodDuration) : config.periodDuration,
        startTime: timing.startTime || config.startTime,
        breakDuration: timing.breakDuration !== undefined ? Number(timing.breakDuration) : null,
        durationType,
        expiresAt,
        createdAt: new Date().toISOString()
      }
      updatedCount++
    }

    // Set dayTimingMode to custom if any overrides exist
    const hasOverrides = Object.keys(updatedDayOverrides).length > 0
    const newConfig = {
      ...config,
      dayTimingMode: hasOverrides ? 'custom' : 'all',
      dayOverrides: updatedDayOverrides
    }

    // Validate the new configuration
    const check = validateConfig(newConfig)
    if (!check.canGenerate) {
      return res.status(400).json({
        error: 'Invalid timing configuration.',
        details: check.errors
      })
    }

    const updated = await store.update(tenantId, req.params.id, { config: newConfig })
    res.json({
      ok: true,
      timetable: describeDocument(updated),
      updatedCount,
      skippedDays,
      message: `Applied timing to ${updatedCount} day(s).`
    })
    } catch (err) {
      console.error('[tt2] POST /timetables/:id/apply-batch-timing error:', err)
      res.status(500).json({ error: 'Could not apply batch timing. Please try again.' })
    }
  })

  // -- CSV export ----------------------------------------------------------

  router.get('/timetables/:id/export.csv', async (req, res) => {
    try {
      const tenantId = tenantOf(req, devAuth)
      const doc = await store.get(tenantId, req.params.id)
      if (!doc) return res.status(404).json({ error: 'Timetable not found.' })

      const config = normaliseConfig(doc.config)
      const { periods } = buildPeriods(config)
      const grids = doc.grids || {}

      const subjectName = id => {
        const s = config.subjects.find(x => x.id === id)
        return s ? s.name : (id || '')
      }
      const teacherName = id => {
        const t = config.teachers.find(x => x.id === id)
        return t ? t.name : ''
      }

      const escape = value => {
        const s = String(value === null || value === undefined ? '' : value)
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
      }

      const lines = []
      for (const cls of config.classes) {
        const grid = grids[cls.id] || {}
        lines.push([`${config.schoolName || 'Timetable'}${config.branchName ? ' - ' + config.branchName : ''} - ${cls.name}`].map(escape).join(','))
        lines.push(['Day', ...periods.map(p => `${p.label} (${p.kind === 'break' ? 'break' : p.label})`)].map(escape).join(','))
        config.days.forEach((dayName, dayIndex) => {
          const row = [dayName]
          for (const period of periods) {
            if (period.kind !== 'teaching') { row.push('—'); continue }
            const cell = grid[cellKey(cls.id, dayIndex, period.index)]
            row.push(cell ? `${subjectName(cell.subjectId)}${cell.teacherId ? ' (' + teacherName(cell.teacherId) + ')' : ''}` : '')
          }
          lines.push(row.map(escape).join(','))
        })
        lines.push('')
      }

      const csv = lines.join('\r\n')
      const filename = `${(doc.name || 'timetable').replace(/[^\w\-]+/g, '_')}.csv`
      res.setHeader('Content-Type', 'text/csv; charset=utf-8')
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
      res.send(csv)
    } catch (err) {
      console.error('[tt2] GET /timetables/:id/export.csv error:', err)
      res.status(500).json({ error: 'Could not export timetable. Please try again.' })
    }
  })

  return router
}

module.exports = { createTt2Router, READ_ROLES, WRITE_ROLES, pickTeacher, qualifiedTeachers }
