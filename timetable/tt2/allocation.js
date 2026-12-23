'use strict'

/**
 * Difficulty-based curriculum allocation
 *
 * Allocates weekly class periods to subjects based on difficulty weights,
 * with min/max constraints and support for admin manual edits.
 */

const DIFFICULTY_WEIGHTS = {
  easy: 1,
  medium: 2,
  difficult: 3
}

/**
 * Allocate periods to subjects based on difficulty
 *
 * @param {Array} subjects - Array of subjects with { id, name, difficult, minPerWeek, maxPerWeek, locked, manualCount }
 * @param {number} totalSlots - Total available teaching slots per week (days × periods)
 * @returns {{ allocations: Array, changes: Array, error: string|null }}
 */
function allocateByDifficulty(subjects, totalSlots) {
  const allocations = []
  const changes = []
  let remainingSlots = totalSlots

  // Validate subjects have required fields
  for (const s of subjects) {
    const weight = DIFFICULTY_WEIGHTS[s.difficult] || 2
    const min = s.minPerWeek !== undefined ? Math.max(0, s.minPerWeek) : 0
    const max = s.maxPerWeek !== undefined ? Math.max(min, s.maxPerWeek) : totalSlots
    const locked = s.locked || false
    const manualCount = s.manualCount !== undefined ? s.manualCount : null

    allocations.push({
      id: s.id,
      name: s.name,
      difficult: s.difficult,
      weight,
      min,
      max,
      locked,
      manualCount,
      allocated: locked ? (manualCount || 0) : 0
    })
  }

  // Check if sum of minimums exceeds total slots
  const sumMins = allocations.reduce((sum, s) => sum + s.min, 0)
  if (sumMins > totalSlots) {
    return {
      allocations,
      changes: [],
      error: `Impossible: minimum periods required (${sumMins}) exceeds available slots (${totalSlots}). Reduce some subject minimums.`
    }
  }

  // Phase 1: Give each subject its minimum
  for (const s of allocations) {
    if (!s.locked) {
      s.allocated = s.min
      remainingSlots -= s.min
    }
  }

  // Phase 2: Distribute remaining slots by difficulty weight (largest remainder method)
  if (remainingSlots > 0) {
    const unlocked = allocations.filter(s => !s.locked)
    const totalWeight = unlocked.reduce((sum, s) => sum + s.weight, 0)

    if (totalWeight > 0) {
      // Calculate fair shares
      const shares = unlocked.map(s => ({
        subject: s,
        fairShare: (s.weight / totalWeight) * remainingSlots,
        floor: Math.floor((s.weight / totalWeight) * remainingSlots)
      }))

      // Distribute floor values first
      let distributed = 0
      for (const share of shares) {
        const increase = Math.min(share.floor, share.subject.max - share.subject.allocated)
        share.subject.allocated += increase
        distributed += increase
      }

      // Distribute remainders to subjects with largest fractional parts
      const remainder = remainingSlots - distributed
      const withRemainder = shares
        .map(s => ({
          ...s,
          remainder: s.fairShare - s.floor
        }))
        .sort((a, b) => b.remainder - a.remainder)

      for (let i = 0; i < remainder && i < withRemainder.length; i++) {
        const s = withRemainder[i].subject
        if (s.allocated < s.max) {
          s.allocated += 1
          changes.push({
            subjectId: s.id,
            subjectName: s.name,
            type: 'allocation',
            from: s.allocated - 1,
            to: s.allocated,
            reason: 'Difficulty-based distribution'
          })
        }
      }
    }
  }

  // Phase 3: Handle subjects that hit their max, redistribute to others
  let needRedistribution = false
  for (const s of allocations) {
    if (s.allocated > s.max) {
      needRedistribution = true
      const excess = s.allocated - s.max
      s.allocated = s.max
      remainingSlots += excess
      changes.push({
        subjectId: s.id,
        subjectName: s.name,
        type: 'cap',
        from: s.max + excess,
        to: s.max,
        reason: `Hit maximum (${s.max})`
      })
    }
  }

  if (needRedistribution && remainingSlots > 0) {
    const unlocked = allocations.filter(s => !s.locked && s.allocated < s.max)
    const totalWeight = unlocked.reduce((sum, s) => sum + s.weight, 0)

    if (totalWeight > 0) {
      for (const s of unlocked) {
        if (remainingSlots <= 0) break
        const canTake = s.max - s.allocated
        if (canTake > 0) {
          const take = Math.min(canTake, Math.ceil((s.weight / totalWeight) * remainingSlots))
          s.allocated += take
          remainingSlots -= take
          changes.push({
            subjectId: s.id,
            subjectName: s.name,
            type: 'redistribution',
            from: s.allocated - take,
            to: s.allocated,
            reason: 'Received from capped subjects'
          })
        }
      }
    }
  }

  return {
    allocations: allocations.map(s => ({
      id: s.id,
      name: s.name,
      difficult: s.difficult,
      min: s.min,
      max: s.max,
      locked: s.locked,
      allocated: s.allocated
    })),
    changes,
    error: null
  }
}

