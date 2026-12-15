'use strict'

/**
 * tt2 — data access (file / memory store).
 * Supports draft/approved/published status, version history snapshots, and restoration.
 * TENANT FIRST — every method takes tenantId first.
 */

const fs = require('fs')
const path = require('path')

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

let counter = 0

function newId(prefix = 'tt') {
  counter += 1
  return `${prefix}_${Date.now().toString(36)}_${counter.toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/**
 * @param {{ persistPath?: string }} [opts]
 */
function createFileStore(opts = {}) {
  const persistPath = opts.persistPath || null
  const docs = new Map()

  if (persistPath && fs.existsSync(persistPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(persistPath, 'utf8'))
      for (const doc of raw.documents || []) {
        if (doc && doc.id) docs.set(doc.id, doc)
      }
    } catch (err) {
      console.warn(`[tt2 store] could not read ${persistPath}: ${err.message} — starting empty`)
    }
  }

  function persist() {
    if (!persistPath) return
    try {
      fs.mkdirSync(path.dirname(persistPath), { recursive: true })
      const payload = JSON.stringify({ documents: [...docs.values()] }, null, 2)
      const tmp = `${persistPath}.tmp`
      fs.writeFileSync(tmp, payload, 'utf8')
      fs.renameSync(tmp, persistPath)
    } catch (err) {
      console.warn(`[tt2 store] persist failed: ${err.message}`)
    }
  }

  function summarise(doc) {
    return {
      id: doc.id,
      name: doc.name,
      schoolName: doc.config ? doc.config.schoolName : '',
      branchName: doc.config ? doc.config.branchName : '',
      classCount: doc.config ? doc.config.classes.length : 0,
      teacherCount: doc.config ? doc.config.teachers.length : 0,
      subjectCount: doc.config ? doc.config.subjects.length : 0,
      status: doc.status || 'draft',
      generated: !!doc.generatedAt,
      generatedAt: doc.generatedAt || null,
      approvedAt: doc.approvedAt || null,
      publishedAt: doc.publishedAt || null,
      versionCount: Array.isArray(doc.versions) ? doc.versions.length : 0,
      updatedAt: doc.updatedAt || null
    }
  }

  function owned(tenantId, id) {
    const doc = docs.get(String(id))
    if (!doc) return null
    if (String(doc.tenantId) !== String(tenantId)) return null
    return doc
  }

  return {
    driver: 'file',

    list(tenantId) {
      return [...docs.values()]
        .filter(doc => String(doc.tenantId) === String(tenantId))
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
        .map(summarise)
    },

    get(tenantId, id) {
      return clone(owned(tenantId, id))
    },

    exists(tenantId, id) {
      return !!owned(tenantId, id)
    },

    create(input) {
      const now = new Date().toISOString()
      const doc = {
        id: newId('tt'),
        tenantId: String(input.tenantId),
        name: (input.name && String(input.name).trim()) ||
          (input.config && input.config.schoolName) || 'Untitled timetable',
        config: clone(input.config) || null,
        grids: clone(input.grids) || {},
        report: clone(input.report) || null,
        status: 'draft',
        versions: [],
        publishedSnapshot: null,
        approvedAt: null,
        publishedAt: null,
        generatedAt: null,
        createdAt: now,
        updatedAt: now
      }
      docs.set(doc.id, doc)
      persist()
      return clone(doc)
    },

    update(tenantId, id, patch) {
      const doc = owned(tenantId, id)
      if (!doc) return null
      if (!Array.isArray(doc.versions)) doc.versions = []
      if (patch.config !== undefined) doc.config = clone(patch.config)
      if (patch.grids !== undefined) doc.grids = clone(patch.grids)
      if (patch.report !== undefined) doc.report = clone(patch.report)
      if (patch.name !== undefined) doc.name = String(patch.name)
      if (patch.generatedAt !== undefined) doc.generatedAt = patch.generatedAt
      if (patch.status !== undefined) doc.status = patch.status
      if (patch.approvedAt !== undefined) doc.approvedAt = patch.approvedAt
      if (patch.publishedAt !== undefined) doc.publishedAt = patch.publishedAt
      if (patch.publishedSnapshot !== undefined) doc.publishedSnapshot = clone(patch.publishedSnapshot)
      if (patch.snapshotLabel) {
        doc.versions.unshift({
          id: newId('ver'),
          label: String(patch.snapshotLabel),
          status: doc.status || 'draft',
          createdAt: new Date().toISOString(),
          createdBy: patch.actor || 'admin',
          grids: clone(doc.grids),
          report: clone(doc.report)
        })
        if (doc.versions.length > 25) doc.versions.length = 25
      }
      doc.updatedAt = new Date().toISOString()
      persist()
      return clone(doc)
    },

    remove(tenantId, id) {
      const doc = owned(tenantId, id)
      if (!doc) return false
      docs.delete(doc.id)
      persist()
      return true
    }
  }
}

module.exports = { createFileStore }
