'use strict'

/**
 * tt2 — wizard schema.
 *
 * Single source of truth for the questions that MUST be answered before a
 * timetable can be generated, plus the validation that decides whether the
 * "Generate" button is allowed to fire.
 *
 * The questions are grouped into steps. The UI renders the steps; the review
 * screen summarises them; `validateConfig` decides what is still missing.
 *
 * The data model follows Timetablely's concept (tutors / courses / sessions)
 * but is shaped to feed The Eye's existing solver (`timetable/solver.js`),
 * which expects:
 *
 *   days        string[]                    working days
 *   periods     [{ label, kind }]           kind: 'teaching' | 'break'
 *   classes     [{ id, name }]              a group of students
 *   subjects    [{ id, name, difficult }]   a course
 *   teachers    [{ id, name, subjectIds, unavailableSlots, maxPerDay, maxPerWeek }]
 *   rooms       [{ id, name }]
 *   requirements[{ classId, subjectId, periodsPerWeek, teacherIds }]
 *   locks       [{ classId, subjectId, teacherId, roomId, day, period }]
 *   preferences { ... }
 */

const ALL_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

const DIFFICULTIES = ['easy', 'medium', 'difficult']

const {
  DEFAULT_DAYS,
  SOFT_SUBJECT_LIMIT_PER_TEACHER,
  BASE_PERIODS_PER_WEEK,
  MAX_SUGGESTED_PERIODS
} = require('./config/defaults')

/**
 * The closing time that older builds wrote into every config as a default.
 * No administrator ever chose it — it was a hardcoded fallback. It must never
 * override the admin's real timing, so when we see it we treat it as "no
 * closing-time limit" (the day simply ends when the last period finishes).
 */
const LEGACY_DEFAULT_END_TIME = '14:00'

function defaultConfig() {
  return {
    // -- Step 1: identity -------------------------------------------------
    schoolName: '',
    branchName: '',

    // -- Step 2: the shape of the week ------------------------------------
    days: [...DEFAULT_DAYS],
    startTime: '08:00',
    // The school's daily END is DERIVED from startTime + periods × duration + breaks.
    // This field is only an OPTIONAL latest-dismissal limit. null = no
    // limit (end time is whatever the calculation yields). It is intentionally
    // NOT a hardcoded 14:00 — that stale default used to override the admin's
    // chosen start time and produced the "ends at 2:00 PM … require until 7:20
    // PM" contradiction.
    endTime: null,
    periodCount: 6,          // TEACHING periods per day (breaks are extra columns)
    periodDuration: 40,      // minutes, default length of one class
    breaks: [],              // No default breaks - user must add them manually
    periodOverrides: {},     // { '3': 50 } — per teaching-period duration in minutes
    dayTimingMode: 'all',    // 'all' | 'custom'
    dayOverrides: {},        // { 'Friday': { periodDuration: 30, startTime: '08:00', breakDuration: 10 } }
    dateOverrides: {},       // PHASE 1: { '2026-11-15': { periodDuration, startTime, breakDuration } }

    // -- Step 3: classes (who is being taught) ----------------------------
    classes: [],             // [{ id, name, studentCount }]

    // -- Step 4: subjects --------------------------------------------------
    subjects: [],            // [{ id, name, difficult, roomId, minPerWeek, maxPerWeek }]

    // -- Step 5: teachers and what they teach -----------------------------
    teachers: [],            // [{ id, name, subjectIds, maxPerDay, maxPerWeek, unavailableSlots }]

    // -- Step 6: rooms (optional) ------------------------------------------
    rooms: [],               // [{ id, name, kind, capacity, unavailableSlots }]

    // -- Step 7: curriculum ------------------------------------------------
    // [{ classId, subjectId, periodsPerWeek, teacherIds, roomId }]
    curriculum: [],

    // -- Step 8: preferences -----------------------------------------------
    preferences: {
      maxSameSubjectPerDay: 1,
      avoidConsecutiveDifficult: true,
      balanceClassDays: true,
      balanceTeacherDays: true
    }
  }
}

