import assert from 'node:assert/strict'
import { after, mock, test } from 'node:test'
import { pg } from '../db/pg/pg-client'
import { getDatabaseSchemaWithRelations } from './get-json-db-schema'

after(() => pg.end({ timeout: 1 }))

test('extracts PostgreSQL metadata and pairs composite foreign keys without collisions', async () => {
  const prefix = `schema_test_${process.pid}`
  const parent = `${prefix}_parent`
  const child = `${prefix}_child`
  const sibling = `${prefix}_sibling`
  const rollback = new Error('Rollback schema fixtures')

  await assert.rejects(
    pg.begin(async sql => {
      await sql.unsafe(`
      CREATE SCHEMA ${prefix};
      CREATE TYPE ${prefix}.status AS ENUM ('active', 'inactive');
      CREATE TABLE public.${parent} (
        a integer, b integer, label text UNIQUE, PRIMARY KEY (a, b)
      );
      CREATE TABLE ${prefix}.${parent} (
        label integer CONSTRAINT ${parent}_pkey PRIMARY KEY, b integer,
        UNIQUE (label, b)
      );
      CREATE TABLE public.${child} (
        x integer NOT NULL, y integer, amount numeric(10, 2) DEFAULT 0,
        tags text[], status ${prefix}.status,
        CONSTRAINT shared_fk FOREIGN KEY (x, y) REFERENCES public.${parent} (b, a)
      );
      CREATE TABLE public.${sibling} (
        x integer, y integer,
        CONSTRAINT shared_fk FOREIGN KEY (x, y) REFERENCES ${prefix}.${parent} (label, b)
      );
      COMMENT ON TABLE public.${child} IS 'Child description';
      COMMENT ON COLUMN public.${child}.amount IS 'Amount description';
    `)

      const queryMock = mock.method(pg, 'unsafe', sql.unsafe.bind(sql))
      try {
        const result = await getDatabaseSchemaWithRelations()
        assert.deepEqual(Object.keys(result).sort(), ['relations', 'schema'])
        const tables = result.schema.filter(table =>
          table.name.startsWith(prefix)
        )
        assert.equal(tables.length, 3)
        assert.ok(tables.every(table => table.schemaName === 'public'))
        const childTable = tables.find(table => table.name === child)
        assert.ok(childTable)
        assert.equal(childTable.description, 'Child description')
        assert.deepEqual(
          childTable.columns.map(column => column.name),
          ['x', 'y', 'amount', 'tags', 'status']
        )
        assert.deepEqual(childTable.columns[2], {
          name: 'amount',
          type: 'numeric',
          dataType: 'numeric(10,2)',
          description: 'Amount description',
          null: true,
          default: '0',
          primary: false,
          unique: false,
        })
        assert.equal(childTable.columns[0].null, false)
        assert.equal(childTable.columns[0].description, null)
        assert.equal(childTable.columns[0].default, null)
        assert.equal(childTable.columns[3].dataType, 'text[]')
        assert.equal(childTable.columns[4].type, 'USER-DEFINED')
        assert.equal(childTable.columns[4].dataType, `${prefix}.status`)
        const parentTable = tables.find(table => table.name === parent)
        assert.ok(parentTable)
        assert.equal(parentTable.description, null)
        assert.deepEqual(
          parentTable.columns.map(column => [column.primary, column.unique]),
          [
            [true, false],
            [true, false],
            [false, true],
          ]
        )
        assert.deepEqual(
          result.relations.filter(relation =>
            relation.fromTable.startsWith(prefix)
          ),
          [
            {
              fromTable: child,
              fromSchema: 'public',
              fromColumn: 'x',
              toTable: parent,
              toSchema: 'public',
              toColumn: 'b',
              constraintName: 'shared_fk',
            },
            {
              fromTable: child,
              fromSchema: 'public',
              fromColumn: 'y',
              toTable: parent,
              toSchema: 'public',
              toColumn: 'a',
              constraintName: 'shared_fk',
            },
            {
              fromTable: sibling,
              fromSchema: 'public',
              fromColumn: 'x',
              toTable: parent,
              toSchema: prefix,
              toColumn: 'label',
              constraintName: 'shared_fk',
            },
            {
              fromTable: sibling,
              fromSchema: 'public',
              fromColumn: 'y',
              toTable: parent,
              toSchema: prefix,
              toColumn: 'b',
              constraintName: 'shared_fk',
            },
          ]
        )
      } finally {
        queryMock.mock.restore()
      }
      throw rollback
    }),
    error => error === rollback
  )
})