/**
 * Rebalance allocations when admin edits break the total
 *
 * @param {Array} allocations - Current allocations with { id, allocated, min, max, locked }
 * @param {number} targetTotal - Target total slots (should equal days × periods)
 * @returns {{ allocations: Array, changes: Array, error: string|null }}
 */
function rebalance(allocations, targetTotal) {
  const currentTotal = allocations.reduce((sum, s) => sum + s.allocated, 0)
  const diff = targetTotal - currentTotal

  if (diff === 0) {
    return { allocations, changes: [], error: null }
  }

  const changes = []
  const unlocked = allocations.filter(s => !s.locked)

  if (diff > 0) {
    // Need to add periods - add to hardest unlocked subjects first
    const sortedByWeight = [...unlocked].sort((a, b) => {
      const weightA = DIFFICULTY_WEIGHTS[a.difficult] || 2
      const weightB = DIFFICULTY_WEIGHTS[b.difficult] || 2
      return weightB - weightA
    })

    for (const s of sortedByWeight) {
      if (diff <= 0) break
      const canAdd = s.max - s.allocated
      if (canAdd > 0) {
        const add = Math.min(canAdd, diff)
        s.allocated += add
        changes.push({
          subjectId: s.id,
          subjectName: s.name,
          type: 'auto-increase',
          from: s.allocated - add,
          to: s.allocated,
          reason: 'Auto-rebalanced to fit total slots'
        })
      }
    }
  } else {
    // Need to remove periods - remove from easiest unlocked subjects first
    const sortedByWeight = [...unlocked].sort((a, b) => {
      const weightA = DIFFICULTY_WEIGHTS[a.difficult] || 2
      const weightB = DIFFICULTY_WEIGHTS[b.difficult] || 2
      return weightA - weightB
    })

    for (const s of sortedByWeight) {
      if (diff >= 0) break
      const canRemove = s.allocated - s.min
      if (canRemove > 0) {
        const remove = Math.min(canRemove, Math.abs(diff))
        s.allocated -= remove
        changes.push({
          subjectId: s.id,
          subjectName: s.name,
          type: 'auto-decrease',
          from: s.allocated + remove,
          to: s.allocated,
          reason: 'Auto-rebalanced to fit total slots'
        })
      }
    }
  }

  const newTotal = allocations.reduce((sum, s) => sum + s.allocated, 0)
  if (newTotal !== targetTotal) {
    return {
      allocations,
      changes,
      error: `Cannot fit ${targetTotal} slots even after rebalancing. Total locked: ${allocations.filter(s => s.locked).reduce((sum, s) => sum + s.allocated, 0)}. Adjust some locked subjects or min/max limits.`
    }
  }

  return { allocations, changes, error: null }
}

/**
 * Capacity-aware allocation for ALL selected classes together.
 *
 * Each class starts with the difficulty-based weekly split. The allocation is
 * then reduced and rebalanced until the shared teacher pools in the solver
 * preflight can carry every lesson. This prevents auto-fill from creating an
 * impossible shared-teacher load when several classes are selected.
 *
 * @param {object} rawConfig - full wizard configuration
 * @returns {{ ok: boolean, error: string|null, allocations: object|null, diagnostics: Array, changes: Array }}
 */