/**
 * The wizard steps. `id` is the step key used by the UI; `title` and `blurb`
 * are shown in the step header; `fields` documents the questions so the review
 * screen can list exactly what was asked and what was answered.
 */
const STEPS = [
  {
    id: 'identity',
    title: 'School & Branch',
    blurb: 'Who is this timetable for?',
    fields: [
      { key: 'schoolName', question: 'School name', type: 'text', required: true },
      { key: 'branchName', question: 'Branch / campus (optional)', type: 'text', required: false }
    ]
  },
  {
    id: 'week',
    title: 'Working Days',
    blurb: 'Which days does the school operate?',
    fields: [
      { key: 'days', question: 'Working days', type: 'multi-select', required: true }
    ]
  },
  {
    id: 'periods',
    title: 'Periods & Duration',
    blurb: 'How long is a class, and how many are there in a day?',
    fields: [
      { key: 'periodCount', question: 'Teaching periods per day', type: 'number', required: true },
      { key: 'periodDuration', question: 'Class duration (minutes)', type: 'number', required: true },
      { key: 'startTime', question: 'School start time', type: 'time', required: true },
      { key: 'endTime', question: 'Latest dismissal time (optional limit — leave empty to auto-derive)', type: 'time', required: false },
      { key: 'breaks', question: 'Breaks & lunch', type: 'break-list', required: false },
      { key: 'periodOverrides', question: 'Per-period duration overrides', type: 'duration-list', required: false }
    ]
  },
  {
    id: 'classes',
    title: 'Classes',
    blurb: 'Which groups of students need a timetable?',
    fields: [
      { key: 'classes', question: 'Classes and their student counts', type: 'class-list', required: true }
    ]
  },
  {
    id: 'subjects',
    title: 'Subjects',
    blurb: 'What is taught? Mark difficult subjects so they are not scheduled back to back.',
    fields: [
      { key: 'subjects', question: 'Subjects, difficulty, special room', type: 'subject-list', required: true }
    ]
  },
  {
    id: 'teachers',
    title: 'Teachers & Their Subjects',
    blurb: 'Who teaches what? One teacher may teach two or three subjects.',
    fields: [
      { key: 'teachers', question: 'Teachers, subjects taught, daily and weekly workload caps', type: 'teacher-list', required: true }
    ]
  },
  {
    id: 'rooms',
    title: 'Rooms (Optional)',
    blurb: 'Only needed for schools with more than one room or specialist labs.',
    fields: [
      { key: 'rooms', question: 'Rooms and labs', type: 'room-list', required: false }
    ]
  },
  {
    id: 'curriculum',
    title: 'Curriculum',
    blurb: 'For each class, how many periods of each subject per week?',
    fields: [
      { key: 'curriculum', question: 'Periods per week per class and subject', type: 'curriculum-matrix', required: true }
    ]
  },
  {
    id: 'review-allocation',
    title: 'Review Allocation',
    blurb: 'Review and adjust how many periods each subject gets. Difficult subjects should have more periods.',
    fields: [
      { key: 'allocationReview', question: 'Subject allocation review', type: 'allocation-review', required: true }
    ]
  },
  {
    id: 'preferences',
    title: 'Preferences',
    blurb: 'How should the generator balance the week?',
    fields: [
      { key: 'preferences.maxSameSubjectPerDay', question: 'Maximum periods of one subject in a day', type: 'number', required: true },
      { key: 'preferences.avoidConsecutiveDifficult', question: 'Avoid two difficult subjects back to back', type: 'boolean', required: true },
      { key: 'preferences.balanceClassDays', question: 'Spread each class evenly across the week', type: 'boolean', required: true },
      { key: 'preferences.balanceTeacherDays', question: 'Spread each teacher evenly across the week', type: 'boolean', required: true }
    ]
  },
  {
    id: 'review',
    title: 'Review & Generate',
    blurb: 'Check the selected classes, subjects, teachers, missing assignments and conflicts before generating.',
    fields: [
      { key: 'review', question: 'Configuration review before generation', type: 'review', required: true }
    ]
  }
]

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function asNumber(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/**
 * Normalise a teacher's workload cap.
 *
 * Blank means "no limit". So does 0: a cap of zero periods would mean the
 * teacher can never teach anything, which is never what leaving the field
 * empty was meant to say — the UI shows blank as "auto".
 *
 * @returns {number|null} the cap, or null for "no limit"
 */
function workloadCap(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Math.round(asNumber(value, 0))
  return n > 0 ? n : null
}

function asTrimmedString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Blank and zero both mean "no capacity limit" for a room. */
function roomCapacity(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Math.round(asNumber(value, 0))
  return n > 0 ? n : null
}

/**
 * Room slots use the same shape as teacher unavailability: a day index (or day
 * name) plus a 1-based teaching-period number. Slots outside the configured
 * week are dropped before they can reach the solver.
 */
function normaliseRoomSlot(slot, days) {
  if (!slot) return null
  const rawDay = slot.day
  let day = -1
  if (Number.isInteger(rawDay) && rawDay >= 0 && rawDay < days.length) day = rawDay
  else if (typeof rawDay === 'string') day = days.findIndex(d => d.toLowerCase() === rawDay.trim().toLowerCase())
  const period = Math.round(asNumber(slot.period, -1))
  return day >= 0 && period >= 1 ? { day, period } : null
}

/**
 * Parse a time string (HH:MM) to minutes past midnight.
 * Returns 8:00 AM (480 minutes) as fallback for invalid input.
 */
function parseClock(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim())
  if (!match) return 8 * 60
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return 8 * 60
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return 8 * 60
  return hours * 60 + minutes
}

