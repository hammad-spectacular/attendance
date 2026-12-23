'use strict'

/**
 * PostgreSQL driver for tt2 — compatible with the file store interface.
 * Persists versioning, approval, and publishing metadata inside report._meta
 * so it works seamlessly with existing tt2_timetables tables.
 */

function createPgTt2Store(pool) {
  if (!pool) throw new Error('createPgTt2Store requires a pg Pool')

  let counter = 0
  function newVerId() {
    counter += 1
    return `ver_${Date.now().toString(36)}_${counter.toString(36)}`
  }

  function extractRow(row) {
    const rawReport = row.report || null
    const meta = (rawReport && rawReport._meta) || {}
    return {
      id: row.id,
      tenantId: row.tenant_id,
      name: row.name,
      config: row.config,
      grids: row.grids,
      report: rawReport,
      status: meta.status || 'draft',
      versions: Array.isArray(meta.versions) ? meta.versions : [],
      publishedSnapshot: meta.publishedSnapshot || null,
      approvedAt: meta.approvedAt || null,
      publishedAt: meta.publishedAt || null,
      generatedAt: row.generated_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  return {
    driver: 'pg',

    async list(tenantId) {
      const result = await pool.query(
        `SELECT id, name, config, grids, report, generated_at, created_at, updated_at
         FROM tt2_timetables
         WHERE tenant_id = $1
         ORDER BY updated_at DESC`,
        [tenantId]
      )
      return result.rows.map(row => {
        const meta = (row.report && row.report._meta) || {}
        return {
          id: row.id,
          name: row.name,
          schoolName: row.config ? row.config.schoolName : '',
          branchName: row.config ? row.config.branchName : '',
          classCount: row.config ? row.config.classes.length : 0,
          teacherCount: row.config ? row.config.teachers.length : 0,
          subjectCount: row.config ? row.config.subjects.length : 0,
          status: meta.status || 'draft',
          generated: !!row.generated_at,
          generatedAt: row.generated_at,
          approvedAt: meta.approvedAt || null,
          publishedAt: meta.publishedAt || null,
          versionCount: Array.isArray(meta.versions) ? meta.versions.length : 0,
          updatedAt: row.updated_at
        }
      })
    },

    async get(tenantId, id) {
      const result = await pool.query(
        `SELECT id, tenant_id, name, config, grids, report, generated_at, created_at, updated_at
         FROM tt2_timetables
         WHERE id = $1 AND tenant_id = $2`,
        [id, tenantId]
      )
      if (result.rows.length === 0) return null
      return extractRow(result.rows[0])
    },

    async exists(tenantId, id) {
      const result = await pool.query(
        `SELECT 1 FROM tt2_timetables WHERE id = $1 AND tenant_id = $2`,
        [id, tenantId]
      )
      return result.rows.length > 0
    },

    async create(input) {
      const now = new Date().toISOString()
      const initialReport = input.report ? { ...input.report } : {}
      initialReport._meta = { status: 'draft', versions: [], publishedSnapshot: null, approvedAt: null, publishedAt: null }
      const result = await pool.query(
        `INSERT INTO tt2_timetables (tenant_id, name, config, grids, report, generated_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, tenant_id, name, config, grids, report, generated_at, created_at, updated_at`,
        [
          String(input.tenantId),
          (input.name && String(input.name).trim()) || (input.config && input.config.schoolName) || 'Untitled timetable',
          input.config || null,
          input.grids || {},
          initialReport,
          null,
          now,
          now
        ]
      )
      return extractRow(result.rows[0])
    },

    async update(tenantId, id, patch) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const currentRes = await client.query(
          `SELECT id, tenant_id, name, config, grids, report, generated_at, created_at, updated_at
           FROM tt2_timetables WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
          [id, tenantId]
        )
        if (currentRes.rows.length === 0) {
          await client.query('ROLLBACK')
          return null
        }
        const current = extractRow(currentRes.rows[0])

        const nextReport = patch.report !== undefined
          ? { ...(patch.report || {}) }
          : { ...(current.report || {}) }
        const nextMeta = {
          status: patch.status !== undefined ? patch.status : current.status,
          versions: [...(current.versions || [])],
          publishedSnapshot: patch.publishedSnapshot !== undefined ? patch.publishedSnapshot : current.publishedSnapshot,
          approvedAt: patch.approvedAt !== undefined ? patch.approvedAt : current.approvedAt,
          publishedAt: patch.publishedAt !== undefined ? patch.publishedAt : current.publishedAt
        }

        const nextGrids = patch.grids !== undefined ? patch.grids : current.grids
        if (patch.snapshotLabel) {
          nextMeta.versions.unshift({
            id: newVerId(),
            label: String(patch.snapshotLabel),
            status: nextMeta.status || 'draft',
            createdAt: new Date().toISOString(),
            createdBy: patch.actor || 'admin',
            grids: nextGrids,
            report: patch.report !== undefined ? patch.report : current.report
          })
          if (nextMeta.versions.length > 25) nextMeta.versions.length = 25
        }
        nextReport._meta = nextMeta

        const updates = []
        const values = []
        let paramIndex = 1

        if (patch.config !== undefined) {
          updates.push(`config = $${paramIndex++}`)
          values.push(patch.config)
        }
        if (patch.grids !== undefined) {
          updates.push(`grids = $${paramIndex++}`)
          values.push(patch.grids)
        }
        updates.push(`report = $${paramIndex++}`)
        values.push(nextReport)

        if (patch.name !== undefined) {
          updates.push(`name = $${paramIndex++}`)
          values.push(patch.name)
        }
        if (patch.generatedAt !== undefined) {
          updates.push(`generated_at = $${paramIndex++}`)
          values.push(patch.generatedAt)
        }

        updates.push(`updated_at = $${paramIndex++}`)
        values.push(new Date().toISOString())
        values.push(id, tenantId)

        const result = await client.query(
          `UPDATE tt2_timetables SET ${updates.join(', ')} WHERE id = $${paramIndex} AND tenant_id = $${paramIndex + 1}
           RETURNING id, tenant_id, name, config, grids, report, generated_at, created_at, updated_at`,
          values
        )
        await client.query('COMMIT')
        if (result.rows.length === 0) return null
        return extractRow(result.rows[0])
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw err
      } finally {
        client.release()
      }
    },

    async remove(tenantId, id) {
      const result = await pool.query(
        `DELETE FROM tt2_timetables WHERE id = $1 AND tenant_id = $2 RETURNING id`,
        [id, tenantId]
      )
      return result.rows.length > 0
    }
  }
}

module.exports = { createPgTt2Store }