function allocateMultiClass(rawConfig) {
  const { normaliseConfig } = require('./wizard')
  const { buildSolverInput } = require('./model')
  const { buildModel, preflight } = require('../solver')
  const config = normaliseConfig(rawConfig)
  const totalSlots = config.days.length * config.periodCount
  const changes = []

  if (!config.classes.length) return { ok: false, error: 'Select at least one class before auto-fill.', allocations: null, diagnostics: [], changes }
  if (!config.subjects.length) return { ok: false, error: 'Add at least one subject before auto-fill.', allocations: null, diagnostics: [], changes }
  if (totalSlots <= 0) return { ok: false, error: 'Add working days and teaching periods before auto-fill.', allocations: null, diagnostics: [], changes }

  const qualifiedBySubject = new Map()
  for (const subject of config.subjects) {
    qualifiedBySubject.set(subject.id, config.teachers.filter(t => t.subjectIds.includes(subject.id)))
  }

  // If a subject used by any class has no qualified teacher, report it instead
  // of silently dropping the subject from the allocation.
  const usedSubjectIds = new Set()
  for (const cls of config.classes) {
    const rows = config.curriculum.filter(r => r.classId === cls.id)
    const scope = rows.length ? rows.map(r => r.subjectId) : config.subjects.map(s => s.id)
    for (const id of scope) usedSubjectIds.add(id)
  }
  for (const id of usedSubjectIds) {
    const subject = config.subjects.find(s => s.id === id)
    if (!subject) continue
    if (!(qualifiedBySubject.get(id) || []).length) {
      return {
        ok: false,
        error: `Subject "${subject.name}" has no qualified teacher. Assign a teacher before auto-fill.`,
        allocations: null,
        diagnostics: [{ code: 'D_NO_TEACHER', message: `No qualified teacher is available for ${subject.name}.`, subjectId: id }],
        changes
      }
    }
  }

  const allocations = {}
  const limits = {}
  for (const cls of config.classes) {
    const rows = config.curriculum.filter(r => r.classId === cls.id)
    const scopedSubjects = rows.length
      ? config.subjects.filter(s => rows.some(r => r.subjectId === s.id))
      : config.subjects.slice()
    const defs = scopedSubjects.map(s => {
      const old = rows.find(r => r.subjectId === s.id)
      const locked = Boolean(s.locked)
      return {
        id: s.id,
        name: s.name,
        difficult: s.difficult,
        minPerWeek: Math.max(0, Number(s.minPerWeek) || 0),
        maxPerWeek: Number.isFinite(Number(s.maxPerWeek)) && Number(s.maxPerWeek) > 0 ? Number(s.maxPerWeek) : totalSlots,
        locked,
        manualCount: locked && old && Number(old.periodsPerWeek) > 0 ? Number(old.periodsPerWeek) : null
      }
    })
    const result = allocateByDifficulty(defs, totalSlots)
    if (result.error) {
      return { ok: false, error: result.error, allocations: null, diagnostics: [], changes }
    }
    allocations[cls.id] = {}
    limits[cls.id] = {}
    for (const a of result.allocations) {
      allocations[cls.id][a.id] = a.allocated
      limits[cls.id][a.id] = { min: a.min, max: a.max, locked: a.locked, weight: DIFFICULTY_WEIGHTS[a.difficult] || 2 }
    }
    for (const ch of result.changes) changes.push({ ...ch, classId: cls.id })
  }

  const buildCandidate = () => {
    const curriculum = []
    for (const cls of config.classes) {
      for (const subject of config.subjects) {
        const count = allocations[cls.id] && allocations[cls.id][subject.id]
        if (!count || count <= 0) continue
        const old = config.curriculum.find(r => r.classId === cls.id && r.subjectId === subject.id)
        curriculum.push({
          id: old && old.id ? old.id : `req_${cls.id}_${subject.id}`,
          classId: cls.id,
          subjectId: subject.id,
          periodsPerWeek: count,
          teacherIds: old && Array.isArray(old.teacherIds) ? old.teacherIds.slice() : [],
          roomId: old && old.roomId ? old.roomId : null
        })
      }
    }
    return { ...config, curriculum }
  }

  const capacityCodes = new Set(['D_CLASS_OVERFLOW', 'D_REQUIREMENT_CAPACITY', 'D_TEACHER_OVERLOAD', 'D_POOL_OVERLOAD'])
  const preflightFor = (candidate) => {
    const input = buildSolverInput(candidate)
    const built = buildModel(input)
    if (built.errors.length) return built.errors
    return preflight(built.model)
  }

  let diagnostics = preflightFor(buildCandidate())
  const isCapacity = d => capacityCodes.has(d.code)
  const blocking = () => diagnostics.filter(isCapacity)

  const pairsFor = (diag) => {
    const detail = diag.detail || {}
    if (detail.groups && detail.groups.length) {
      const wanted = new Set(detail.groups.map(String))
      const pairs = []
      for (const cls of config.classes) {
        for (const subject of config.subjects) {
          if (wanted.has(`${cls.id}/${subject.id}`)) pairs.push({ classId: cls.id, subjectId: subject.id })
        }
      }
      if (pairs.length) return pairs
    }
    if (detail.classId && detail.subjectId) return [{ classId: detail.classId, subjectId: detail.subjectId }]
    if (detail.classId) {
      return config.classes.filter(c => String(c.id) === String(detail.classId))
        .flatMap(cls => config.subjects.filter(s => allocations[cls.id] && allocations[cls.id][s.id] > 0).map(s => ({ classId: cls.id, subjectId: s.id })))
    }
    return []
  }

  const reducible = (pair) => {
    const lim = limits[pair.classId] && limits[pair.classId][pair.subjectId]
    const current = allocations[pair.classId] && allocations[pair.classId][pair.subjectId]
    if (!lim || current === undefined) return false
    if (lim.locked) return false
    return current > lim.min
  }

  let guard = 0
  while (blocking().length && guard < 500) {
    guard += 1
    const diag = blocking()[0]
    const candidates = pairsFor(diag).filter(reducible)
    if (!candidates.length) {
      return {
        ok: false,
        error: `Cannot auto-fill within teacher capacity: ${diag.message}`,
        allocations: null,
        diagnostics,
        changes
      }
    }
    candidates.sort((a, b) => {
      const la = limits[a.classId][a.subjectId]
      const lb = limits[b.classId][b.subjectId]
      return la.weight - lb.weight ||
        allocations[b.classId][b.subjectId] - allocations[a.classId][a.subjectId] ||
        String(a.classId).localeCompare(String(b.classId))
    })
    const chosen = candidates[0]
    const lim = limits[chosen.classId][chosen.subjectId]
    allocations[chosen.classId][chosen.subjectId] -= 1
    const subject = config.subjects.find(s => s.id === chosen.subjectId)
    changes.push({
      classId: chosen.classId,
      subjectId: chosen.subjectId,
      subjectName: subject ? subject.name : chosen.subjectId,
      type: 'capacity-reduction',
      reason: diag.code,
      to: allocations[chosen.classId][chosen.subjectId]
    })
    diagnostics = preflightFor(buildCandidate())
    // Keep reducing only the limits used for this reset loop.
    void lim
  }

  if (diagnostics.some(d => !isCapacity(d) && d.code !== 'D_BAD_LOCK' && d.code !== 'D_LOCK_CLASH')) {
    const first = diagnostics[0]
    return {
      ok: false,
      error: `Cannot auto-fill for this configuration: ${first.message || first.code}`,
      allocations: null,
      diagnostics,
      changes
    }
  }

  // Add free capacity back, hardest subjects first, while the solver preflight
  // stays clean. This fills otherwise empty periods without breaking capacity.
  for (const cls of config.classes) {
    let classTotal = Object.values(allocations[cls.id]).reduce((s, n) => s + n, 0)
    const order = config.subjects
      .filter(s => allocations[cls.id][s.id] !== undefined)
      .slice()
      .sort((a, b) => (DIFFICULTY_WEIGHTS[b.difficult] || 2) - (DIFFICULTY_WEIGHTS[a.difficult] || 2))
    for (const subject of order) {
      while (classTotal < totalSlots) {
        const lim = limits[cls.id][subject.id]
        if (!lim || lim.locked) break
        if (allocations[cls.id][subject.id] >= lim.max) break
        allocations[cls.id][subject.id] += 1
        const trial = preflightFor(buildCandidate())
        if (trial.length) {
          allocations[cls.id][subject.id] -= 1
          break
        }
        diagnostics = trial
        classTotal += 1
      }
    }
  }

  return { ok: true, error: null, allocations, diagnostics, changes }
}