/**
 * Format minutes past midnight to 12-hour time string.
 * 480 → "8:00 AM", 780 → "1:00 PM"
 */
function formatClock(minutes) {
  const total = ((Math.round(minutes) % 1440) + 1440) % 1440
  const hours = Math.floor(total / 60)
  const mins = total % 60
  const suffix = hours >= 12 ? 'PM' : 'AM'
  const displayHour = hours % 12 === 0 ? 12 : hours % 12
  return mins === 0 ? `${displayHour}:00 ${suffix}` : `${displayHour}:${String(mins).padStart(2, '0')} ${suffix}`
}

/**
 * Calculate the school end time based on start time, periods, and breaks.
 * Returns minutes past midnight.
 */
function calculateEndTime(config) {
  let totalMinutes = parseClock(config.startTime)
  for (let i = 1; i <= config.periodCount; i++) {
    const override = config.periodOverrides[String(i)]
    totalMinutes += override || config.periodDuration
    for (const b of config.breaks) {
      if (b.afterPeriod === i) totalMinutes += b.duration
    }
  }
  return totalMinutes
}

/**
 * Coerce whatever came off the wire into a complete, well-typed config.
 * Unknown keys are dropped; missing keys get defaults. This is deliberately
 * forgiving so a half-finished wizard can be saved and resumed.
 */
/**
 * Normalise the optional "latest dismissal time" limit.
 *
 * The school's real end time is derived from the start time, the number and
 * length of periods, and any breaks. This field only exists to optionally cap
 * how late the day may run (e.g. a building that must be vacated by a certain
 * time). Because older builds hardcoded '14:00' here for every school, that
 * specific value is treated as "unset" — otherwise it would silently override
 * the administrator's chosen start time and produce the bogus
 * "ends at 2:00 PM … require until 7:20 PM" error.
 *
 * @returns {string|null} 'HH:MM' when a genuine limit is set, else null (no limit)
 */
function normaliseEndTimeLimit(value) {
  if (value === null || value === undefined) return null
  const str = String(value).trim()
  if (!/^\d{1,2}:\d{2}$/.test(str)) return null
  const hours = Number(str.split(':')[0])
  if (hours < 0 || hours > 23) return null
  // Migrate the legacy hardcoded default to "no limit".
  if (str === LEGACY_DEFAULT_END_TIME) return null
  return str
}

