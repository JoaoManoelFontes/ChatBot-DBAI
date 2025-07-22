import type { Column } from 'postgres'
import { pg } from '../db/pg/pg-client'

export async function getDatabaseSchemaWithRelations() {
  const columnQuery = `
    SELECT 
      table_name, 
      column_name, 
      data_type, 
      is_nullable, 
      column_default 
    FROM 
      information_schema.columns 
    WHERE 
      table_schema = 'public' 
    ORDER BY 
      table_name, ordinal_position;
  `

  const relationQuery = `
    SELECT
        tc.table_name AS source_table,
        kcu.column_name AS source_column,
        ccu.table_name AS target_table,
        ccu.column_name AS target_column
    FROM 
        information_schema.table_constraints AS tc
        JOIN information_schema.key_column_usage AS kcu
          ON tc.constraint_name = kcu.constraint_name
        JOIN information_schema.constraint_column_usage AS ccu
          ON ccu.constraint_name = tc.constraint_name
    WHERE 
        tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_schema = 'public';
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
    WHERE 
      tc.constraint_type IN ('PRIMARY KEY', 'UNIQUE')
      AND tc.table_schema = 'public';
  `

  const [columnsResult, relationsResult, constraintsResult] = await Promise.all(
    [
      pg.unsafe(columnQuery),
      pg.unsafe(relationQuery),
      pg.unsafe(constraintQuery),
    ]
  )

  // Montar estrutura auxiliar de constraints
  const constraintsMap: Record<
    string,
    { primary: Set<string>; unique: Set<string> }
  > = {}

  for (const row of constraintsResult) {
    const key = row.table_name
    if (!constraintsMap[key]) {
      constraintsMap[key] = { primary: new Set(), unique: new Set() }
    }

    if (row.constraint_type === 'PRIMARY KEY') {
      constraintsMap[key].primary.add(row.column_name)
    }

    if (row.constraint_type === 'UNIQUE') {
      constraintsMap[key].unique.add(row.column_name)
    }
  }

  // Montar schema
  const tables: Record<string, Column<any>[]> = {}

  for (const row of columnsResult) {
    const table = row.table_name
    if (!tables[table]) tables[table] = []

    const constraint = constraintsMap[table] || {
      primary: new Set(),
      unique: new Set(),
    }

    tables[table].push({
      name: row.column_name,
      type: row.data_type,
      null: row.is_nullable !== 'NO',
      default: row.column_default ?? null,
      primary: constraint.primary.has(row.column_name),
      unique: constraint.unique.has(row.column_name),
    })
  }

  const schema = Object.entries(tables).map(([name, columns]) => ({
    name,
    columns,
  }))

  const relations = relationsResult.map(row => ({
    fromTable: row.source_table,
    fromColumn: row.source_column,
    toTable: row.target_table,
    toColumn: row.target_column,
  }))

  return { schema, relations }
}