/** Apply the multi-class allocation to a config and pin unambiguous teachers. */
function applyAllocationToConfig(rawConfig, result) {
  const { normaliseConfig } = require('./wizard')
  const config = normaliseConfig(rawConfig)
  if (!result || !result.allocations) return config
  const rows = []
  for (const cls of config.classes) {
    const alloc = result.allocations[cls.id] || {}
    for (const subject of config.subjects) {
      if (!(subject.id in alloc)) continue
      const count = alloc[subject.id]
      if (!count || count <= 0) continue
      const old = config.curriculum.find(r => r.classId === cls.id && r.subjectId === subject.id)
      const row = {
        id: old && old.id ? old.id : `req_${cls.id}_${subject.id}`,
        classId: cls.id,
        subjectId: subject.id,
        periodsPerWeek: count,
        teacherIds: old && Array.isArray(old.teacherIds) ? old.teacherIds.slice() : [],
        roomId: old && old.roomId ? old.roomId : null
      }
      if (!row.teacherIds.length) {
        const qualified = config.teachers.filter(t => t.subjectIds.includes(subject.id))
        if (qualified.length === 1) row.teacherIds = [qualified[0].id]
      }
      rows.push(row)
    }
  }
  return { ...config, curriculum: rows }
}

module.exports = {
  allocateByDifficulty,
  rebalance,
  allocateMultiClass,
  applyAllocationToConfig,
  DIFFICULTY_WEIGHTS
}