function normaliseConfig(raw) {
  const base = defaultConfig()
  const input = raw && typeof raw === 'object' ? raw : {}

  const days = asArray(input.days)
    .map(d => String(d))
    .filter(d => ALL_DAYS.includes(d))

  const breaks = asArray(input.breaks)
    .map((b, i) => ({
      id: asTrimmedString(b && b.id) || `break_${i + 1}`,
      afterPeriod: Math.max(0, Math.round(asNumber(b && b.afterPeriod, 0))),
      label: asTrimmedString(b && b.label) || 'Break',
      duration: Math.max(0, Math.round(asNumber(b && b.duration, 0)))
    }))
    .filter(b => b.afterPeriod > 0 && b.duration > 0)

  const periodOverrides = {}
  const overrides = input.periodOverrides && typeof input.periodOverrides === 'object' ? input.periodOverrides : {}
  for (const key of Object.keys(overrides)) {
    const idx = Math.round(asNumber(key, NaN))
    if (!Number.isFinite(idx) || idx < 1) continue
    const mins = Math.round(asNumber(overrides[key], NaN))
    if (!Number.isFinite(mins) || mins <= 0) continue
    periodOverrides[String(idx)] = mins
  }

  const dayTimingMode = input.dayTimingMode === 'custom' ? 'custom' : 'all'
  const dayOverrides = {}
  if (input.dayOverrides && typeof input.dayOverrides === 'object') {
    for (const [dayName, dVal] of Object.entries(input.dayOverrides)) {
      if (!ALL_DAYS.includes(dayName)) continue
      if (!dVal || typeof dVal !== 'object') continue
      const durationType = ['week', 'month', 'indefinite'].includes(dVal.durationType) ? dVal.durationType : 'indefinite'
      let expiresAt = dVal.expiresAt || null
      if (!expiresAt && durationType === 'week') {
        expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
      } else if (!expiresAt && durationType === 'month') {
        expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
      }
      dayOverrides[dayName] = {
        periodDuration: Math.max(15, Math.min(180, Math.round(asNumber(dVal.periodDuration, 30)))),
        startTime: /^\d{1,2}:\d{2}$/.test(String(dVal.startTime)) ? String(dVal.startTime) : '08:00',
        breakDuration: Math.max(0, Math.min(120, Math.round(asNumber(dVal.breakDuration, 10)))),
        durationType,
        expiresAt,
        createdAt: dVal.createdAt || new Date().toISOString()
      }
    }
  }

  // PHASE 1: Normalise date overrides (separate from recurring dayOverrides)
  const dateOverrides = {}
  if (input.dateOverrides && typeof input.dateOverrides === 'object') {
    for (const [dateStr, timing] of Object.entries(input.dateOverrides)) {
      // Validate date format YYYY-MM-DD
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        console.warn(`Invalid date format: ${dateStr}, skipping`)
        continue
      }

      // Validate date is a real calendar date
      const date = new Date(dateStr)
      if (isNaN(date.getTime())) {
        console.warn(`Invalid date: ${dateStr}, skipping`)
        continue
      }

      // Validate timing structure
      if (!timing || typeof timing !== 'object') continue

      dateOverrides[dateStr] = {
        periodDuration: Math.max(15, Math.min(180, Math.round(asNumber(timing.periodDuration, 30)))),
        startTime: /^\d{1,2}:\d{2}$/.test(String(timing.startTime)) ? String(timing.startTime) : '08:00',
        breakDuration: Math.max(0, Math.min(120, Math.round(asNumber(timing.breakDuration, 10))))
      }
    }
  }

  const classes = asArray(input.classes)
    .map((c, i) => ({
      id: asTrimmedString(c && c.id) || `class_${i + 1}`,
      name: asTrimmedString(c && c.name) || `Class ${i + 1}`,
      section: asTrimmedString(c && c.section) || '',
      studentCount: Math.max(0, Math.round(asNumber(c && c.studentCount, 0)))
    }))
    .filter(c => c.name)

  const rooms = asArray(input.rooms)
    .map((r, i) => ({
      id: asTrimmedString(r && r.id) || `room_${i + 1}`,
      name: asTrimmedString(r && r.name) || `Room ${i + 1}`,
      kind: ['classroom', 'science_lab', 'computer_lab', 'other'].includes(String(r && r.kind))
        ? String(r.kind) : 'classroom',
      capacity: roomCapacity(r && r.capacity),
      unavailableSlots: asArray(r && r.unavailableSlots)
        .map(slot => normaliseRoomSlot(slot, days))
        .filter(Boolean)
    }))
    .filter(r => r.name)

  const subjects = asArray(input.subjects)
    .map((s, i) => ({
      id: asTrimmedString(s && s.id) || `subject_${i + 1}`,
      name: asTrimmedString(s && s.name) || `Subject ${i + 1}`,
      difficult: DIFFICULTIES.includes(String(s && s.difficult)) ? String(s.difficult) : 'medium',
      roomId: asTrimmedString(s && s.roomId) || null,
      minPerWeek: Math.max(0, Math.round(asNumber(s && s.minPerWeek, 0))),
      maxPerWeek: roomCapacity(s && s.maxPerWeek),
      locked: Boolean(s && s.locked)
    }))
    .filter(s => s.name)

  const teachers = asArray(input.teachers)
    .map((t, i) => ({
      id: asTrimmedString(t && t.id) || `teacher_${i + 1}`,
      name: asTrimmedString(t && t.name) || `Teacher ${i + 1}`,
      subjectIds: Array.from(new Set(asArray(t && t.subjectIds).map(String))),
      maxPerDay: workloadCap(t && t.maxPerDay),
      maxPerWeek: workloadCap(t && t.maxPerWeek),
      unavailableSlots: asArray(t && t.unavailableSlots)
        .map(slot => ({
          day: Math.round(asNumber(slot && slot.day, -1)),
          period: Math.round(asNumber(slot && slot.period, -1))   // TEACHING-period index, 1-based
        }))
        .filter(slot => slot.day >= 0 && slot.period >= 1)
    }))
    .filter(t => t.name)

  const validClassIds = new Set(classes.map(c => c.id))
  const validSubjectIds = new Set(subjects.map(s => s.id))

  const curriculum = asArray(input.curriculum)
    .map((r, i) => ({
      id: asTrimmedString(r && r.id) || `req_${i + 1}`,
      classId: asTrimmedString(r && r.classId),
      subjectId: asTrimmedString(r && r.subjectId),
      periodsPerWeek: Math.max(0, Math.round(asNumber(r && r.periodsPerWeek, 0))),
      teacherIds: Array.from(new Set(asArray(r && r.teacherIds).map(String))),
      roomId: asTrimmedString(r && r.roomId) || null
    }))
    .filter(r => r.classId && r.subjectId && validClassIds.has(r.classId) && validSubjectIds.has(r.subjectId))

  const prefs = input.preferences && typeof input.preferences === 'object' ? input.preferences : {}

  return {
    schoolName: asTrimmedString(input.schoolName) || base.schoolName,
    branchName: asTrimmedString(input.branchName) || base.branchName,
    days: days.length ? days : base.days,
    startTime: /^\d{1,2}:\d{2}$/.test(String(input.startTime)) ? String(input.startTime) : base.startTime,
    // `endTime` is an OPTIONAL latest-dismissal limit, not the school's actual
    // end (that is derived from start + periods + breaks). A missing, invalid or
    // legacy-hardcoded '14:00' value means "no limit" (null) so it can never
    // contradict the admin's chosen start time. A real, explicitly chosen end
    // time is preserved.
    endTime: normaliseEndTimeLimit(input.endTime),
    periodCount: Math.max(0, Math.round(asNumber(input.periodCount, base.periodCount))),
    periodDuration: Math.max(0, Math.round(asNumber(input.periodDuration, base.periodDuration))),
    breaks,
    periodOverrides,
    dayTimingMode,
    dayOverrides,
    dateOverrides,
    classes,
    subjects,
    teachers,
    rooms,
    curriculum,
    preferences: {
      maxSameSubjectPerDay: Math.max(1, Math.round(asNumber(prefs.maxSameSubjectPerDay, base.preferences.maxSameSubjectPerDay))),
      avoidConsecutiveDifficult: prefs.avoidConsecutiveDifficult === undefined
        ? base.preferences.avoidConsecutiveDifficult
        : !!prefs.avoidConsecutiveDifficult,
      balanceClassDays: prefs.balanceClassDays === undefined
        ? base.preferences.balanceClassDays
        : !!prefs.balanceClassDays,
      balanceTeacherDays: prefs.balanceTeacherDays === undefined
        ? base.preferences.balanceTeacherDays
        : !!prefs.balanceTeacherDays
    }
  }
}

