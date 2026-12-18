import { pg } from '../db/pg/pg-client'

export async function getDatabaseSchemaWithRelations(
  executor: Pick<typeof pg, 'unsafe'> = pg
) {
  const columnQuery = `
    SELECT 
      cols.table_name,
      cols.table_schema,
      cols.column_name,
      cols.data_type,
      format_type(attr.atttypid, attr.atttypmod) AS detailed_data_type,
      obj_description(tbl.oid, 'pg_class') AS table_description,
      col_description(tbl.oid, attr.attnum) AS column_description,
      cols.is_nullable,
      cols.column_default
    FROM 
      information_schema.columns cols
      JOIN pg_namespace ns ON ns.nspname = cols.table_schema
      JOIN pg_class tbl
        ON tbl.relnamespace = ns.oid AND tbl.relname = cols.table_name
      JOIN pg_attribute attr
        ON attr.attrelid = tbl.oid AND attr.attname = cols.column_name
    WHERE 
      table_schema = 'public' 
    ORDER BY 
      table_name, ordinal_position;
  `

  const relationQuery = `
    SELECT
      source.relname AS source_table,
      source_attr.attname AS source_column,
      ns.nspname AS source_schema,
      target.relname AS target_table,
      target_attr.attname AS target_column,
      target_ns.nspname AS target_schema,
      c.conname AS constraint_name
    FROM pg_constraint c
    JOIN pg_class source ON source.oid = c.conrelid
    JOIN pg_class target ON target.oid = c.confrelid
    JOIN pg_namespace ns ON ns.oid = source.relnamespace
    JOIN pg_namespace target_ns ON target_ns.oid = target.relnamespace
    JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY
      AS keys(source_attnum, target_attnum, position) ON true
    JOIN pg_attribute source_attr
      ON source_attr.attrelid = source.oid
      AND source_attr.attnum = keys.source_attnum
    JOIN pg_attribute target_attr
      ON target_attr.attrelid = target.oid
      AND target_attr.attnum = keys.target_attnum
    WHERE c.contype = 'f' AND ns.nspname = 'public'
    ORDER BY source.relname, c.conname, keys.position;
  `

  const constraintQuery = `
    SELECT
      tc.constraint_type,
      tc.table_name,
      kcu.column_name
    FROM 
      information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name
        AND tc.constraint_catalog = kcu.constraint_catalog
        AND tc.constraint_schema = kcu.constraint_schema
        AND tc.table_name = kcu.table_name
        AND tc.table_schema = kcu.table_schema
    WHERE 
      tc.constraint_type IN ('PRIMARY KEY', 'UNIQUE')
      AND tc.table_schema = 'public';
  `

  const [columnsResult, relationsResult, constraintsResult] = await Promise.all(
    [
      executor.unsafe(columnQuery),
      executor.unsafe(relationQuery),
      executor.unsafe(constraintQuery),
    ]
  )

  // Montar estrutura auxiliar de constraints
  const constraintsMap = new Map<
    string,
    { primary: Set<string>; unique: Set<string> }
  >()

  for (const row of constraintsResult) {
    const key = row.table_name
    const constraint = constraintsMap.get(key) ?? {
      primary: new Set<string>(),
      unique: new Set<string>(),
    }
    constraintsMap.set(key, constraint)

    if (row.constraint_type === 'PRIMARY KEY') {
      constraint.primary.add(row.column_name)
    }

    if (row.constraint_type === 'UNIQUE') {
      constraint.unique.add(row.column_name)
    }
  }

  // Montar schema
  const tables = new Map<
    string,
    {
      name: string
      schemaName: string
      description: string | null
      columns: {
        name: string
        type: string
        dataType: string
        description: string | null
        null: boolean
        default: string | null
        primary: boolean
        unique: boolean
      }[]
    }
  >()

  for (const row of columnsResult) {
    const table = tables.get(row.table_name) ?? {
      name: row.table_name,
      schemaName: row.table_schema,
      description: row.table_description ?? null,
      columns: [],
    }
    tables.set(row.table_name, table)
    const constraint = constraintsMap.get(row.table_name)

    table.columns.push({
      name: row.column_name,
      type: row.data_type,
      dataType: row.detailed_data_type,
      description: row.column_description ?? null,
      null: row.is_nullable !== 'NO',
      default: row.column_default ?? null,
      primary: constraint?.primary.has(row.column_name) ?? false,
      unique: constraint?.unique.has(row.column_name) ?? false,
    })
  }

  const schema = [...tables.values()]

  const relations = relationsResult.map(row => ({
    fromTable: row.source_table,
    fromSchema: row.source_schema,
    fromColumn: row.source_column,
    toTable: row.target_table,
    toSchema: row.target_schema,
    toColumn: row.target_column,
    constraintName: row.constraint_name,
  }))

  return { schema, relations }
}