// ---------------------------------------------------------------------------
// Validation — what stands between the user and the Generate button
// ---------------------------------------------------------------------------

/**
 * @returns {{errors: string[], warnings: string[], canGenerate: boolean}}
 */
function makeError(msg, step) {
  const err = new String(msg)
  err.message = msg
  err.step = step
  err.toJSON = function () {
    return { message: String(this), step: this.step }
  }
  return err
}

/**
 * Validate a single step's questions.
 * @returns {{errors: any[], warnings: string[], canGenerate: boolean}}
 */
function validateStep(raw, stepId) {
  const config = normaliseConfig(raw)
  const errors = []
  const warnings = []

  switch (stepId) {
    case 'identity':
      if (!config.schoolName) errors.push(makeError('School name is required.', 'identity'))
      break

    case 'week':
      if (!config.days.length) errors.push(makeError('Select at least one working day.', 'week'))
      break

    case 'periods': {
      if (!config.periodCount) errors.push(makeError('Set how many teaching periods there are in a day.', 'periods'))
      if (!config.periodDuration) errors.push(makeError('Set the class duration in minutes.', 'periods'))
      else if (config.periodDuration < 15) errors.push(makeError('Class duration must be at least 15 minutes.', 'periods'))
      else if (config.periodDuration > 180) errors.push(makeError('Class duration must be 180 minutes or less.', 'periods'))

      const calculatedEndMinutes = calculateEndTime(config)
      const limitMins = config.endTime === null ? null : parseClock(config.endTime)

      if (limitMins !== null && limitMins <= parseClock(config.startTime)) {
        errors.push(makeError('The latest dismissal time must be after the school start time.', 'periods'))
      }

      for (const [key, mins] of Object.entries(config.periodOverrides)) {
        if (mins < 15) errors.push(makeError(`Period ${key} duration must be at least 15 minutes.`, 'periods'))
        if (mins > 180) errors.push(makeError(`Period ${key} duration must be 180 minutes or less.`, 'periods'))
      }

      for (const b of config.breaks) {
        if (b.afterPeriod > config.periodCount) {
          errors.push(makeError(`Break "${b.label}" is placed after period ${b.afterPeriod}, but there are only ${config.periodCount} periods.`, 'periods'))
        }
      }

      if (limitMins !== null && calculatedEndMinutes > limitMins) {
        errors.push(
          makeError(
            `The latest dismissal time is ${formatClock(limitMins)} but ` +
            `${config.periodCount} periods of ${config.periodDuration} minutes ` +
            `plus breaks require until ${formatClock(calculatedEndMinutes)}. ` +
            `Either reduce periods, shorten durations, or move the dismissal time later.`,
            'periods'
          )
        )
      }

      for (const [dateStr, timing] of Object.entries(config.dateOverrides || {})) {
        const date = new Date(dateStr)
        const dayIndex = date.getDay()
        const dayName = ALL_DAYS[dayIndex === 0 ? 6 : dayIndex - 1] || 'Unknown'

        if (!config.days.includes(dayName)) {
          errors.push(
            makeError(
              `Date override for ${dateStr} (${dayName}) is not a configured school day. ` +
              `Current school days: ${config.days.join(', ')}.`,
              'periods'
            )
          )
        }

        const testConfig = {
          ...config,
          periodDuration: timing.periodDuration,
          startTime: timing.startTime,
          breaks: config.breaks.map(b => ({
            ...b,
            duration: timing.breakDuration !== undefined ? timing.breakDuration : b.duration
          }))
        }

        const calculatedEnd = calculateEndTime(testConfig)
        if (limitMins !== null && calculatedEnd > limitMins) {
          errors.push(
            makeError(
              `Date override for ${dateStr} would end at ${formatClock(calculatedEnd)}, ` +
              `which is past the latest dismissal time of ${formatClock(limitMins)}. ` +
              `Adjust the timing or move the dismissal time later.`,
              'periods'
            )
          )
        }
      }
      break
    }

    case 'classes': {
      if (!config.classes.length) errors.push(makeError('Add at least one class.', 'classes'))
      else {
        const seenClassKeys = new Set()
        for (const cls of config.classes) {
          const key = `${cls.name.toLowerCase().trim()}:::${(cls.section || '').toLowerCase().trim()}`
          if (seenClassKeys.has(key)) {
            errors.push(makeError(`Duplicate class: "${cls.name}"${cls.section ? ` (Section ${cls.section})` : ''} already exists. You cannot add the same section for the same class.`, 'classes'))
          }
          seenClassKeys.add(key)
        }
      }
      break
    }

    case 'subjects':
      if (!config.subjects.length) errors.push(makeError('Add at least one subject.', 'subjects'))
      break

    case 'teachers': {
      if (!config.teachers.length) errors.push(makeError('Add at least one teacher.', 'teachers'))
      for (const t of config.teachers) {
        if (!t.subjectIds.length) {
          errors.push(makeError(`Teacher "${t.name}" has no subject assigned.`, 'teachers'))
        }
        if (t.subjectIds.length > SOFT_SUBJECT_LIMIT_PER_TEACHER) {
          warnings.push(`Teacher "${t.name}" teaches ${t.subjectIds.length} subjects. Teachers usually handle 2–3.`)
        }
        if (t.maxPerDay !== null && t.maxPerDay > config.periodCount) {
          warnings.push(`Teacher "${t.name}" can teach ${t.maxPerDay} periods a day, more than the ${config.periodCount} periods in the day.`)
        }
      }

      for (const s of config.subjects) {
        const qualified = config.teachers.filter(t => t.subjectIds.includes(s.id))
        if (!qualified.length) {
          errors.push(makeError(`Subject "${s.name}" has no teacher. Assign it to at least one teacher.`, 'teachers'))
        }
      }
      break
    }

    case 'rooms':
      break

    case 'review-allocation': {
      const totalSlots = config.days.length * config.periodCount
      for (const cls of config.classes) {
        const classTotal = config.curriculum
          .filter(r => r.classId === cls.id)
          .reduce((sum, r) => sum + (Number(r.periodsPerWeek) || 0), 0)
        if (classTotal > totalSlots) {
          errors.push(makeError(`Class "${cls.name}" is allocated ${classTotal} periods but only ${totalSlots} teaching slots are available. Reduce allocations or use auto-fill.`, 'review-allocation'))
        }
      }
      break
    }

    case 'curriculum': {
      if (!config.curriculum.length) {
        errors.push(makeError('Set the curriculum: for each class, how many periods of each subject per week.', 'curriculum'))
      }

      const classIds = new Set(config.classes.map(c => c.id))
      const subjectIds = new Set(config.subjects.map(s => s.id))
      const teacherIds = new Set(config.teachers.map(t => t.id))

      for (const r of config.curriculum) {
        const cls = config.classes.find(c => c.id === r.classId)
        const subj = config.subjects.find(s => s.id === r.subjectId)
        const className = cls ? (cls.section ? `${cls.name} (${cls.section})` : cls.name) : 'Unknown Class'
        const subjectName = subj ? subj.name : 'Unknown Subject'

        if (!classIds.has(r.classId)) {
          errors.push(makeError('Curriculum row references an unknown class. Please assign a valid class.', 'curriculum'))
          continue
        }
        if (!subjectIds.has(r.subjectId)) {
          errors.push(makeError('Curriculum row references an unknown subject. Please assign a valid subject.', 'curriculum'))
          continue
        }
        if (r.periodsPerWeek <= 0) {
          errors.push(makeError(`${className} – ${subjectName} has ${r.periodsPerWeek} periods per week. Set at least 1 period, or remove this requirement.`, 'curriculum'))
        }
        if (r.teacherIds.length) {
          for (const id of r.teacherIds) {
            if (!teacherIds.has(id)) {
              errors.push(makeError('Curriculum row references an unknown teacher. Please assign a valid teacher.', 'curriculum'))
            } else {
              const teacher = config.teachers.find(t => t.id === id)
              if (teacher && !teacher.subjectIds.includes(r.subjectId)) {
                errors.push(makeError(`Teacher "${teacher.name}" is not qualified for "${subjectName}" but is assigned to it in the curriculum.`, 'curriculum'))
              }
            }
          }
        }
      }

      const teachingSlotsPerWeek = config.periodCount * config.days.length

      for (const cls of config.classes) {
        const total = config.curriculum
          .filter(r => r.classId === cls.id)
          .reduce((sum, r) => sum + r.periodsPerWeek, 0)
        if (total > teachingSlotsPerWeek) {
          errors.push(makeError(`Class "${cls.name}" needs ${total} periods a week but only ${teachingSlotsPerWeek} teaching slots exist.`, 'curriculum'))
        }
        if (total === 0) {
          warnings.push(`Class "${cls.name}" has no subjects assigned yet.`)
        }
      }

      for (const s of config.subjects) {
        const total = config.curriculum
          .filter(r => r.subjectId === s.id)
          .reduce((sum, r) => sum + r.periodsPerWeek, 0)
        if (total === 0) {
          warnings.push(`Subject "${s.name}" is not taught to any class.`)
        }
      }

      for (const t of config.teachers) {
        const load = config.curriculum
          .filter(r => r.subjectId && t.subjectIds.includes(r.subjectId))
          .filter(r => !r.teacherIds.length || r.teacherIds.includes(t.id))
          .reduce((sum, r) => sum + r.periodsPerWeek, 0)

        if (t.maxPerWeek !== null && load > t.maxPerWeek) {
          errors.push(makeError(`Teacher "${t.name}" would teach ${load} periods a week but is capped at ${t.maxPerWeek}. Raise the weekly limit in the Teachers step, or reduce the periods in the Curriculum step.`, 'curriculum'))
        }
        if (t.maxPerDay !== null && load > t.maxPerDay * config.days.length) {
          errors.push(makeError(`Teacher "${t.name}" would teach ${load} periods a week but can only teach ${t.maxPerDay} a day. With ${config.days.length} working days that is ${t.maxPerDay * config.days.length} periods — raise the daily limit or reduce their load.`, 'curriculum'))
        }
      }
      break
    }

    case 'preferences':
      break
  }

  return { errors, warnings, canGenerate: errors.length === 0 }
}

/**
 * @returns {{errors: any[], warnings: string[], canGenerate: boolean}}
 */
function validateConfig(raw) {
  const config = normaliseConfig(raw)
  const stepIds = ['identity', 'week', 'periods', 'classes', 'subjects', 'teachers', 'rooms', 'curriculum', 'preferences']
  const errors = []
  const warnings = []

  for (const stepId of stepIds) {
    const res = validateStep(config, stepId)
    errors.push(...res.errors)
    warnings.push(...res.warnings)
  }

  return { errors, warnings, canGenerate: errors.length === 0 }
}

module.exports = {
  ALL_DAYS,
  DIFFICULTIES,
  SOFT_SUBJECT_LIMIT_PER_TEACHER,
  STEPS,
  defaultConfig,
  normaliseConfig,
  validateConfig,
  validateStep,
  parseClock,
  formatClock,
  calculateEndTime
}
